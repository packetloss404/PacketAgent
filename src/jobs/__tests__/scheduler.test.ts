import { test } from "node:test";
import assert from "node:assert/strict";
import {
  listInvitationEmailDeliveriesIndexed,
  resetStoreForTests,
} from "../../packetagent-store.js";
import {
  createAgent,
  createWorkspaceInvitation,
  handleInvitationEmailJob,
  INVITATION_EMAIL_JOB_TYPE,
  login,
  resendWorkspaceInvitation,
  updateAgent,
} from "../../packetagent-services.js";
import {
  PACKETAGENT_INVITATION_EMAIL_MODE_ENV,
  PACKETAGENT_INVITATION_EMAIL_RETRY_MAX_ATTEMPTS_ENV,
  PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV,
} from "../../invitation-email.js";
import {
  resetInvitationEmailDeliveryForTests,
  setInvitationEmailFetchForTests,
} from "../../invitation-email-delivery.js";
import {
  defaultJobSchedulerStorage,
  enqueueJob,
  enqueueRecurringJob,
  findJob as findJobForWorkspace,
  listJobs,
  maintainScheduledAgentJobs,
  updateJob as updateJobForWorkspace,
} from "../store.js";
import { JobDeferredError, JobReleasedError, JobScheduler } from "../scheduler.js";
import type { SchedulerLeaderLock } from "../scheduler-lock.js";
import { __resetSchedulerMetricsForTests, getJobTypeMetrics } from "../scheduler-metrics.js";
import {
  __resetSchedulerHeartbeatForTests,
  getSchedulerHeartbeat,
} from "../scheduler-heartbeat.js";
import { getOperationsStatus } from "../../operations-status.js";

function findJob(id: string) {
  return findJobForWorkspace("alpha", id);
}

function updateJob(id: string, patch: Parameters<typeof updateJobForWorkspace>[2]) {
  return updateJobForWorkspace("alpha", id, patch);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("scheduler runs a queued job and marks success", async () => {
  resetStoreForTests();
  const ran: string[] = [];
  const scheduler = new JobScheduler({ pollIntervalMs: 50 });
  scheduler.register({
    type: "test.add",
    async handle(job) {
      ran.push(job.id);
      return { ok: true };
    },
  });
  const job = enqueueJob({ workspaceId: "alpha", type: "test.add", payload: {} });
  scheduler.start();
  for (let i = 0; i < 40; i++) {
    const fresh = findJob(job.id);
    if (fresh?.status === "success") break;
    await wait(50);
  }
  await scheduler.stop();
  assert.equal(ran.length, 1);
  const fresh = findJob(job.id);
  assert.equal(fresh?.status, "success");
});

test("scheduler runs registered recovery reconciliation before claimed work", async () => {
  resetStoreForTests();
  const order: string[] = [];
  const scheduler = new JobScheduler({ pollIntervalMs: 50 });
  scheduler.registerReconciler({
    name: "test-recovery",
    intervalMs: 1_000,
    async run() {
      order.push("reconcile");
    },
  });
  scheduler.register({
    type: "test.after-recovery",
    async handle() {
      order.push("job");
      return { ok: true };
    },
  });
  const job = enqueueJob({
    workspaceId: "alpha",
    type: "test.after-recovery",
  });

  scheduler.start();
  for (let i = 0; i < 40; i++) {
    if (findJob(job.id)?.status === "success") break;
    await wait(50);
  }
  await scheduler.stop();

  assert.deepEqual(order.slice(0, 2), ["reconcile", "job"]);
});

test("scheduler runs reconcilers immediately after every restart", async () => {
  resetStoreForTests();
  let reconciliations = 0;
  const scheduler = new JobScheduler({ pollIntervalMs: 20 });
  scheduler.registerReconciler({
    name: "test.restart-recovery",
    intervalMs: 60_000,
    async run() {
      reconciliations += 1;
    },
  });

  scheduler.start();
  for (let i = 0; i < 20 && reconciliations < 1; i += 1) {
    await wait(20);
  }
  await scheduler.stop();

  scheduler.start();
  for (let i = 0; i < 20 && reconciliations < 2; i += 1) {
    await wait(20);
  }
  await scheduler.stop();

  assert.equal(reconciliations, 2);
});

test("scheduler retries failing job up to maxAttempts then marks failed", async () => {
  resetStoreForTests();
  let calls = 0;
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "test.fail",
    async handle() {
      calls++;
      throw new Error("boom");
    },
  });
  const job = enqueueJob({ workspaceId: "alpha", type: "test.fail", maxAttempts: 2 });
  // Patch backoff by manipulating job scheduledAt back to 'now' after a failure.
  scheduler.start();
  for (let i = 0; i < 60; i++) {
    const fresh = findJob(job.id);
    if (fresh?.status === "failed") break;
    if (fresh?.status === "queued") {
      // Force the requeue to be picked up immediately for test speed
      fresh.scheduledAt = new Date().toISOString();
    }
    await wait(40);
  }
  await scheduler.stop();
  const fresh = findJob(job.id);
  assert.equal(fresh?.status, "failed");
  assert.equal(calls, 2);
});

test("scheduler dead-letters invitation email retry jobs after webhook failures", async () => {
  const previousMode = process.env[PACKETAGENT_INVITATION_EMAIL_MODE_ENV];
  const previousUrl = process.env[PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV];
  const previousMaxAttempts = process.env[PACKETAGENT_INVITATION_EMAIL_RETRY_MAX_ATTEMPTS_ENV];
  try {
    process.env[PACKETAGENT_INVITATION_EMAIL_MODE_ENV] = "webhook";
    process.env[PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV] = "https://email.example/invitations";
    process.env[PACKETAGENT_INVITATION_EMAIL_RETRY_MAX_ATTEMPTS_ENV] = "2";
    resetStoreForTests();
    resetInvitationEmailDeliveryForTests();
    setInvitationEmailFetchForTests(async () => {
      throw new Error("provider unavailable");
    });
    const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
    const created = await createWorkspaceInvitation(auth.context, {
      email: "deadletter@test.example",
      role: "member",
    });
    const retryJobId = created.emailDelivery.retryJobId;
    assert.ok(retryJobId, "expected retry job id");

    const scheduler = new JobScheduler({ pollIntervalMs: 30 });
    scheduler.register({ type: INVITATION_EMAIL_JOB_TYPE, handle: handleInvitationEmailJob });
    scheduler.start();
    for (let i = 0; i < 80; i++) {
      const fresh = findJob(retryJobId);
      if (fresh?.status === "failed") break;
      if (fresh?.status === "queued")
        updateJob(fresh.id, { scheduledAt: new Date().toISOString() });
      await wait(40);
    }
    await scheduler.stop();

    const fresh = findJob(retryJobId);
    assert.equal(fresh?.status, "failed");
    assert.equal(fresh?.attempts, 2);
    assert.match(fresh?.error ?? "", /provider unavailable/);
    const deliveries = listInvitationEmailDeliveriesIndexed("alpha", created.invitation.id);
    assert.equal(deliveries.length, 3);
    assert.deepEqual(
      deliveries.map((delivery) => delivery.status),
      ["failed", "failed", "failed"],
    );
  } finally {
    resetInvitationEmailDeliveryForTests();
    restoreEnv(PACKETAGENT_INVITATION_EMAIL_MODE_ENV, previousMode);
    restoreEnv(PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV, previousUrl);
    restoreEnv(PACKETAGENT_INVITATION_EMAIL_RETRY_MAX_ATTEMPTS_ENV, previousMaxAttempts);
  }
});

test("invitation email retry jobs resolve the current invitation token", async () => {
  const previousMode = process.env[PACKETAGENT_INVITATION_EMAIL_MODE_ENV];
  const previousUrl = process.env[PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV];
  try {
    process.env[PACKETAGENT_INVITATION_EMAIL_MODE_ENV] = "webhook";
    process.env[PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV] = "https://email.example/invitations";
    resetStoreForTests();
    resetInvitationEmailDeliveryForTests();
    const webhookBodies: Array<{ token?: string; action?: string }> = [];
    setInvitationEmailFetchForTests(async (_url, init) => {
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as { token?: string; action?: string })
          : {};
      webhookBodies.push(body);
      if (webhookBodies.length === 1) throw new Error("first send failed");
      return new Response(null, { status: 204 });
    });
    const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
    const created = await createWorkspaceInvitation(auth.context, {
      email: "current-token@test.example",
      role: "member",
    });
    const retryJobId = created.emailDelivery.retryJobId;
    assert.ok(retryJobId, "expected retry job id");
    const originalToken = created.invitation.token;

    const resent = await resendWorkspaceInvitation(auth.context, created.invitation.id);
    assert.notEqual(resent.invitation.token, originalToken);
    const retryJob = findJob(retryJobId);
    assert.ok(retryJob, "expected retry job");

    await handleInvitationEmailJob(retryJob);

    assert.equal(webhookBodies.length, 3);
    assert.equal(webhookBodies[2]?.action, "create");
    assert.equal(webhookBodies[2]?.token, resent.invitation.token);
    assert.notEqual(webhookBodies[2]?.token, originalToken);
  } finally {
    resetInvitationEmailDeliveryForTests();
    restoreEnv(PACKETAGENT_INVITATION_EMAIL_MODE_ENV, previousMode);
    restoreEnv(PACKETAGENT_INVITATION_EMAIL_WEBHOOK_URL_ENV, previousUrl);
  }
});

test("scheduler marks no-handler job as failed", async () => {
  resetStoreForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  const job = enqueueJob({ workspaceId: "alpha", type: "test.unknown" });
  scheduler.start();
  for (let i = 0; i < 40; i++) {
    const fresh = findJob(job.id);
    if (fresh?.status === "failed") break;
    await wait(30);
  }
  await scheduler.stop();
  const fresh = findJob(job.id);
  assert.equal(fresh?.status, "failed");
  assert.match(fresh?.error ?? "", /no handler/);
});

test("scheduler deferral returns a job to the queue without consuming an attempt", async () => {
  resetStoreForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "test.deferred",
    async handle() {
      throw new JobDeferredError("waiting for a supervisor", new Date(Date.now() + 10 * 60 * 1000));
    },
  });
  const job = enqueueJob({ workspaceId: "alpha", type: "test.deferred" });
  scheduler.start();
  for (let i = 0; i < 40; i += 1) {
    const fresh = findJob(job.id);
    if (
      fresh?.status === "queued" &&
      fresh.attempts === 0 &&
      Date.parse(fresh.scheduledAt) > Date.now() + 60_000
    ) {
      break;
    }
    await wait(30);
  }
  await scheduler.stop();
  const fresh = findJob(job.id);
  assert.equal(fresh?.status, "queued");
  assert.equal(fresh?.attempts, 0);
  assert.equal(fresh?.error, undefined);
  assert.ok(Date.parse(fresh?.scheduledAt ?? "") > Date.now() + 60_000);
});

test("scheduler shutdown releases claimed work without consuming an attempt", async () => {
  resetStoreForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "test.release-on-shutdown",
    async handle(_job, context) {
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new JobReleasedError("scheduler shutdown");
    },
  });
  const job = enqueueJob({
    workspaceId: "alpha",
    type: "test.release-on-shutdown",
  });
  scheduler.start();
  for (let i = 0; i < 40; i += 1) {
    if (findJob(job.id)?.status === "running") break;
    await wait(30);
  }

  await scheduler.stop();

  const fresh = findJob(job.id);
  assert.equal(fresh?.status, "queued");
  assert.equal(fresh?.attempts, 0);
  assert.equal(fresh?.error, undefined);
});

test("listJobs returns workspace jobs newest-first with limit", () => {
  resetStoreForTests();
  for (let i = 0; i < 4; i++) enqueueJob({ workspaceId: "alpha", type: "x", payload: { i } });
  const list = listJobs("alpha", { limit: 2 });
  assert.equal(list.length, 2);
});

test("cron job re-enqueues itself after success", async () => {
  resetStoreForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "test.cron",
    async handle() {
      return "ok";
    },
  });
  const job = enqueueJob({ workspaceId: "alpha", type: "test.cron", cron: "*/5 * * * *" });
  scheduler.start();
  for (let i = 0; i < 50; i++) {
    const fresh = findJob(job.id);
    if (fresh?.status === "success") break;
    await wait(30);
  }
  await scheduler.stop();
  const allJobs = listJobs("alpha");
  const cronJobs = allJobs.filter((j) => j.type === "test.cron");
  // original = success, plus a new queued one for the next cron slot
  assert.ok(cronJobs.some((j) => j.status === "success"));
  assert.ok(cronJobs.some((j) => j.status === "queued"));
});

test("cron job re-enqueues its next occurrence after a terminal failure", async () => {
  resetStoreForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "test.cron-fail",
    async handle() {
      throw new Error("occurrence failed");
    },
  });
  const job = enqueueJob({
    workspaceId: "alpha",
    type: "test.cron-fail",
    cron: "*/5 * * * *",
    maxAttempts: 1,
  });
  scheduler.start();
  for (let i = 0; i < 50; i++) {
    if (findJob(job.id)?.status === "failed") break;
    await wait(30);
  }
  await scheduler.stop();
  const cronJobs = listJobs("alpha").filter((j) => j.type === "test.cron-fail");
  assert.equal(findJob(job.id)?.status, "failed");
  const next = cronJobs.find((j) => j.id !== job.id);
  assert.equal(next?.status, "queued");
  assert.equal(next?.cron, "*/5 * * * *");
  assert.ok(Date.parse(next!.scheduledAt) > Date.now());
});

test("an explicitly canceled cron job does not re-enqueue", async () => {
  resetStoreForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30, cancelWatchMs: 10 });
  scheduler.register({
    type: "test.cron-cancel",
    async handle(_job, ctx) {
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new Error("aborted by operator");
    },
  });
  const job = enqueueJob({
    workspaceId: "alpha",
    type: "test.cron-cancel",
    cron: "*/5 * * * *",
    maxAttempts: 1,
  });
  scheduler.start();
  for (let i = 0; i < 50; i++) {
    if (findJob(job.id)?.status === "running") break;
    await wait(10);
  }
  await defaultJobSchedulerStorage.cancelJob("alpha", job.id);
  for (let i = 0; i < 50; i++) {
    if (findJob(job.id)?.status === "canceled") break;
    await wait(20);
  }
  await scheduler.stop();
  assert.equal(findJob(job.id)?.status, "canceled");
  assert.equal(listJobs("alpha").filter((j) => j.type === "test.cron-cancel").length, 1);
});

test("scheduled agents do not maintain legacy agent.run recurrence jobs", () => {
  resetStoreForTests();
  const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
  const { agent } = createAgent(auth.context, {
    name: "Scheduled Agent",
    instructions: "Run on a schedule and summarize workspace state.",
    triggerKind: "schedule",
    schedule: "*/15 * * * *",
  });

  maintainScheduledAgentJobs(agent.id);
  maintainScheduledAgentJobs(agent.id);

  const queued = listJobs(auth.context.workspace.id, { status: "queued" }).filter(
    (job) => job.type === "agent.run" && job.payload.agentId === agent.id,
  );
  assert.equal(queued.length, 0);
});

test("non-schedule or inactive agents do not keep queued scheduled jobs", () => {
  resetStoreForTests();
  const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
  const { agent } = createAgent(auth.context, {
    name: "Toggle Agent",
    instructions: "Run on a schedule and summarize workspace state.",
    triggerKind: "schedule",
    schedule: "*/10 * * * *",
  });

  updateAgent(auth.context, agent.id, { triggerKind: "manual", schedule: "*/10 * * * *" });
  let queued = listJobs(auth.context.workspace.id, { status: "queued" }).filter(
    (job) => job.type === "agent.run" && job.payload.agentId === agent.id,
  );
  assert.equal(queued.length, 0);

  updateAgent(auth.context, agent.id, { triggerKind: "schedule", status: "paused" });
  queued = listJobs(auth.context.workspace.id, { status: "queued" }).filter(
    (job) => job.type === "agent.run" && job.payload.agentId === agent.id,
  );
  assert.equal(queued.length, 0);
});

test("invalid agent cron schedules do not enqueue jobs", () => {
  resetStoreForTests();
  const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
  const { agent } = createAgent(auth.context, {
    name: "Invalid Cron Agent",
    instructions: "Run on a schedule and summarize workspace state.",
    triggerKind: "schedule",
    schedule: "not a cron",
  });

  const queued = listJobs(auth.context.workspace.id, { status: "queued" }).filter(
    (job) => job.type === "agent.run" && job.payload.agentId === agent.id,
  );
  assert.equal(queued.length, 0);
});

test("scheduler cancels a seeded legacy scheduled agent.run job", async () => {
  resetStoreForTests();
  const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
  const { agent } = createAgent(auth.context, {
    name: "Runnable Scheduled Agent",
    instructions: "Run on a schedule and summarize workspace state.",
    triggerKind: "schedule",
    schedule: "*/20 * * * *",
  });
  const seeded = enqueueJob({
    workspaceId: auth.context.workspace.id,
    type: "agent.run",
    payload: { agentId: agent.id, triggerKind: "schedule" },
    cron: "*/20 * * * *",
  });
  updateJob(seeded.id, { scheduledAt: new Date().toISOString() });

  const ran: string[] = [];
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "agent.run",
    async handle(job) {
      ran.push(String(job.payload.agentId));
      return { ok: true };
    },
  });
  scheduler.start();
  for (let i = 0; i < 50; i++) {
    const fresh = findJob(seeded.id);
    if (fresh?.status === "canceled") break;
    await wait(30);
  }
  await scheduler.stop();

  assert.deepEqual(ran, []);
  assert.equal(findJob(seeded.id)?.status, "canceled");
});

test("scheduler registers leader probe on start and unregisters on stop", async () => {
  resetStoreForTests();
  __resetSchedulerMetricsForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 50 });
  scheduler.start();
  try {
    const status = getOperationsStatus();
    assert.equal(status.scheduler.leaderHeldLocally, true);
  } finally {
    await scheduler.stop();
  }
  const afterStop = getOperationsStatus();
  // probe cleared => mode "off" default still reports true (mode-default behavior).
  assert.equal(afterStop.scheduler.leaderHeldLocally, true);
});

test("scheduler heartbeat reports startedAt and ticks after start", async () => {
  resetStoreForTests();
  __resetSchedulerHeartbeatForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 20 });
  scheduler.start();
  try {
    for (let i = 0; i < 20; i++) {
      const heartbeat = getSchedulerHeartbeat();
      if (heartbeat.schedulerStartedAt !== null && heartbeat.ticksSinceStart >= 1) break;
      await wait(25);
    }
    const heartbeat = getSchedulerHeartbeat();
    assert.notEqual(heartbeat.schedulerStartedAt, null);
    assert.ok(
      heartbeat.ticksSinceStart >= 1,
      `expected ticksSinceStart >= 1, got ${heartbeat.ticksSinceStart}`,
    );
  } finally {
    await scheduler.stop();
  }
  const stopped = getSchedulerHeartbeat();
  assert.equal(stopped.schedulerStartedAt, null);
  assert.equal(stopped.ticksSinceStart, 0);
});

test("scheduler records job-type metrics for successful runs", async () => {
  resetStoreForTests();
  __resetSchedulerMetricsForTests();
  const scheduler = new JobScheduler({ pollIntervalMs: 30 });
  scheduler.register({
    type: "metrics.success",
    async handle() {
      return { ok: true };
    },
  });
  const job = enqueueJob({ workspaceId: "alpha", type: "metrics.success", payload: {} });
  scheduler.start();
  for (let i = 0; i < 40; i++) {
    const fresh = findJob(job.id);
    if (fresh?.status === "success") break;
    await wait(30);
  }
  await scheduler.stop();
  const metrics = getJobTypeMetrics().find((entry) => entry.type === "metrics.success");
  assert.ok(metrics, "expected metrics entry for metrics.success");
  assert.equal(metrics.totalRuns, 1);
  assert.equal(metrics.succeededRuns, 1);
  assert.equal(typeof metrics.lastDurationMs, "number");
  assert.ok((metrics.lastDurationMs ?? -1) >= 0);
});

test("completed legacy Agent schedule jobs do not recur", () => {
  resetStoreForTests();
  const auth = login({ email: "alpha@packetagent.local", password: "demo12345" });
  const { agent } = createAgent(auth.context, {
    name: "Input Scheduled Agent",
    instructions: "Run on a schedule and summarize workspace state.",
    triggerKind: "schedule",
    schedule: "*/20 * * * *",
  });
  const seeded = enqueueJob({
    workspaceId: auth.context.workspace.id,
    type: "agent.run",
    payload: {
      agentId: agent.id,
      triggerKind: "schedule",
      inputs: { mailbox: "support@example.com" },
    },
    cron: "*/20 * * * *",
  });
  updateJob(seeded.id, {
    status: "success",
  });

  const next = enqueueRecurringJob(
    findJob(seeded.id)!,
    new Date(Date.now() + 60_000).toISOString(),
  );

  assert.equal(next, null);
});

// --- Reliability bug regression tests ---------------------------------------

function captureConsole(method: "warn" | "error"): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console[method];
  console[method] = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console[method] = original;
    },
  };
}

test("store error while handling a job failure does not crash the scheduler (rejection handled)", async () => {
  resetStoreForTests();
  __resetSchedulerMetricsForTests();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const originalUpdate = defaultJobSchedulerStorage.updateJob;
  const originalFind = defaultJobSchedulerStorage.findJob;
  const captured = captureConsole("warn");
  try {
    // The handler throws so we enter runJob's failure path; the store writes in
    // that path then reject. Before the fix the rejection escaped runJob (launched
    // with `void this.runJob(job)` and no .catch) and crashed the process.
    defaultJobSchedulerStorage.findJob = async () => {
      throw new Error("store offline");
    };
    defaultJobSchedulerStorage.updateJob = async () => {
      throw new Error("store offline");
    };

    const scheduler = new JobScheduler({ pollIntervalMs: 20 });
    scheduler.register({
      type: "test.storefail",
      async handle() {
        throw new Error("handler boom");
      },
    });
    enqueueJob({ workspaceId: "alpha", type: "test.storefail" });
    scheduler.start();
    // Let the scheduler claim + run the job and continue ticking afterwards.
    await wait(300);
    await scheduler.stop();

    assert.deepEqual(
      unhandled,
      [],
      `expected no unhandled rejections, got: ${unhandled.map(String).join(", ")}`,
    );
    // The store error during failure-handling must be surfaced, not swallowed.
    assert.ok(
      captured.lines.some((line) => /failed to persist failure outcome/.test(line)),
      `expected a logged store-failure warning, got: ${JSON.stringify(captured.lines)}`,
    );
  } finally {
    captured.restore();
    defaultJobSchedulerStorage.updateJob = originalUpdate;
    defaultJobSchedulerStorage.findJob = originalFind;
    process.removeListener("unhandledRejection", onUnhandled);
  }
});

test("tick surfaces a leader-coordinator auth error instead of silently swallowing it", async () => {
  resetStoreForTests();
  __resetSchedulerMetricsForTests();
  const captured = captureConsole("error");
  // Coordinator throws the fail-closed auth error (see scheduler-http-coordinator.ts);
  // tick() must surface it rather than treating it as "not leader, keep spinning".
  const authError = new Error("scheduler leader coordinator returned 401");
  let acquireCalls = 0;
  const failingLock: SchedulerLeaderLock = {
    async acquire() {
      acquireCalls++;
      throw authError;
    },
    async release() {
      /* noop */
    },
    isHeld() {
      return false;
    },
  };
  const scheduler = new JobScheduler({ pollIntervalMs: 20, leaderLock: failingLock });
  try {
    scheduler.start();
    for (let i = 0; i < 30; i++) {
      if (acquireCalls >= 1 && captured.lines.length >= 1) break;
      await wait(20);
    }
  } finally {
    await scheduler.stop();
    captured.restore();
  }
  assert.ok(acquireCalls >= 1, "expected the leader lock to be acquired at least once");
  assert.ok(
    captured.lines.some((line) => /coordinator authentication failed/.test(line)),
    `expected a logged coordinator auth error, got: ${JSON.stringify(captured.lines)}`,
  );
});

test("recurring re-enqueue store failure is logged, not silently dropped", async () => {
  resetStoreForTests();
  __resetSchedulerMetricsForTests();
  const originalEnqueueRecurring = defaultJobSchedulerStorage.enqueueRecurringJob;
  const captured = captureConsole("warn");
  try {
    // Valid cron, but the store rejects when re-enqueuing the next occurrence.
    // Before the fix this transient error was swallowed by the same catch that
    // handles an invalid cron, silently stopping recurrence forever.
    defaultJobSchedulerStorage.enqueueRecurringJob = async () => {
      throw new Error("store offline");
    };

    const scheduler = new JobScheduler({ pollIntervalMs: 20 });
    scheduler.register({
      type: "test.cronfail",
      async handle() {
        return "ok";
      },
    });
    const job = enqueueJob({ workspaceId: "alpha", type: "test.cronfail", cron: "*/5 * * * *" });
    scheduler.start();
    for (let i = 0; i < 40; i++) {
      if (findJob(job.id)?.status === "success") break;
      await wait(20);
    }
    // Give the re-enqueue attempt a moment to run after the success update.
    await wait(60);
    await scheduler.stop();

    // The original job still completes (re-enqueue failure must not abort the run).
    assert.equal(findJob(job.id)?.status, "success");
    assert.ok(
      captured.lines.some((line) => /failed to re-enqueue recurring job/.test(line)),
      `expected a logged re-enqueue failure, got: ${JSON.stringify(captured.lines)}`,
    );
  } finally {
    captured.restore();
    defaultJobSchedulerStorage.enqueueRecurringJob = originalEnqueueRecurring;
  }
});
