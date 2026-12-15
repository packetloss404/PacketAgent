import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type { PacketAgentData } from "./types.js";

// LEAF module: JSON file I/O + serialization for the json-backed store, plus the
// in-process mutation serialization chain. Imports only node builtins and types
// — never a backend or the barrel. The atomic write and chain error handling are
// data-integrity-critical; behavior here is moved verbatim.

export const DATA_FILE = resolve(process.cwd(), "data", "packetagent.json");

let jsonTmpFileCounter = 0;
const TRANSIENT_RENAME_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);
// Windows can transiently block rename-over an existing file while another
// handle (antivirus, search indexer, a concurrently exiting process) is open on
// it. The atomic write must ride out those short locks rather than fail a
// durable mutation; the budget below waits up to ~2.3s in total before giving
// up and surfacing the original error.
const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160, 320, 640, 1000] as const;
const renameWaitCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

// Digest and byte length of the store file as this process last read or wrote
// it, so a mutation that changed nothing can skip rewriting the whole file (the
// scheduler mutates the store on every 1 s poll). Only a digest is kept, never a
// second copy of the serialized store.
let lastKnownFile: { digest: string; size: number } | null = null;

function digestOf(serialized: string): string {
  return createHash("sha1").update(serialized).digest("hex");
}

/** Record the exact file text just read from disk as the current on-disk state. */
export function noteJsonStoreFileContent(text: string): void {
  lastKnownFile = { digest: digestOf(text), size: Buffer.byteLength(text) };
}

export function forgetJsonStoreFileContent(): void {
  lastKnownFile = null;
}

export interface PersistJsonStoreOptions {
  /**
   * Skip the write when the serialized store is byte-identical to what this
   * process last read or wrote and the file on disk still has that length.
   */
  skipIfUnchanged?: boolean;
}

/** Returns true when the file was written, false when an unchanged write was skipped. */
export function persistJsonStore(
  data: PacketAgentData,
  options: PersistJsonStoreOptions = {},
): boolean {
  const serialized = JSON.stringify(data, null, 2);
  const digest = digestOf(serialized);
  if (
    options.skipIfUnchanged &&
    lastKnownFile?.digest === digest &&
    fileSizeIs(lastKnownFile.size)
  ) {
    return false;
  }
  mkdirSync(dirname(DATA_FILE), { recursive: true });
  // Write to a temp file in the same directory, then atomically rename it over
  // the target. rename(2) is atomic on the same filesystem (POSIX) and replaces
  // the destination on Windows/NTFS, so readers never observe a partial file.
  // A monotonic counter (in addition to the pid) avoids tmp-name collisions
  // between writes within the same process.
  jsonTmpFileCounter += 1;
  const tmpFile = `${DATA_FILE}.${process.pid}.${jsonTmpFileCounter}.tmp`;
  try {
    writeDurably(tmpFile, serialized);
    renameStoreFile(tmpFile);
    fsyncDirectory(dirname(DATA_FILE));
    lastKnownFile = { digest, size: Buffer.byteLength(serialized) };
  } catch (error) {
    lastKnownFile = null;
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // Best-effort cleanup; surface the original write/rename failure below.
    }
    throw error;
  }
  return true;
}

function fileSizeIs(size: number): boolean {
  try {
    return statSync(DATA_FILE).size === size;
  } catch {
    return false;
  }
}

// Flush the temp file's bytes to stable storage before it is renamed over the
// store, so a crash right after the rename cannot leave an empty or truncated
// store file behind.
function writeDurably(file: string, contents: string): void {
  const fd = openSync(file, "w");
  try {
    const buffer = Buffer.from(contents);
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Persist the rename itself. Directories cannot be opened or fsynced on Windows
// (EISDIR/EPERM/EACCES); NTFS journals the rename, so those errors are ignored.
function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EISDIR" && code !== "EPERM" && code !== "EACCES" && code !== "EINVAL") {
      throw error;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function renameStoreFile(tmpFile: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmpFile, DATA_FILE);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delayMs = RENAME_RETRY_DELAYS_MS[attempt];
      if (!code || !TRANSIENT_RENAME_CODES.has(code) || delayMs === undefined) {
        throw error;
      }
      Atomics.wait(renameWaitCell, 0, 0, delayMs);
    }
  }
}

// Serializes JSON-backed async mutations in-process. Each mutation chains onto
// the previous one so that the read-modify-persist sequence runs one-at-a-time;
// without this the `await mutator(data)` yield lets concurrent mutations share
// the same cached object and the last `persist` wins (lost updates). The
// sqlite/postgres backends serialize at the database layer and never use this.
let jsonMutateChain: Promise<unknown> = Promise.resolve();

export function runSerializedJsonMutation<T>(run: () => Promise<T>): Promise<T> {
  // Wait for the in-flight mutation to settle (success or failure) before
  // starting the next one. We swallow the predecessor's rejection here so a
  // failed mutation can never permanently break the chain / cause a deadlock;
  // the original caller still receives that rejection from its own promise.
  const result = jsonMutateChain.then(run, run);
  jsonMutateChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
