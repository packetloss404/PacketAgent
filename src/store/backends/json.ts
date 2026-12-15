import { readFileSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { loadStoreFromBackend } from "../runtime.js";
import {
  DATA_FILE,
  noteJsonStoreFileContent,
  persistJsonStore,
  runSerializedJsonMutation,
} from "../json-io.js";
import { normalizeStore } from "../normalize.js";
import { seedStore } from "../seed.js";
import { setCachedStore } from "../cache.js";
import type { PacketAgentData } from "../types.js";
import type { AsyncStoreBackend, StoreBackend } from "./types.js";

// BACKEND module: json file-backed store. Imports leaves only
// (json-io/normalize/seed) plus the cache-aware load helper from runtime — never
// another backend or the barrel.

export function jsonStoreBackend(): StoreBackend {
  return {
    key: `json:${DATA_FILE}`,
    load() {
      return loadJsonStoreFile();
    },
    persist: persistJsonStore,
    reset() {
      const seeded = seedStore();
      persistJsonStore(seeded);
      return seeded;
    },
  };
}

/** Opt-in env var that lets a non-production server reseed over an unreadable store. */
export const RESEED_ON_CORRUPT_ENV = "PACKETAGENT_RESEED_ON_CORRUPT";

/** Thrown when the store file exists but cannot be parsed or normalized. */
export class CorruptJsonStoreError extends Error {
  constructor(
    readonly dataFile: string,
    readonly preservedPath: string,
    readonly causeMessage: string,
  ) {
    super(
      `packetagent: store file ${dataFile} could not be parsed (${causeMessage}). ` +
        `Its bytes were preserved at ${preservedPath} and startup was refused so an empty demo store ` +
        `with known seed logins is never served in its place. Restore a backup (or repair the preserved ` +
        `file) to ${dataFile} and restart. For a disposable non-production store only, set ` +
        `${RESEED_ON_CORRUPT_ENV}=true to seed a fresh store instead.`,
    );
    this.name = "CorruptJsonStoreError";
  }
}

function reseedOnCorruptAllowed(): boolean {
  if (process.env.NODE_ENV === "production") return false;
  return process.env[RESEED_ON_CORRUPT_ENV]?.trim().toLowerCase() === "true";
}

/**
 * Read the store file. Only a missing file is seeded (first run). A read failure
 * (EBUSY, EACCES, ...) is thrown so a transient lock can never replace real data
 * with the seed. A file that cannot be parsed or normalized is moved aside to
 * `<name>.corrupt-<timestamp>` so its bytes are kept for recovery, and then a
 * {@link CorruptJsonStoreError} is thrown: the seed carries demo owner accounts
 * with a public password, so it must never silently replace a damaged store.
 * Outside production, `PACKETAGENT_RESEED_ON_CORRUPT=true` opts into seeding.
 */
/** Files an earlier start left as `<store>.corrupt-<timestamp>`, oldest first. */
function preservedCorruptStoreFiles(): string[] {
  const directory = dirname(DATA_FILE);
  const prefix = `${basename(DATA_FILE)}.corrupt-`;
  try {
    return readdirSync(directory)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .map((name) => join(directory, name));
  } catch {
    return [];
  }
}

export function loadJsonStoreFile(): PacketAgentData {
  let text: string;
  try {
    // Strip a UTF-8 byte-order mark (editors such as Windows Notepad add one).
    text = readFileSync(DATA_FILE, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A missing file is a first run, unless an earlier start moved a corrupt
    // store aside: then the file is missing only because of that, and seeding
    // would bring up the demo accounts on the next restart.
    const preserved = preservedCorruptStoreFiles();
    if (preserved.length > 0 && !reseedOnCorruptAllowed()) {
      throw new CorruptJsonStoreError(
        DATA_FILE,
        preserved[preserved.length - 1],
        "an earlier start moved the unreadable store aside",
      );
    }
    const seeded = seedStore();
    persistJsonStore(seeded);
    return seeded;
  }

  try {
    const data = normalizeStore(JSON.parse(text) as Partial<PacketAgentData>);
    noteJsonStoreFileContent(text);
    return data;
  } catch (error) {
    const corruptPath = `${DATA_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    renameSync(DATA_FILE, corruptPath);
    const causeMessage = error instanceof Error ? error.message : String(error);
    if (!reseedOnCorruptAllowed()) {
      throw new CorruptJsonStoreError(DATA_FILE, corruptPath, causeMessage);
    }
    console.error(
      `packetagent: store file ${DATA_FILE} could not be parsed (${causeMessage}); moved it to ` +
        `${corruptPath} and seeded a new store because ${RESEED_ON_CORRUPT_ENV}=true.`,
    );
    const seeded = seedStore();
    persistJsonStore(seeded);
    return seeded;
  }
}

export function syncStoreAsyncBackend(backend: StoreBackend): AsyncStoreBackend {
  return {
    key: backend.key,
    async load() {
      return backend.load();
    },
    mutate(mutator) {
      return runSerializedJsonMutation(async () => {
        // Mutate a private snapshot so a throwing mutator cannot leak partial
        // changes through the process cache even though the file write rolls
        // back. This gives JSON the same transaction boundary as SQLite and
        // managed Postgres.
        const data = structuredClone(loadStoreFromBackend(backend));
        const result = await mutator(data);
        persistMutatedStore(backend, data);
        setCachedStore(data, backend.key);
        return result;
      });
    },
  };
}

/**
 * Persist a mutated store. The JSON backend skips the write when the mutator
 * changed nothing (byte-identical serialization), so idle polling no longer
 * rewrites the whole file every second.
 */
export function persistMutatedStore(backend: StoreBackend, data: PacketAgentData): void {
  if (backend.persist === persistJsonStore) {
    persistJsonStore(data, { skipIfUnchanged: true });
    return;
  }
  backend.persist(data);
}
