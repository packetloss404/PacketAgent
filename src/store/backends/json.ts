import { readFileSync, renameSync } from "node:fs";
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

/**
 * Read the store file. Only a missing file is seeded. A read failure (EBUSY,
 * EACCES, ...) is thrown so a transient lock can never replace real data with
 * the seed. A file that cannot be parsed or normalized is moved aside to
 * `<name>.corrupt-<timestamp>` before a fresh store is seeded, so its bytes are
 * kept for recovery instead of being silently overwritten.
 */
export function loadJsonStoreFile(): PacketAgentData {
  let text: string;
  try {
    text = readFileSync(DATA_FILE, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
    console.error(
      `packetagent: store file ${DATA_FILE} could not be parsed (${
        error instanceof Error ? error.message : String(error)
      }); moved it to ${corruptPath} and seeded a new store.`,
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
