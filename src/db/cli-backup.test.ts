import assert from "node:assert/strict";
import {
  mkdtempSync,
  openSync,
  closeSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  assertSqliteIntegrity,
  backupDatabase,
  readAppData,
  restoreDatabase,
  seedAppDatabase,
} from "./cli";

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "packetagent-db-backup-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function noLeaderLock(dir: string): string {
  return join(dir, "no-scheduler-leader.json");
}

test("backup snapshots committed data while another connection holds an open write", () => {
  withTempDir((dir) => {
    const dbPath = join(dir, "packetagent.sqlite");
    const backupPath = join(dir, "packetagent.backup.sqlite");
    seedAppDatabase({ dbPath });

    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("create table committed_marker (value text not null)");
      writer.prepare("insert into committed_marker (value) values (?)").run("committed");
      writer.exec("begin immediate");
      writer.prepare("insert into committed_marker (value) values (?)").run("in-flight");

      backupDatabase({ dbPath, backupPath });
    } finally {
      writer.exec("rollback");
      writer.close();
    }

    assertSqliteIntegrity(backupPath, "test");
    const snapshot = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const rows = snapshot.prepare("select value from committed_marker").all() as Array<{
        value: string;
      }>;
      assert.deepEqual(
        rows.map((row) => row.value),
        ["committed"],
      );
    } finally {
      snapshot.close();
    }
    assert.equal(readAppData({ dbPath: backupPath })?.workspaces.length, 3);
  });
});

test("restore rejects a backup that fails integrity_check and keeps the current database", () => {
  withTempDir((dir) => {
    const dbPath = join(dir, "packetagent.sqlite");
    const backupPath = join(dir, "packetagent.backup.sqlite");
    seedAppDatabase({ dbPath });
    backupDatabase({ dbPath, backupPath });

    // Overwrite a stretch of pages past the header with garbage.
    const size = statSync(backupPath).size;
    const fd = openSync(backupPath, "r+");
    try {
      writeSync(fd, Buffer.alloc(Math.min(8192, size - 8192), 0xa5), 0, undefined, 4096);
    } finally {
      closeSync(fd);
    }

    assert.throws(
      () => restoreDatabase({ dbPath, backupPath, schedulerLeaderFilePath: noLeaderLock(dir) }),
      /integrity_check|malformed|not a database/i,
    );
    assert.equal(readAppData({ dbPath })?.workspaces.length, 3);
  });
});

test("restore refuses while a scheduler leader lock is live unless forced", () => {
  withTempDir((dir) => {
    const dbPath = join(dir, "packetagent.sqlite");
    const backupPath = join(dir, "packetagent.backup.sqlite");
    const lockPath = join(dir, "scheduler-leader.json");
    seedAppDatabase({ dbPath });
    backupDatabase({ dbPath, backupPath });
    writeFileSync(
      lockPath,
      JSON.stringify({ processId: "server-1", expiresAt: Date.now() + 60_000 }),
    );

    assert.throws(
      () => restoreDatabase({ dbPath, backupPath, schedulerLeaderFilePath: lockPath }),
      /restore refused: scheduler leader lock .* held by server-1.*--force/,
    );

    const forced = restoreDatabase({
      dbPath,
      backupPath,
      schedulerLeaderFilePath: lockPath,
      force: true,
    });
    assert.equal(forced.command, "restore");

    // An expired lock is not a live holder.
    writeFileSync(lockPath, JSON.stringify({ processId: "server-1", expiresAt: Date.now() - 1 }));
    assert.equal(
      restoreDatabase({ dbPath, backupPath, schedulerLeaderFilePath: lockPath }).command,
      "restore",
    );
  });
});

test("restore refuses while another connection holds a database lock", () => {
  withTempDir((dir) => {
    const dbPath = join(dir, "packetagent.sqlite");
    const backupPath = join(dir, "packetagent.backup.sqlite");
    seedAppDatabase({ dbPath });
    backupDatabase({ dbPath, backupPath });

    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("begin immediate");
      assert.throws(
        () => restoreDatabase({ dbPath, backupPath, schedulerLeaderFilePath: noLeaderLock(dir) }),
        /restore refused: database .* is locked/,
      );
      writer.exec("rollback");
    } finally {
      writer.close();
    }
    assert.equal(readAppData({ dbPath })?.workspaces.length, 3);
  });
});
