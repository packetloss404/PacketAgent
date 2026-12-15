import assert from "node:assert/strict";
import test from "node:test";
import { clearStoreCacheState, getCachedStore } from "../cache.js";
import { resolvePacketAgentStoreMode } from "../mode.js";
import type { ManagedPostgresStoreQueryClient, ManagedPostgresStoreQueryResult } from "../types.js";
import {
  managedDatabaseAsyncStoreBackend,
  setManagedPostgresStoreClientFactoryForTests,
} from "./managed-postgres.js";

// A single-connection fake: `begin`/`commit`/`rollback` stage and publish the
// document so a failed commit leaves the committed payload untouched.
class FakeDocumentClient implements ManagedPostgresStoreQueryClient {
  committed: string | null = null;
  private staged: string | null = null;
  readonly queries: string[] = [];
  failNextCommit = false;

  async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<ManagedPostgresStoreQueryResult<TRow>> {
    const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();
    this.queries.push(normalized);
    if (normalized === "begin") {
      this.staged = this.committed;
    } else if (normalized === "commit") {
      if (this.failNextCommit) {
        this.failNextCommit = false;
        throw Object.assign(new Error("commit failed"), { code: "08006" });
      }
      this.committed = this.staged;
    } else if (normalized === "rollback") {
      this.staged = this.committed;
    } else if (normalized.startsWith("select payload from packetagent_document_store")) {
      const payload = this.staged ?? this.committed;
      return { rows: (payload ? [{ payload }] : []) as unknown as TRow[] };
    } else if (normalized.startsWith("insert into packetagent_document_store")) {
      this.staged = String(params[3]);
    }
    return { rows: [] };
  }

  count(prefix: string): number {
    return this.queries.filter((query) => query.startsWith(prefix)).length;
  }
}

async function withFakeManagedStore(
  run: (client: FakeDocumentClient) => Promise<void>,
): Promise<void> {
  const previousStore = process.env.PACKETAGENT_STORE;
  const previousUrl = process.env.PACKETAGENT_DATABASE_URL;
  const client = new FakeDocumentClient();
  const restore = setManagedPostgresStoreClientFactoryForTests(() => client);
  process.env.PACKETAGENT_STORE = "postgres";
  process.env.PACKETAGENT_DATABASE_URL = "postgres://packetagent:secret@db.example.com/cache";
  clearStoreCacheState();
  try {
    await run(client);
  } finally {
    restore();
    clearStoreCacheState();
    if (previousStore === undefined) delete process.env.PACKETAGENT_STORE;
    else process.env.PACKETAGENT_STORE = previousStore;
    if (previousUrl === undefined) delete process.env.PACKETAGENT_DATABASE_URL;
    else process.env.PACKETAGENT_DATABASE_URL = previousUrl;
  }
}

test("a failed commit does not publish the uncommitted store to the process cache", async () => {
  await withFakeManagedStore(async (client) => {
    const backend = managedDatabaseAsyncStoreBackend(resolvePacketAgentStoreMode());
    await backend.mutate((data) => {
      data.rateLimits = [{ id: "committed", count: 1, resetAt: "x", updatedAt: "x" }];
    });
    const committedCache = getCachedStore();
    assert.deepEqual(
      committedCache?.rateLimits?.map((bucket) => bucket.id),
      ["committed"],
    );

    client.failNextCommit = true;
    await assert.rejects(
      backend.mutate((data) => {
        data.rateLimits = [{ id: "uncommitted", count: 1, resetAt: "x", updatedAt: "x" }];
      }),
      /commit failed/,
    );
    assert.equal(getCachedStore(), committedCache, "cache must keep the committed store");
    assert.doesNotMatch(client.committed ?? "", /uncommitted/);
  });
});

test("a mutation that changes nothing does not rewrite the document", async () => {
  await withFakeManagedStore(async (client) => {
    const backend = managedDatabaseAsyncStoreBackend(resolvePacketAgentStoreMode());
    await backend.load();
    const writesAfterSeed = client.count("insert into packetagent_document_store");
    assert.equal(writesAfterSeed, 1);

    for (let poll = 0; poll < 5; poll += 1) {
      // Mirrors an idle claim poll: look for a due job, find none, change nothing.
      const found = await backend.mutate((data) =>
        data.jobs.find((job) => job.status === "queued" && job.scheduledAt < "2000-01-01"),
      );
      assert.equal(found, undefined);
    }
    assert.equal(client.count("insert into packetagent_document_store"), writesAfterSeed);

    await backend.mutate((data) => {
      data.rateLimits = [{ id: "changed", count: 1, resetAt: "x", updatedAt: "x" }];
    });
    assert.equal(client.count("insert into packetagent_document_store"), writesAfterSeed + 1);
  });
});

test("the document table is created once per client, not per mutation", async () => {
  await withFakeManagedStore(async (client) => {
    const backend = managedDatabaseAsyncStoreBackend(resolvePacketAgentStoreMode());
    await backend.load();
    await backend.mutate(() => undefined);
    await backend.mutate(() => undefined);
    await backend.load();
    assert.equal(client.count("create table if not exists packetagent_document_store"), 1);
  });
});
