import assert from "node:assert/strict";
import test from "node:test";

import { createSeedStore, type JobRecord } from "../packetagent-store.js";
import {
  DEFAULT_JOB_RETENTION_DAYS,
  DEFAULT_RECORD_RETENTION_DAYS,
  parseJobRetentionDays,
  parseRecordRetentionDays,
  pruneRunHistory,
  pruneTerminalJobs,
} from "./retention.js";
import type { ActivityRecord, AgentRunRecord } from "../packetagent-store.js";
import type { WorkerBudgetReservationRecord } from "../workers/budget-types.js";
import type { WorkerRun } from "../workers/types.js";

const NOW = new Date("2026-10-27T12:00:00.000Z");

function makeJob(overrides: Partial<JobRecord>): JobRecord {
  return {
    id: "job-1",
    workspaceId: "alpha",
    type: "test.job",
    payload: {},
    status: "success",
    attempts: 1,
    maxAttempts: 3,
    scheduledAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("parseJobRetentionDays defaults, accepts non-negative integers, and rejects junk", () => {
  assert.equal(parseJobRetentionDays(undefined), DEFAULT_JOB_RETENTION_DAYS);
  assert.equal(parseJobRetentionDays(""), DEFAULT_JOB_RETENTION_DAYS);
  assert.equal(parseJobRetentionDays("14"), 14);
  assert.equal(parseJobRetentionDays("0"), 0);
  assert.equal(parseJobRetentionDays("-1"), DEFAULT_JOB_RETENTION_DAYS);
  assert.equal(parseJobRetentionDays("nope"), DEFAULT_JOB_RETENTION_DAYS);
});

test("pruneTerminalJobs drops only old terminal jobs and keeps active work", () => {
  const data = createSeedStore();
  data.jobs = [
    makeJob({ id: "old-success", status: "success", updatedAt: "2026-10-01T00:00:00.000Z" }),
    makeJob({ id: "old-failed", status: "failed", updatedAt: "2026-10-01T00:00:00.000Z" }),
    makeJob({ id: "old-canceled", status: "canceled", updatedAt: "2026-10-01T00:00:00.000Z" }),
    makeJob({ id: "recent-success", status: "success", updatedAt: "2026-10-27T00:00:00.000Z" }),
    makeJob({ id: "old-queued", status: "queued", updatedAt: "2026-01-01T00:00:00.000Z" }),
    makeJob({ id: "old-running", status: "running", updatedAt: "2026-01-01T00:00:00.000Z" }),
  ];

  const removed = pruneTerminalJobs(data, { retentionDays: 7, now: NOW });

  assert.equal(removed, 3);
  assert.deepEqual(data.jobs.map((job) => job.id).sort(), [
    "old-queued",
    "old-running",
    "recent-success",
  ]);
});

test("pruneTerminalJobs honours the per-pass cap and never exceeds it", () => {
  const data = createSeedStore();
  data.jobs = Array.from({ length: 10 }, (_unused, index) =>
    makeJob({
      id: `old-${String(index).padStart(2, "0")}`,
      status: "success",
      updatedAt: `2026-10-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
    }),
  );

  const removed = pruneTerminalJobs(data, { retentionDays: 7, maxPerPass: 4, now: NOW });

  assert.equal(removed, 4);
  assert.equal(data.jobs.length, 6);
  // The four oldest are removed first.
  assert.deepEqual(
    data.jobs.map((job) => job.id),
    ["old-04", "old-05", "old-06", "old-07", "old-08", "old-09"],
  );
});

test("pruneTerminalJobs is a no-op when nothing is old enough", () => {
  const data = createSeedStore();
  data.jobs = [makeJob({ id: "recent", status: "failed", updatedAt: "2026-10-27T00:00:00.000Z" })];

  assert.equal(pruneTerminalJobs(data, { retentionDays: 7, now: NOW }), 0);
  assert.equal(data.jobs.length, 1);
});

const OLD = "2026-08-01T00:00:00.000Z";
const RECENT = "2026-10-20T00:00:00.000Z";
const DAY_MS = 86_400_000;

function activity(id: string, overrides: Partial<ActivityRecord> = {}): ActivityRecord {
  return {
    id,
    workspaceId: "alpha",
    scope: "workspace",
    event: "test.event",
    actor: { type: "system", id: "test" },
    data: {},
    occurredAt: OLD,
    ...overrides,
  } as ActivityRecord;
}

function agentRun(id: string, overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id,
    workspaceId: "alpha",
    title: id,
    status: "success",
    logs: [],
    createdAt: OLD,
    updatedAt: OLD,
    ...overrides,
  };
}

function reservation(
  id: string,
  overrides: Partial<WorkerBudgetReservationRecord> = {},
): WorkerBudgetReservationRecord {
  return {
    id,
    workspaceId: "alpha",
    workerRunId: "run-done",
    status: "settled",
    windowMs: DAY_MS,
    reservedAt: OLD,
    settledAt: OLD,
    updatedAt: OLD,
    ...overrides,
  } as WorkerBudgetReservationRecord;
}

function withWorkerRuns(): ReturnType<typeof createSeedStore> {
  const data = createSeedStore();
  data.workerRuns = [
    { id: "run-done", workspaceId: "alpha", status: "completed" } as WorkerRun,
    { id: "run-live", workspaceId: "alpha", status: "running" } as WorkerRun,
    { id: "run-done", workspaceId: "beta", status: "completed" } as WorkerRun,
  ];
  return data;
}

test("parseRecordRetentionDays defaults to 30 days and treats 0 as disabled", () => {
  assert.equal(parseRecordRetentionDays(undefined), DEFAULT_RECORD_RETENTION_DAYS);
  assert.equal(DEFAULT_RECORD_RETENTION_DAYS, 30);
  assert.equal(parseRecordRetentionDays("45"), 45);
  assert.equal(parseRecordRetentionDays("0"), 0);
  assert.equal(parseRecordRetentionDays("-3"), DEFAULT_RECORD_RETENTION_DAYS);
  assert.equal(parseRecordRetentionDays("7days"), DEFAULT_RECORD_RETENTION_DAYS);

  const data = withWorkerRuns();
  data.activities = [activity("old")];
  assert.deepEqual(pruneRunHistory(data, { retentionDays: 0, now: NOW }), {
    activities: 0,
    agentRuns: 0,
    workerBudgetReservations: 0,
  });
  assert.equal(data.activities.length, 1);
});

test("pruneRunHistory removes only old finished history that nothing live depends on", () => {
  const data = withWorkerRuns();
  data.activities = [
    activity("old-workspace"),
    activity("recent-workspace", { occurredAt: RECENT }),
    activity("old-activation", { scope: "activation" }),
    activity("old-bundle-import", { event: "agent.bundle_imported" }),
  ];
  data.agentRuns = [
    agentRun("old-success"),
    agentRun("old-failed", { status: "failed", completedAt: OLD }),
    agentRun("old-running", { status: "running" }),
    agentRun("recent-success", { updatedAt: RECENT }),
    agentRun("old-success-live-worker", { workerRunId: "run-live" }),
    agentRun("old-success-done-worker", { workerRunId: "run-done" }),
  ];
  data.workerBudgetReservations = [
    reservation("settled-old"),
    reservation("released-old", { status: "released", settledAt: undefined, releasedAt: OLD }),
    reservation("reserved-old", { status: "reserved", settledAt: undefined }),
    reservation("settled-live-run", { workerRunId: "run-live" }),
    reservation("settled-recent", { settledAt: RECENT, updatedAt: RECENT }),
    // A long window in another workspace must not shield alpha's records.
    reservation("settled-long-window", { workspaceId: "beta", windowMs: 365 * DAY_MS }),
  ];

  const result = pruneRunHistory(data, { retentionDays: 30, now: NOW });

  assert.deepEqual(result, { activities: 1, agentRuns: 3, workerBudgetReservations: 2 });
  assert.deepEqual(
    data.activities.map((record) => record.id),
    ["recent-workspace", "old-activation", "old-bundle-import"],
  );
  assert.deepEqual(
    data.agentRuns.map((record) => record.id),
    ["old-running", "recent-success", "old-success-live-worker"],
  );
  assert.deepEqual(
    data.workerBudgetReservations.map((record) => record.id),
    ["reserved-old", "settled-live-run", "settled-recent", "settled-long-window"],
  );
});

test("pruneRunHistory keeps reservations a longer window in the same workspace still counts", () => {
  const data = withWorkerRuns();
  // Settled 87 days before NOW: past the 30-day record retention and its own
  // 1-day window, but inside a 120-day window another run in alpha reserves
  // under. Rolling enforcement sums every alpha reservation with the reserving
  // run's window, so pruning it would under-count that run's spend.
  data.workerBudgetReservations = [
    reservation("short-window-old", { windowMs: DAY_MS }),
    reservation("long-window-recent", {
      windowMs: 120 * DAY_MS,
      settledAt: RECENT,
      updatedAt: RECENT,
    }),
  ];
  const kept = pruneRunHistory(structuredClone(data), { retentionDays: 30, now: NOW });
  assert.equal(kept.workerBudgetReservations, 0);

  // Without the longer window, the short-window record is pruned as before.
  const shortOnly = structuredClone(data);
  shortOnly.workerBudgetReservations = shortOnly.workerBudgetReservations.filter(
    (record) => record.id === "short-window-old",
  );
  assert.equal(
    pruneRunHistory(shortOnly, { retentionDays: 30, now: NOW }).workerBudgetReservations,
    1,
  );

  // A live deployment whose pinned version declares a long rolling window also
  // protects the record, even before any reservation was made under it.
  const viaDeployment = structuredClone(shortOnly);
  viaDeployment.workerBudgetReservations = structuredClone(data.workerBudgetReservations).filter(
    (record) => record.id === "short-window-old",
  );
  const longWindowPolicy = {
    maxElapsedMs: 1_000,
    maxIterations: 1,
    maxProviderCostUsd: 1,
    maxConsecutiveFailures: 1,
    maxToolCalls: 1,
    rolling: {
      windowMs: 120 * DAY_MS,
      workspace: { maxProviderCostUsd: 10, maxBillableActions: 10 },
      deployment: { maxProviderCostUsd: 10, maxBillableActions: 10 },
    },
  };
  viaDeployment.workerVersions = [
    {
      id: "version-long",
      workspaceId: "alpha",
      content: { policy: { budgets: longWindowPolicy } },
    } as unknown as (typeof viaDeployment.workerVersions)[number],
  ];
  viaDeployment.workerDeployments = [
    {
      id: "deployment-long",
      workspaceId: "alpha",
      workerVersionId: "version-long",
      status: "active",
    } as unknown as (typeof viaDeployment.workerDeployments)[number],
  ];
  const retiredDeployment = structuredClone(viaDeployment);
  assert.equal(
    pruneRunHistory(viaDeployment, { retentionDays: 30, now: NOW }).workerBudgetReservations,
    0,
  );

  // A retired deployment no longer admits runs, so its window does not count.
  retiredDeployment.workerDeployments[0] = {
    ...retiredDeployment.workerDeployments[0],
    status: "retired",
  };
  assert.equal(
    pruneRunHistory(retiredDeployment, { retentionDays: 30, now: NOW }).workerBudgetReservations,
    1,
  );
});

test("pruneRunHistory shares one per-pass cap across collections, oldest first", () => {
  const data = withWorkerRuns();
  data.workerBudgetReservations = [
    reservation("r-newer", { settledAt: "2026-08-02T00:00:00.000Z" }),
    reservation("r-older", { settledAt: "2026-07-01T00:00:00.000Z" }),
  ];
  data.agentRuns = [agentRun("a-1"), agentRun("a-2")];
  data.activities = [activity("act-1")];

  const result = pruneRunHistory(data, { retentionDays: 30, maxPerPass: 3, now: NOW });

  assert.deepEqual(result, { activities: 0, agentRuns: 1, workerBudgetReservations: 2 });
  assert.equal(data.agentRuns.length, 1);
  assert.equal(data.activities.length, 1);
});

test("run-history retention deletes the dedicated sqlite rows too", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const store = await import("../packetagent-store.js");
  const { runJobsRetention } = await import("./retention.js");
  const dir = mkdtempSync(join(tmpdir(), "packetagent-history-retention-"));
  const previousStore = process.env.PACKETAGENT_STORE;
  const previousDbPath = process.env.PACKETAGENT_DB_PATH;
  process.env.PACKETAGENT_STORE = "sqlite";
  process.env.PACKETAGENT_DB_PATH = join(dir, "packetagent.sqlite");
  store.clearStoreCache();
  try {
    store.mutateStore((data) => {
      data.activities.push(activity("sqlite-old-activity"));
      data.agentRuns.push(agentRun("sqlite-old-run"));
    });
    const removed = await runJobsRetention({ recordRetentionDays: 30, now: NOW });
    assert.ok(removed >= 2);
    store.clearStoreCache();
    const reloaded = store.loadStore();
    assert.equal(
      reloaded.activities.some((record) => record.id === "sqlite-old-activity"),
      false,
    );
    assert.equal(
      reloaded.agentRuns.some((record) => record.id === "sqlite-old-run"),
      false,
    );
    const db = new DatabaseSync(process.env.PACKETAGENT_DB_PATH);
    try {
      const count = (sql: string) => (db.prepare(sql).get() as { count: number }).count;
      assert.equal(
        count("select count(*) as count from activities where id = 'sqlite-old-activity'"),
        0,
      );
      assert.equal(
        count("select count(*) as count from agent_runs where id = 'sqlite-old-run'"),
        0,
      );
    } finally {
      db.close();
    }
  } finally {
    store.clearStoreCache();
    if (previousStore === undefined) delete process.env.PACKETAGENT_STORE;
    else process.env.PACKETAGENT_STORE = previousStore;
    if (previousDbPath === undefined) delete process.env.PACKETAGENT_DB_PATH;
    else process.env.PACKETAGENT_DB_PATH = previousDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
