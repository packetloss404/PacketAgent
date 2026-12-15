import assert from "node:assert/strict";
import test from "node:test";
import {
  makeWorkerAttentionRequest,
  makeWorkerCheckpoint,
  makeWorkerDefinition,
  makeWorkerDeployment,
  makeWorkerRun,
  makeWorkerVersion,
  makeWorkerVersionContent,
} from "../__tests__/fixtures.js";
import { createPermissiveWorkerBudgetPort } from "../__tests__/budget-port.js";
import type { WorkerRollingBudgetPort } from "../budget-types.js";
import { compileWorkerCapabilityPolicy } from "../capabilities.js";
import { WorkerLifecycleError } from "../errors.js";
import type {
  JsonObject,
  WorkerBudgetPolicy,
  WorkerBudgetUsage,
  WorkerRetryPolicy,
  WorkerRun,
  WorkerSupervisorPhase,
} from "../types.js";
import { createSystemWorkerClock } from "./adapters.js";
import { createVirtualWorkerClock } from "./__tests__/virtual-clock.js";
import type {
  WorkerCheckpointWrite,
  WorkerClockPort,
  WorkerLease,
  WorkerRuntimeContext,
  WorkerRuntimeProviderRequest,
  WorkerRuntimeProviderResult,
  WorkerRuntimeToolCall,
  WorkerRuntimeToolResult,
  WorkerSupervisorPorts,
} from "./ports.js";
import {
  initialWorkerSupervisorState,
  parseWorkerEvaluation,
  reduceWorkerSupervisor,
} from "./reducer.js";
import { runWorkerSupervisor, WorkerRuntimeReleasedError } from "./supervisor.js";
import { WorkerRollingBudgetExceededError } from "../rolling-budget.js";

const DEFAULT_BUDGETS: WorkerBudgetPolicy = {
  maxElapsedMs: 1_000,
  maxIterations: 3,
  maxProviderCostUsd: 10,
  maxConsecutiveFailures: 3,
  maxToolCalls: 5,
};
const DEFAULT_RETRY: WorkerRetryPolicy = {
  maxAttempts: 3,
  initialBackoffMs: 1,
  maxBackoffMs: 2,
  backoffMultiplier: 2,
};

test("phase reducer alone selects explicit completion and budget terminal reasons", () => {
  let state = initialWorkerSupervisorState(
    {
      elapsedMs: 0,
      iterations: 0,
      providerCostUsd: 0,
      consecutiveFailures: 0,
      toolCalls: 0,
    },
    DEFAULT_BUDGETS,
  );
  state = reduceWorkerSupervisor(state, { type: "iteration.begin" });
  state = reduceWorkerSupervisor(state, {
    type: "provider.plan_succeeded",
    result: providerResult({ content: "ready" }),
  });
  const evaluation = parseWorkerEvaluation(
    '{"predicateId":"done","matched":true,"evidence":"verified"}',
    [{ id: "done", kind: "objective_satisfied", description: "done" }],
    1,
  );
  assert.ok(evaluation);
  state = reduceWorkerSupervisor(state, { type: "evaluation.accepted", evaluation });
  state = reduceWorkerSupervisor(state, { type: "checkpoint.saved" });
  state = reduceWorkerSupervisor(state, { type: "decide" });
  assert.deepEqual(state.terminal, {
    status: "completed",
    reason: "objective_satisfied",
    output: "ready",
  });

  const exhausted = reduceWorkerSupervisor(
    initialWorkerSupervisorState(
      {
        elapsedMs: 0,
        iterations: 0,
        providerCostUsd: 0,
        consecutiveFailures: 0,
        toolCalls: 0,
      },
      DEFAULT_BUDGETS,
    ),
    { type: "bound.reached", reason: "tool_call_limit" },
  );
  assert.equal(exhausted.terminal?.status, "budget_exhausted");
  assert.equal(exhausted.terminal?.reason, "tool_call_limit");
});

test("supervisor completes plan-act-evaluate-checkpoint-decide deterministically", async () => {
  const harness = runtimeHarness({
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({
            content: "release ready",
            toolCalls: [{ id: "call-1", name: "http_fetch", input: { url: "https://test" } }],
          })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":true,"evidence":"checks passed"}',
          }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(result.run.terminalReason, "objective_satisfied");
  assert.equal(harness.providerCalls, 2);
  assert.equal(harness.toolCalls, 1);
  assert.equal(harness.checkpoints, 4);
  assert.equal(result.run.budgetUsage.iterations, 1);
  assert.equal(result.run.budgetUsage.toolCalls, 1);
  assert.equal(
    harness.events.some((event) => event.type === "worker.policy.allowed"),
    true,
  );
  assert.equal(
    harness.events.some(
      (event) =>
        event.type === "worker.phase.evaluated" &&
        !Object.prototype.hasOwnProperty.call(event.data ?? {}, "evidence"),
    ),
    true,
  );
});

test("endless tool requests stop at the pre-execution tool-call bound", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxToolCalls: 2, maxIterations: 8 },
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({
            toolCalls: [
              {
                id: "repeated-tool",
                name: "http_fetch",
                input: { url: "https://test" },
              },
            ],
          })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":false,"evidence":"more work"}',
          }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "tool_call_limit");
  assert.equal(harness.toolCalls, 2);
  assert.ok(harness.providerCalls <= 5);
});

test("a provider that never settles is cut off by elapsed time", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 25 },
    provider: async () => await new Promise<WorkerRuntimeProviderResult>(() => undefined),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "elapsed_time");
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.toolCalls, 0);
});

test("operator abort interrupts a provider that ignores its signal", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 5_000 },
    provider: async () => await new Promise<WorkerRuntimeProviderResult>(() => undefined),
  });
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort("operator requested stop"), 10);
  try {
    const result = await runWorkerSupervisor({
      ...harness.input,
      signal: controller.signal,
    });
    assert.equal(result.run.status, "cancelled");
    assert.equal(result.run.terminalReason, "operator_cancelled");
    assert.ok(Date.now() - startedAt < 500);
    assert.equal(harness.providerCalls, 1);
    assert.equal(harness.toolCalls, 0);
  } finally {
    clearTimeout(timer);
  }
});

test("provider failures and invalid exit output have finite retry ceilings", async (t) => {
  await t.test("repeated provider errors", async () => {
    const harness = runtimeHarness({
      provider: async () => {
        throw new Error("scripted provider failure");
      },
    });
    const result = await runWorkerSupervisor(harness.input);
    assert.equal(result.run.status, "failed");
    assert.equal(result.run.terminalReason, "failure_limit");
    assert.equal(harness.providerCalls, 3);
    assert.equal(harness.toolCalls, 0);
    assert.equal(harness.events.filter((event) => event.type === "worker.phase.failed").length, 3);
  });

  await t.test("invalid evaluation", async () => {
    const harness = runtimeHarness({
      retry: { ...DEFAULT_RETRY, maxAttempts: 2 },
      provider: async (request) =>
        request.phase === "plan"
          ? providerResult({ content: "candidate" })
          : providerResult({ content: "not-json" }),
    });
    const result = await runWorkerSupervisor(harness.input);
    assert.equal(result.run.status, "failed");
    assert.equal(result.run.terminalReason, "failure_limit");
    assert.equal(harness.providerCalls, 3);
  });
});

test("failed tool attempts and their retry backoff remain journaled", async () => {
  const harness = runtimeHarness({
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({
            toolCalls: [
              {
                id: "failing-tool",
                name: "http_fetch",
                input: { url: "https://test" },
              },
            ],
          })
        : providerResult(),
    toolError: new Error("scripted tool failure"),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "failed");
  assert.equal(result.run.terminalReason, "failure_limit");
  assert.equal(harness.events.filter((event) => event.type === "worker.tool.failed").length, 3);
  assert.equal(harness.events.filter((event) => event.type === "worker.phase.failed").length, 3);
  assert.equal(
    harness.events
      .filter((event) => event.type === "worker.phase.failed")
      .every((event) => typeof event.data?.backoffMs === "number"),
    true,
  );
});

test("provider cost is charged before any subsequent phase can execute", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    provider: async () => providerResult({ costUsd: 0.5 }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "provider_cost");
  assert.equal(result.run.budgetUsage.providerCostUsd, 0.5);
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.toolCalls, 0);
});

test("provider calls reserve the worst-case remaining run cost before execution", async () => {
  const calls: string[] = [];
  const reservedAmounts: number[] = [];
  const settledAmounts: number[] = [];
  const permissive = createPermissiveWorkerBudgetPort();
  const rollingBudgets: WorkerRollingBudgetPort = {
    ...permissive,
    async reserve(input) {
      calls.push("reserve");
      reservedAmounts.push(input.amount);
      return await permissive.reserve(input);
    },
    async settle(input) {
      calls.push("settle");
      settledAmounts.push(input.actualAmount);
      return await permissive.settle(input);
    },
  };
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    rollingBudgets,
    provider: async () => {
      calls.push("provider");
      return providerResult({ costUsd: 0.1 });
    },
  });

  await runWorkerSupervisor(harness.input);

  assert.deepEqual(calls.slice(0, 3), ["reserve", "provider", "settle"]);
  assert.equal(reservedAmounts[0], 0.5);
  assert.equal(settledAmounts[0], 0.1);
});

test("rolling provider exhaustion prevents the provider call", async () => {
  const permissive = createPermissiveWorkerBudgetPort();
  const rollingBudgets: WorkerRollingBudgetPort = {
    ...permissive,
    async reserve(input) {
      return {
        allowed: false,
        code: "workspace_limit",
        kind: input.kind,
        requestedAmount: input.amount,
        reservedAndSettledAmount: input.policy.workspace.maxProviderCostUsd,
        limit: input.policy.workspace.maxProviderCostUsd,
      };
    },
  };
  const harness = runtimeHarness({ rollingBudgets });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "rolling_provider_cost");
  assert.equal(harness.providerCalls, 0);
  assert.equal(harness.toolCalls, 0);
});

test("rolling billable-action exhaustion prevents tool execution", async () => {
  const harness = runtimeHarness({
    provider: async () =>
      providerResult({
        toolCalls: [
          {
            id: "billable-call",
            name: "http_fetch",
            input: { url: "https://test" },
          },
        ],
      }),
    toolError: new WorkerRollingBudgetExceededError("billable_action", "deployment"),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "rolling_billable_actions");
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.toolCalls, 0);
});

test("a provider cannot invoke an undeclared or approval-required tool", async () => {
  const harness = runtimeHarness({
    provider: async () =>
      providerResult({
        toolCalls: [{ id: "call-unsafe", name: "shell_for_agent", input: { command: "echo" } }],
      }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "failed");
  assert.equal(result.run.terminalReason, "failure_limit");
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.toolCalls, 0);
});

test("approval-required work returns a durable waiting run without a tool or terminal write", async () => {
  const harness = runtimeHarness({
    attentionResolution: "waiting",
    provider: async () =>
      providerResult({
        toolCalls: [
          {
            id: "call-approval",
            name: "http_fetch",
            input: { url: "https://releases.example.test/latest" },
          },
        ],
      }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "waiting_for_approval");
  assert.equal(harness.attentionCalls, 1);
  assert.equal(harness.toolCalls, 0);
  assert.equal(harness.finalizations, 0);
  assert.equal(harness.events.filter((event) => event.type === "worker.policy.denied").length, 1);
});

test("an exact approval is rechecked at execution and completes the pending tool", async () => {
  const harness = runtimeHarness({
    attentionResolution: "approved",
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({
            toolCalls: [
              {
                id: "call-approval",
                name: "http_fetch",
                input: {
                  url: "https://releases.example.test/latest",
                },
              },
            ],
          })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":true,"evidence":"approved"}',
          }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(harness.attentionCalls, 1);
  assert.equal(harness.toolCalls, 1);
  assert.equal(
    harness.events.some(
      (event) =>
        event.type === "worker.policy.allowed" && event.data?.approvalGrantId === "approval-1",
    ),
    true,
  );
});

for (const phase of [
  "plan",
  "act",
  "evaluate",
  "checkpoint",
  "decide",
] satisfies readonly WorkerSupervisorPhase[]) {
  test(`operator cancellation at ${phase} prevents later Worker actions`, async () => {
    const harness = runtimeHarness({
      cancelAtPhase: phase,
      provider: async (request) =>
        request.phase === "plan"
          ? providerResult({
              content: "candidate",
              toolCalls: [{ id: "call-1", name: "http_fetch", input: { url: "https://test" } }],
            })
          : providerResult({
              content: '{"predicateId":"release-decision","matched":true,"evidence":"done"}',
            }),
    });

    const result = await runWorkerSupervisor(harness.input);

    assert.equal(result.run.status, "cancelled");
    assert.equal(result.run.terminalReason, "operator_cancelled");
    if (phase === "plan" || phase === "act") assert.equal(harness.toolCalls, 0);
    const expectedCheckpoints = {
      plan: 0,
      act: 2,
      evaluate: 3,
      checkpoint: 4,
      decide: 4,
      attention: 0,
    } satisfies Record<WorkerSupervisorPhase, number>;
    assert.equal(harness.checkpoints, expectedCheckpoints[phase]);
    assert.ok(harness.providerCalls <= 2);
    assert.ok(harness.toolCalls <= 1);
  });
}

test("deployment revocation is a distinct cancellation outcome", async () => {
  const harness = runtimeHarness({
    cancelAtPhase: "act",
    cancellationKind: "deployment_revoked",
    provider: async () =>
      providerResult({
        toolCalls: [{ id: "call-1", name: "http_fetch", input: { url: "https://test" } }],
      }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "cancelled");
  assert.equal(result.run.terminalReason, "deployment_revoked");
  assert.equal(harness.toolCalls, 0);
});

test("durable pause releases the supervisor before another action or terminal write", async () => {
  const harness = runtimeHarness({
    cancelAtPhase: "plan",
    cancellationKind: "paused",
    provider: async () =>
      providerResult({
        toolCalls: [{ id: "call-1", name: "http_fetch", input: { url: "https://test" } }],
      }),
  });

  await assert.rejects(
    runWorkerSupervisor(harness.input),
    (error: unknown) =>
      error instanceof WorkerRuntimeReleasedError && error.reason === "operator_paused",
  );
  assert.equal(harness.providerCalls, 0);
  assert.equal(harness.toolCalls, 0);
  assert.equal(harness.finalizations, 0);
});

test("pause detected through a fenced checkpoint conflict releases in-flight planning", async () => {
  const harness = runtimeHarness({
    cancellationKind: "paused",
    cancelAfterProviderCall: true,
    rejectCheckpointWhenCancelled: true,
    provider: async () =>
      providerResult({
        toolCalls: [{ id: "call-1", name: "http_fetch", input: { url: "https://test" } }],
      }),
  });

  await assert.rejects(
    runWorkerSupervisor(harness.input),
    (error: unknown) =>
      error instanceof WorkerRuntimeReleasedError && error.reason === "operator_paused",
  );
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.toolCalls, 0);
  assert.equal(harness.finalizations, 0);
});

test("lease theft releases execution without a post-theft tool or terminal write", async () => {
  const harness = runtimeHarness({
    loseLeaseAfterRenewals: 3,
    provider: async () =>
      providerResult({
        toolCalls: [{ id: "call-1", name: "http_fetch", input: { url: "https://test" } }],
      }),
  });

  await assert.rejects(
    runWorkerSupervisor(harness.input),
    (error: unknown) =>
      error instanceof WorkerRuntimeReleasedError && error.reason === "lease_lost",
  );
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.toolCalls, 0);
  assert.equal(harness.finalizations, 0);
});

test("a single operation spanning several lease TTLs completes on heartbeat renewals", async () => {
  const clock = createVirtualWorkerClock();
  const harness = runtimeHarness({
    clock,
    leaseTtlMs: 30_000,
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 600_000 },
    provider: async (request) => {
      await clock.sleep(100_000, request.signal);
      return request.phase === "plan"
        ? providerResult({ content: "candidate" })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":true,"evidence":"done"}',
          });
    },
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(result.run.terminalReason, "objective_satisfied");
  assert.equal(harness.providerCalls, 2);
  assert.equal(harness.finalizations, 1);
  // Two 100s calls against a 30s lease: at least nine 10s heartbeats each.
  assert.ok(harness.renewals >= 18, `expected heartbeat renewals, saw ${harness.renewals}`);
  assert.ok(result.run.budgetUsage.elapsedMs >= 200_000);
  assert.equal(result.run.budgetUsage.providerCostUsd, 0.02);
  assert.ok((harness.lastRenewedUsage?.elapsedMs ?? 0) >= 100_000);
  assert.equal(
    harness.events.some((event) => event.data?.terminalReason === "lease_lost"),
    false,
  );
});

test("a genuine renewal failure releases as lease_lost with advanced usage, and the next attempt converges", async () => {
  const clock = createVirtualWorkerClock();
  const harness = runtimeHarness({
    clock,
    leaseTtlMs: 30_000,
    loseLeaseAtMs: 25_000,
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 50_000 },
    provider: async (request) => {
      await clock.sleep(100_000, request.signal);
      return providerResult({ content: "candidate" });
    },
  });

  await assert.rejects(
    runWorkerSupervisor(harness.input),
    (error: unknown) =>
      error instanceof WorkerRuntimeReleasedError && error.reason === "lease_lost",
  );
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.finalizations, 0);
  // The heartbeat at 20s recorded usage before the lease was lost at 25s.
  const recorded = harness.lastRenewedUsage;
  assert.ok(recorded);
  assert.ok(recorded.elapsedMs >= 20_000, `expected advanced elapsed, saw ${recorded.elapsedMs}`);
  assert.equal(recorded.iterations, 1);

  const retryClock = createVirtualWorkerClock();
  const retry = runtimeHarness({
    clock: retryClock,
    leaseTtlMs: 30_000,
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 50_000 },
    budgetUsage: recorded,
    provider: async (request) => {
      await retryClock.sleep(100_000, request.signal);
      return providerResult({ content: "candidate" });
    },
  });

  const result = await runWorkerSupervisor(retry.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "elapsed_time");
  assert.equal(retry.providerCalls, 1);
  assert.ok(result.run.budgetUsage.elapsedMs >= 50_000);
  assert.ok(retryClock.elapsedMs <= 50_000 - recorded.elapsedMs + 1);
});

test("retry backoff longer than the lease TTL is not misreported as lease_lost", async () => {
  const clock = createVirtualWorkerClock();
  let attempts = 0;
  const harness = runtimeHarness({
    clock,
    leaseTtlMs: 30_000,
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 600_000 },
    retry: { maxAttempts: 3, initialBackoffMs: 45_000, maxBackoffMs: 45_000, backoffMultiplier: 1 },
    provider: async (request) => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient provider failure");
      return request.phase === "plan"
        ? providerResult({ content: "candidate" })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":true,"evidence":"done"}',
          });
    },
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(harness.providerCalls, 3);
  assert.equal(harness.finalizations, 1);
  assert.ok(clock.elapsedMs >= 45_000, `backoff should have elapsed, saw ${clock.elapsedMs}`);
  assert.ok(result.run.budgetUsage.elapsedMs >= 45_000);
  assert.equal(harness.events.filter((event) => event.type === "worker.phase.failed").length, 1);
});

interface RuntimeHarnessOptions {
  readonly budgets?: WorkerBudgetPolicy;
  readonly budgetUsage?: WorkerBudgetUsage;
  readonly clock?: WorkerClockPort;
  readonly leaseTtlMs?: number;
  readonly loseLeaseAtMs?: number;
  readonly retry?: WorkerRetryPolicy;
  readonly provider?: (
    request: WorkerRuntimeProviderRequest,
  ) => Promise<WorkerRuntimeProviderResult>;
  readonly cancelAtPhase?: WorkerSupervisorPhase;
  readonly cancellationKind?: "paused" | "operator_cancelled" | "deployment_revoked";
  readonly cancelAfterProviderCall?: boolean;
  readonly rejectCheckpointWhenCancelled?: boolean;
  readonly loseLeaseAfterRenewals?: number;
  readonly rollingBudgets?: WorkerRollingBudgetPort;
  readonly toolError?: Error;
  readonly attentionResolution?: "waiting" | "approved";
}

function runtimeHarness(options: RuntimeHarnessOptions = {}) {
  const clock = options.clock ?? createSystemWorkerClock();
  const leaseTtlMs = options.leaseTtlMs ?? 60_000;
  const budgets = options.budgets ?? DEFAULT_BUDGETS;
  const retry = options.retry ?? DEFAULT_RETRY;
  const baseContent = makeWorkerVersionContent();
  const content = makeWorkerVersionContent({
    ...(options.attentionResolution
      ? {
          tools: baseContent.tools.map((capability) => ({
            ...capability,
            approval: "always" as const,
          })),
        }
      : {}),
    policy: {
      budgets,
      retry,
      permissions: {
        default: "deny",
        allowedCapabilityIds: ["release-read"],
      },
      attention: baseContent.policy.attention,
    },
  });
  const now = clock.now();
  const lease: WorkerLease = {
    ownerId: "test-owner",
    fencingToken: 7,
    acquiredAt: now.toISOString(),
    renewedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + leaseTtlMs).toISOString(),
  };
  let currentLease = lease;
  let lastRenewedUsage: WorkerBudgetUsage | undefined;
  let revision = 2;
  let cancelled = false;
  let providerCalls = 0;
  let toolCalls = 0;
  let attentionCalls = 0;
  let checkpoints = 0;
  let renewals = 0;
  let finalizations = 0;
  const events: Array<{
    type: string;
    phase: WorkerSupervisorPhase;
    data?: JsonObject;
  }> = [];
  const checkpointWrites: WorkerCheckpointWrite[] = [];
  const executedCalls: WorkerRuntimeToolCall[] = [];
  const run = makeWorkerRun({
    status: "running",
    revision,
    runtimeLease: lease,
    ...(options.budgetUsage ? { budgetUsage: options.budgetUsage } : {}),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    startedAt: now.toISOString(),
  });
  const version = makeWorkerVersion({
    status: "validated",
    content,
    createdAt: now.toISOString(),
    validatedAt: now.toISOString(),
  });
  const compilation = compileWorkerCapabilityPolicy({
    workerVersionContentDigest: version.contentDigest,
    requestedCapabilities: content.tools,
    allowedCapabilityIds: content.policy.permissions.allowedCapabilityIds,
    credentialRefs: content.credentialRefs,
  });
  const context: WorkerRuntimeContext = {
    definition: makeWorkerDefinition({ status: "active" }),
    version,
    deployment: makeWorkerDeployment({
      status: "active",
      capabilityGrants: compilation.grants,
      compiledPolicy: compilation.policy,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      activatedAt: now.toISOString(),
    }),
    run,
    input: run.input ?? {},
  };

  const ports: WorkerSupervisorPorts = {
    budgets: options.rollingBudgets ?? createPermissiveWorkerBudgetPort(),
    clock,
    provider: {
      async call(request) {
        providerCalls += 1;
        const result = options.provider
          ? options.provider(request)
          : providerResult({
              content: '{"predicateId":"release-decision","matched":true,"evidence":"done"}',
            });
        const resolved = await result;
        if (options.cancelAfterProviderCall) cancelled = true;
        return resolved;
      },
    },
    tools: {
      definitions(capabilities) {
        return capabilities.map((capability) => ({
          name: capability.tool,
          description: capability.tool,
          inputSchema: {},
        }));
      },
      async authorize(input) {
        const matched = input.compiledPolicy?.capabilities.find(
          (entry) => entry.tool === input.call.name,
        );
        const capability =
          matched?.approval === "never" ||
          (matched?.approval === "always" &&
            input.approval?.capabilityId === matched.capabilityId &&
            input.approval.operationDigest === `sha256:${"a".repeat(64)}` &&
            input.approval.policyDigest === input.compiledPolicy?.policyDigest)
            ? matched
            : undefined;
        return {
          allowed: Boolean(capability),
          code: capability
            ? "allowed"
            : matched?.approval === "always"
              ? "approval_required"
              : "capability_not_granted",
          tool: input.call.name,
          verb: matched?.verb ?? "UNKNOWN",
          effect: matched?.effect ?? "execute",
          operationDigest: `sha256:${"a".repeat(64)}`,
          resourceCount: 1,
          resourceSchemes: ["https"],
          ...(input.compiledPolicy ? { policyDigest: input.compiledPolicy.policyDigest } : {}),
          ...(matched ? { capabilityId: matched.capabilityId } : {}),
        };
      },
      async execute(input): Promise<WorkerRuntimeToolResult> {
        const capability = input.compiledPolicy?.capabilities.find(
          (entry) =>
            entry.tool === input.call.name &&
            (entry.approval === "never" ||
              (entry.approval === "always" && input.approval?.capabilityId === entry.capabilityId)),
        );
        await input.recordPolicyDecision({
          allowed: Boolean(capability),
          code: capability ? "allowed" : "capability_not_granted",
          tool: input.call.name,
          verb: capability?.verb ?? "UNKNOWN",
          effect: capability?.effect ?? "execute",
          operationDigest: `sha256:${"a".repeat(64)}`,
          resourceCount: 1,
          resourceSchemes: ["https"],
          ...(input.compiledPolicy ? { policyDigest: input.compiledPolicy.policyDigest } : {}),
          ...(capability ? { capabilityId: capability.capabilityId } : {}),
          ...(input.approval
            ? {
                approvalGrantId: input.approval.grantId,
                attentionRequestId: input.approval.attentionRequestId,
              }
            : {}),
        });
        const timestamp = clock.now().toISOString();
        if (!capability) {
          return {
            callId: input.call.id,
            toolName: input.call.name,
            status: "error",
            error: "Worker policy denied test tool.",
            durationMs: 0,
            startedAt: timestamp,
            completedAt: timestamp,
          };
        }
        if (options.toolError) throw options.toolError;
        toolCalls += 1;
        executedCalls.push(input.call);
        return {
          callId: input.call.id,
          toolName: input.call.name,
          status: "ok",
          output: { ok: true },
          durationMs: 0,
          startedAt: timestamp,
          completedAt: timestamp,
        };
      },
    },
    cancellation: {
      async inspect() {
        return cancelled
          ? { kind: options.cancellationKind ?? ("operator_cancelled" as const) }
          : { kind: "active" as const };
      },
    },
    attention: {
      async resolve(input) {
        attentionCalls += 1;
        if (options.attentionResolution === "approved") {
          return {
            disposition: "approved" as const,
            approval: {
              grantId: "approval-1",
              attentionRequestId: "attention-1",
              actionId: input.actionId,
              capabilityId: input.policyDecision.capabilityId!,
              operationDigest: input.policyDecision.operationDigest,
              policyDigest: input.policyDecision.policyDigest!,
              scope: "once" as const,
              expiresAt: new Date(clock.now().getTime() + 30_000).toISOString(),
            },
          };
        }
        if (options.attentionResolution === "waiting") {
          const { runtimeLease: _lease, ...withoutLease } = context.run;
          return {
            disposition: "waiting" as const,
            attention: makeWorkerAttentionRequest({
              workerVersionContentDigest: context.version.contentDigest,
              policyDigest: context.deployment.compiledPolicy!.policyDigest,
              operationDigest: input.policyDecision.operationDigest,
              capabilityId: input.policyDecision.capabilityId!,
            }),
            run: {
              ...withoutLease,
              status: "waiting_for_approval" as const,
              revision: context.run.revision + 1,
              updatedAt: clock.now().toISOString(),
            },
            checkpointId: "checkpoint-attention",
            checkpointSequence: 0,
            runRevision: context.run.revision + 1,
          };
        }
        throw new Error("No approval attention was expected in this harness.");
      },
    },
    leases: {
      async renew(input) {
        renewals += 1;
        if (
          options.loseLeaseAfterRenewals !== undefined &&
          renewals > options.loseLeaseAfterRenewals
        ) {
          return null;
        }
        if (
          options.loseLeaseAtMs !== undefined &&
          input.now.getTime() - now.getTime() >= options.loseLeaseAtMs
        ) {
          return null;
        }
        if (input.budgetUsage) lastRenewedUsage = { ...input.budgetUsage };
        currentLease = {
          ...input.lease,
          renewedAt: input.now.toISOString(),
          expiresAt: new Date(input.now.getTime() + leaseTtlMs).toISOString(),
        };
        return currentLease;
      },
      async release() {
        return;
      },
    },
    events: {
      async append(input) {
        events.push({
          type: input.event.type,
          phase: input.event.phase,
          ...(input.event.data ? { data: input.event.data } : {}),
        });
        if (input.event.phase === options.cancelAtPhase) cancelled = true;
      },
    },
    checkpoints: {
      async save(write) {
        checkpointWrites.push(write);
        if (cancelled && options.rejectCheckpointWhenCancelled) {
          throw new WorkerLifecycleError("conflict", "run revision changed by control command");
        }
        checkpoints += 1;
        revision += 1;
        return {
          checkpointId: `checkpoint-${checkpoints}`,
          checkpointSequence: checkpoints - 1,
          runRevision: revision,
        };
      },
    },
    runs: {
      async finalize(input) {
        finalizations += 1;
        revision += 1;
        const { runtimeLease: _lease, ...withoutLease } = context.run;
        return {
          ...withoutLease,
          revision,
          status: input.finalization.status,
          terminalReason: input.finalization.terminalReason,
          budgetUsage: input.finalization.budgetUsage,
          ...(input.finalization.output !== undefined ? { output: input.finalization.output } : {}),
          ...(input.finalization.error !== undefined ? { error: input.finalization.error } : {}),
          updatedAt: input.now.toISOString(),
          completedAt: input.now.toISOString(),
        } as WorkerRun;
      },
    },
  };

  return {
    input: {
      context,
      lease,
      ports,
      signal: new AbortController().signal,
    },
    events,
    checkpointWrites,
    executedCalls,
    get providerCalls() {
      return providerCalls;
    },
    get toolCalls() {
      return toolCalls;
    },
    get checkpoints() {
      return checkpoints;
    },
    get finalizations() {
      return finalizations;
    },
    get attentionCalls() {
      return attentionCalls;
    },
    get renewals() {
      return renewals;
    },
    get lastRenewedUsage() {
      return lastRenewedUsage;
    },
  };
}

function providerResult(
  overrides: Partial<WorkerRuntimeProviderResult> & { readonly costUsd?: number } = {},
): WorkerRuntimeProviderResult {
  return {
    content: "",
    toolCalls: [],
    finishReason: "stop",
    usage: {
      promptTokens: 1,
      completionTokens: 1,
      costUsd: overrides.usage?.costUsd ?? 0.01,
    },
    model: "test-model",
    provider: "test-provider",
    ...overrides,
    ...(overrides.costUsd !== undefined
      ? {
          usage: {
            promptTokens: 1,
            completionTokens: 1,
            costUsd: overrides.costUsd,
          },
        }
      : {}),
  } as WorkerRuntimeProviderResult;
}

test("provider-local tool-call ids that repeat across iterations get run-unique action ids", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxIterations: 3 },
    provider: async (request) => {
      if (request.phase === "plan") {
        return providerResult({
          toolCalls: [{ id: "ollama-0", name: "http_fetch", input: { url: "https://test" } }],
        });
      }
      return providerResult({
        content: JSON.stringify({
          predicateId: "release-decision",
          matched: request.userPrompt.includes('"callId":"2:0:ollama-0"'),
          evidence: "second iteration",
        }),
      });
    },
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(result.run.budgetUsage.iterations, 2);
  assert.deepEqual(
    harness.executedCalls.map((call) => [call.id, call.providerToolCallId]),
    [
      ["1:0:ollama-0", "ollama-0"],
      ["2:0:ollama-0", "ollama-0"],
    ],
  );
  for (const write of harness.checkpointWrites) {
    assert.equal(new Set(write.completedActionIds).size, write.completedActionIds.length);
  }
  assert.deepEqual(harness.checkpointWrites.at(-1)?.completedActionIds, [
    "1:0:ollama-0",
    "2:0:ollama-0",
  ]);
});

test("an unusable evaluation result is charged to the per-run provider budget", async () => {
  const harness = runtimeHarness({
    retry: { ...DEFAULT_RETRY, maxAttempts: 2 },
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({ content: "candidate", costUsd: 0.1 })
        : providerResult({ finishReason: "length", costUsd: 0.25 }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "failed");
  assert.equal(result.run.terminalReason, "failure_limit");
  // One plan call plus two billed-but-unusable evaluation calls.
  assert.equal(Math.round(result.run.budgetUsage.providerCostUsd * 100) / 100, 0.6);
});

test("a matched evaluation whose cost lands exactly on the cap still completes", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({ content: "candidate", costUsd: 0.25 })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":true,"evidence":"done"}',
            costUsd: 0.25,
          }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(result.run.budgetUsage.providerCostUsd, 0.5);
});

test("an unmatched evaluation at the cap still ends on the provider-cost bound", async () => {
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    provider: async (request) =>
      request.phase === "plan"
        ? providerResult({ content: "candidate", costUsd: 0.25 })
        : providerResult({
            content: '{"predicateId":"release-decision","matched":false,"evidence":"more"}',
            costUsd: 0.25,
          }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "provider_cost");
});

function recordingBudgetPort(reserved: number[], settled: number[]): WorkerRollingBudgetPort {
  const permissive = createPermissiveWorkerBudgetPort();
  return {
    ...permissive,
    async reserve(input) {
      reserved.push(input.amount);
      return await permissive.reserve(input);
    },
    async settle(input) {
      settled.push(input.actualAmount);
      return await permissive.settle(input);
    },
  };
}

test("an unpriced provider call is charged its estimate and a second iteration still runs", async () => {
  const settled: number[] = [];
  const reserved: number[] = [];
  let evaluations = 0;
  const unpriced = { promptTokens: 200, completionTokens: 100, costUsd: 0.02, costUnknown: true };
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    rollingBudgets: recordingBudgetPort(reserved, settled),
    provider: async (request) => {
      if (request.phase === "plan")
        return providerResult({ content: "candidate", usage: unpriced });
      evaluations += 1;
      return providerResult({
        content: JSON.stringify({
          predicateId: "release-decision",
          matched: evaluations >= 2,
          evidence: evaluations >= 2 ? "done" : "more",
        }),
        usage: unpriced,
      });
    },
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(result.run.budgetUsage.iterations, 2);
  assert.deepEqual(settled, [0.02, 0.02, 0.02, 0.02]);
  // Each reservation is the run's remaining budget, which shrinks only by the
  // small estimate rather than being consumed whole by the first call.
  assert.equal(reserved.length, 4);
  assert.ok(reserved.every((amount) => amount > 0.4));
  assert.ok(Math.abs(result.run.budgetUsage.providerCostUsd - 0.08) < 1e-9);
  const unpricedEvents = harness.events.filter(
    (event) => event.type === "worker.provider.cost_unpriced",
  );
  assert.equal(unpricedEvents.length, 4);
  assert.ok(unpricedEvents.every((event) => event.data?.chargedCostUsd === 0.02));
});

test("an unpriced estimate above the reservation is capped at the reservation", async () => {
  const settled: number[] = [];
  const reserved: number[] = [];
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    rollingBudgets: recordingBudgetPort(reserved, settled),
    provider: async () =>
      providerResult({
        content: "candidate",
        usage: { promptTokens: 1_000_000, completionTokens: 1, costUsd: 5, costUnknown: true },
      }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.deepEqual(reserved, [0.5]);
  assert.deepEqual(settled, [0.5]);
  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "provider_cost");
  assert.equal(result.run.budgetUsage.providerCostUsd, 0.5);
  assert.equal(
    harness.events.some(
      (event) =>
        event.type === "worker.provider.cost_unpriced" && event.data?.chargedCostUsd === 0.5,
    ),
    true,
  );
});

test("an unpriced call with no usable estimate still fails closed at its full reservation", async () => {
  const settled: number[] = [];
  const reserved: number[] = [];
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxProviderCostUsd: 0.5 },
    rollingBudgets: recordingBudgetPort(reserved, settled),
    provider: async () =>
      providerResult({
        content: "candidate",
        usage: { promptTokens: 1, completionTokens: 1, costUsd: 0, costUnknown: true },
      }),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.deepEqual(reserved, [0.5]);
  assert.deepEqual(settled, [0.5]);
  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "provider_cost");
});

test("a rolling denial caused only by outstanding reservations defers instead of ending the run", async () => {
  const permissive = createPermissiveWorkerBudgetPort();
  let denials = 0;
  const harness = runtimeHarness({
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 5_000 },
    rollingBudgets: {
      ...permissive,
      async reserve(input) {
        if (denials < 2) {
          denials += 1;
          return {
            allowed: false,
            code: "workspace_limit",
            kind: input.kind,
            requestedAmount: input.amount,
            reservedAndSettledAmount: input.policy.workspace.maxProviderCostUsd,
            settledAmount: 0,
            limit: input.policy.workspace.maxProviderCostUsd,
          } as Awaited<ReturnType<WorkerRollingBudgetPort["reserve"]>>;
        }
        return await permissive.reserve(input);
      },
    },
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(denials, 2);
  assert.equal(result.run.budgetUsage.consecutiveFailures, 0);
  // One contiguous deferral period journals one event, not one per retry.
  assert.equal(harness.events.filter((event) => event.type === "worker.budget.deferred").length, 1);
});

test("deferral events are journaled per deferral period and on a scope change", async () => {
  const permissive = createPermissiveWorkerBudgetPort();
  // Reserve calls 1-5 (plan) are denied: workspace x3, then deployment x2.
  // Call 6 (plan) succeeds, call 7 (evaluate) is denied again, call 8 succeeds.
  const plan: readonly ("workspace_limit" | "deployment_limit" | null)[] = [
    "workspace_limit",
    "workspace_limit",
    "workspace_limit",
    "deployment_limit",
    "deployment_limit",
    null,
    "workspace_limit",
  ];
  let calls = 0;
  const harness = runtimeHarness({
    clock: createVirtualWorkerClock(),
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 600_000 },
    rollingBudgets: {
      ...permissive,
      async reserve(input) {
        const code = plan[calls];
        calls += 1;
        if (code) {
          const scope =
            code === "workspace_limit" ? input.policy.workspace : input.policy.deployment;
          return {
            allowed: false,
            code,
            kind: input.kind,
            requestedAmount: input.amount,
            reservedAndSettledAmount: scope.maxProviderCostUsd,
            settledAmount: 0,
            limit: scope.maxProviderCostUsd,
          } as Awaited<ReturnType<WorkerRollingBudgetPort["reserve"]>>;
        }
        return await permissive.reserve(input);
      },
    },
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "completed");
  assert.equal(calls, 8);
  assert.deepEqual(
    harness.events
      .filter((event) => event.type === "worker.budget.deferred")
      .map((event) => [event.data?.phase, event.data?.scope, event.data?.deferrals]),
    [
      ["plan", "workspace", 1],
      ["plan", "deployment", 4],
      ["evaluate", "workspace", 1],
    ],
  );
});

test("a transient store error outside a phase escapes for a checkpointed retry", async () => {
  const harness = runtimeHarness();
  let inspections = 0;
  const ports: WorkerSupervisorPorts = {
    ...harness.input.ports,
    cancellation: {
      async inspect() {
        inspections += 1;
        if (inspections === 3) throw new Error("store temporarily unavailable");
        return { kind: "active" as const };
      },
    },
  };

  await assert.rejects(
    runWorkerSupervisor({ ...harness.input, ports }),
    /store temporarily unavailable/,
  );
  assert.equal(harness.finalizations, 0);
});

test("a deadline that fires before monotonic time catches up ends on the elapsed bound", async () => {
  const system = createSystemWorkerClock();
  const clock: WorkerClockPort = {
    now: () => system.now(),
    monotonicMs: () => 0,
    async sleep(ms, signal) {
      // Simulates a timer that wakes early (for example a clamped delay).
      if (signal.aborted) throw new Error("aborted");
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  const harness = runtimeHarness({
    clock,
    budgets: { ...DEFAULT_BUDGETS, maxElapsedMs: 60_000 },
    provider: async () => await new Promise<WorkerRuntimeProviderResult>(() => undefined),
  });

  const result = await runWorkerSupervisor(harness.input);

  assert.equal(result.run.status, "budget_exhausted");
  assert.equal(result.run.terminalReason, "elapsed_time");
});

test("an unrestorable checkpoint quarantines the run instead of escaping", async () => {
  const harness = runtimeHarness();
  const result = await runWorkerSupervisor({
    ...harness.input,
    context: {
      ...harness.input.context,
      checkpoint: makeWorkerCheckpoint({
        workingMemory: { schemaVersion: "unknown/v0" },
      }),
    },
  });

  assert.equal(result.run.status, "quarantined");
  assert.equal(result.run.terminalReason, "unsafe_replay");
  assert.match(result.run.error ?? "", /could not be restored/);
  assert.equal(harness.providerCalls, 0);
  assert.equal(
    harness.events.some((event) => event.type === "worker.checkpoint.restore_failed"),
    true,
  );
});

test("the system clock chains sleeps longer than the Node timer ceiling", async () => {
  const clock = createSystemWorkerClock();
  const controller = new AbortController();
  let settled = false;
  const sleeping = clock.sleep(2 ** 31 + 5_000, controller.signal).then(
    () => {
      settled = true;
    },
    () => "aborted",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  controller.abort("done");
  assert.equal(await sleeping, "aborted");
});
