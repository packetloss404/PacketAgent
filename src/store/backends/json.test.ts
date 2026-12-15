import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

// The JSON store resolves its file from process.cwd() at module load, so move
// into a scratch directory before importing it.
const originalCwd = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), "packetagent-json-store-"));
process.chdir(scratch);
const previousStore = process.env.PACKETAGENT_STORE;
delete process.env.PACKETAGENT_STORE;

const store = await import("../../packetagent-store.js");
const jobs = await import("../../jobs/store.js");
const { DATA_FILE, forgetJsonStoreFileContent } = await import("../json-io.js");
const dataDir = join(scratch, "data");

after(() => {
  process.chdir(originalCwd);
  if (previousStore === undefined) delete process.env.PACKETAGENT_STORE;
  else process.env.PACKETAGENT_STORE = previousStore;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  store.clearStoreCache();
  forgetJsonStoreFileContent();
  rmSync(dataDir, { recursive: true, force: true });
});

function fileIdentity(): string {
  const stats = statSync(DATA_FILE, { bigint: true });
  return `${stats.ino}:${stats.mtimeNs}:${stats.size}`;
}

test("a missing store file is seeded", () => {
  const data = store.loadStore();
  assert.ok(data.workspaces.length > 0);
  assert.ok(existsSync(DATA_FILE));
});

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function corruptFiles(): string[] {
  return readdirSync(dataDir).filter((name) => name.includes(".corrupt-"));
}

test("an unparseable store file is moved aside and startup is refused, never reseeded", () => {
  mkdirSync(dataDir, { recursive: true });
  const truncated = '{"users": [{"id": "user_real"';
  writeFileSync(DATA_FILE, truncated);

  withEnv({ PACKETAGENT_RESEED_ON_CORRUPT: undefined }, () => {
    assert.throws(
      () => store.loadStore(),
      (error: Error) => {
        assert.equal(error.name, "CorruptJsonStoreError");
        assert.match(error.message, /could not be parsed/);
        assert.match(error.message, /PACKETAGENT_RESEED_ON_CORRUPT=true/);
        const corrupt = corruptFiles();
        assert.equal(corrupt.length, 1);
        assert.ok(error.message.includes(corrupt[0]!), "the error must name the preserved file");
        return true;
      },
    );
  });

  const corrupt = corruptFiles();
  assert.equal(readFileSync(join(dataDir, corrupt[0]!), "utf8"), truncated);
  assert.equal(existsSync(DATA_FILE), false, "no seeded store (with demo logins) may be written");
});

test("a restart after a refused corrupt store keeps refusing instead of seeding", () => {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(DATA_FILE, "{not json");

  withEnv({ PACKETAGENT_RESEED_ON_CORRUPT: undefined, NODE_ENV: undefined }, () => {
    assert.throws(() => store.loadStore(), { name: "CorruptJsonStoreError" });
    // A supervisor restart: the store file is now missing only because the
    // corrupt one was moved aside, so this must not look like a first run.
    store.clearStoreCache();
    forgetJsonStoreFileContent();
    assert.throws(() => store.loadStore(), { name: "CorruptJsonStoreError" });
  });
  assert.equal(existsSync(DATA_FILE), false, "no demo store may be seeded on the restart");

  withEnv({ PACKETAGENT_RESEED_ON_CORRUPT: "true", NODE_ENV: undefined }, () => {
    store.clearStoreCache();
    forgetJsonStoreFileContent();
    assert.ok(store.loadStore().users.length > 0, "the explicit opt-in may seed");
  });
});

test("a store file with a UTF-8 byte-order mark loads", () => {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(DATA_FILE, "\uFEFF" + JSON.stringify({ users: [] }));
  const data = store.loadStore();
  assert.ok(Array.isArray(data.users));
  assert.equal(corruptFiles().length, 0);
});

test("a store that parses but fails normalization is also refused", () => {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(DATA_FILE, "null");
  withEnv({ PACKETAGENT_RESEED_ON_CORRUPT: undefined }, () => {
    assert.throws(() => store.loadStore(), { name: "CorruptJsonStoreError" });
  });
  assert.equal(existsSync(DATA_FILE), false);
  assert.equal(corruptFiles().length, 1);
});

test("PACKETAGENT_RESEED_ON_CORRUPT=true opts into reseeding outside production", () => {
  mkdirSync(dataDir, { recursive: true });
  const truncated = '{"users": [';
  writeFileSync(DATA_FILE, truncated);
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (message: string) => logged.push(message);
  try {
    withEnv({ PACKETAGENT_RESEED_ON_CORRUPT: "true", NODE_ENV: "development" }, () => {
      const data = store.loadStore();
      assert.ok(data.workspaces.length > 0);
    });
  } finally {
    console.error = originalError;
  }
  const corrupt = corruptFiles();
  assert.equal(corrupt.length, 1);
  assert.equal(readFileSync(join(dataDir, corrupt[0]!), "utf8"), truncated);
  assert.ok(JSON.parse(readFileSync(DATA_FILE, "utf8")));
  assert.match(logged.join("\n"), /moved it to .*PACKETAGENT_RESEED_ON_CORRUPT=true/);
});

test("the reseed opt-in is ignored when NODE_ENV=production", () => {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(DATA_FILE, "{not json");
  withEnv({ PACKETAGENT_RESEED_ON_CORRUPT: "true", NODE_ENV: "production" }, () => {
    assert.throws(() => store.loadStore(), { name: "CorruptJsonStoreError" });
  });
  assert.equal(existsSync(DATA_FILE), false);
  assert.equal(corruptFiles().length, 1);
});

test("a read failure other than a missing file is thrown, not reseeded", () => {
  // A directory where the file should be makes readFileSync fail with EISDIR,
  // standing in for EBUSY/EACCES.
  mkdirSync(DATA_FILE, { recursive: true });
  assert.throws(
    () => store.loadStore(),
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
  );
  assert.ok(statSync(DATA_FILE).isDirectory(), "the unreadable path must be left alone");
  rmSync(DATA_FILE, { recursive: true, force: true });
});

test("a mutation that changes nothing does not rewrite the store file", async () => {
  store.loadStore();
  await store.mutateStoreAsync((data) => {
    data.rateLimits = [{ id: "rl", count: 1, resetAt: "x", updatedAt: "x" }];
  });
  const written = fileIdentity();

  await store.mutateStoreAsync((data) => data.jobs.length);
  store.mutateStore((data) => data.users.length);
  assert.equal(fileIdentity(), written, "a no-op mutation rewrote the file");

  await store.mutateStoreAsync((data) => {
    data.rateLimits = [{ id: "rl", count: 2, resetAt: "x", updatedAt: "x" }];
  });
  assert.notEqual(fileIdentity(), written, "a real change must be written");
  assert.match(readFileSync(DATA_FILE, "utf8"), /"count": 2/);
});

test("a no-op mutation still rewrites a store file that was deleted underneath it", async () => {
  store.loadStore();
  rmSync(DATA_FILE);
  await store.mutateStoreAsync(() => undefined);
  assert.ok(existsSync(DATA_FILE));
});

test("an idle JSON claim poll neither mutates nor writes the store", async () => {
  const cached = store.loadStore();
  // Drop every due job so the poll finds nothing to claim.
  await store.mutateStoreAsync((data) => {
    for (const job of data.jobs) if (job.status === "queued") job.status = "canceled";
  });
  await jobs.enqueueJobAsync({
    workspaceId: "alpha",
    type: "noop",
    scheduledAt: "2999-01-01T00:00:00.000Z",
  });
  const before = store.loadStore();
  assert.notEqual(before, cached);
  const written = fileIdentity();

  for (let poll = 0; poll < 3; poll += 1) {
    assert.equal(await jobs.claimNextJobAsync(new Date()), null);
  }
  assert.equal(store.loadStore(), before, "an idle poll replaced the cached store");
  assert.equal(fileIdentity(), written);

  const due = await jobs.enqueueJobAsync({ workspaceId: "alpha", type: "noop" });
  const claimed = await jobs.claimNextJobAsync(new Date());
  assert.equal(claimed?.id, due.id);
  assert.equal(claimed?.status, "running");
});
