import { randomUUID } from "node:crypto";
import type {
  JsonObject,
  WorkerCompiledCapability,
  WorkerRetryPolicy,
  WorkerRun,
} from "../types.js";
import type {
  WorkerLease,
  WorkerRuntimeContext,
  WorkerRuntimeProviderRequest,
  WorkerRuntimeProviderResult,
  WorkerSupervisorPorts,
} from "./ports.js";
import {
  initialWorkerSupervisorState,
  parseWorkerEvaluation,
  reduceWorkerSupervisor,
  type WorkerSupervisorState,
} from "./reducer.js";
import { restoreWorkerSupervisorState, snapshotWorkerSupervisorState } from "./checkpoint.js";
import { WorkerEffectInterruptionError, WorkerUnsafeReplayError } from "../effects.js";
import { WorkerLifecycleError } from "../errors.js";
import { resolveWorkerRollingBudgetPolicy } from "../budget-types.js";
import {
  isDeferrableWorkerRollingBudgetDenial,
  WorkerRollingBudgetExceededError,
} from "../rolling-budget.js";
import { redactedErrorMessage } from "../../security/redaction.js";
import type { ToolPolicyDecision, WorkerToolApprovalEvidence } from "../../tools/types.js";

export const WORKER_SCHEDULER_SHUTDOWN_REASON = "packetagent.scheduler_shutdown";
export const WORKER_OPERATOR_CANCEL_REASON = "packetagent.operator_cancelled";
/** A pending operation renews its lease this many times per lease TTL. */
const LEASE_HEARTBEATS_PER_TTL = 3;
/**
 * Floor for the wait after a rolling-budget reservation is deferred because
 * other runs hold outstanding (unsettled) reservations.
 */
const ROLLING_BUDGET_DEFERRAL_MIN_MS = 100;
const WORKER_TOOL_ACTOR = {
  type: "system" as const,
  id: "packetagent.worker-supervisor",
  displayName: "PacketAgent Worker Supervisor",
};

export class WorkerRuntimeReleasedError extends Error {
  readonly reason: "scheduler_shutdown" | "lease_lost" | "operator_paused" | "operator_controlled";

  constructor(reason: WorkerRuntimeReleasedError["reason"]) {
    super(`Worker runtime released: ${reason}`);
    this.name = "WorkerRuntimeReleasedError";
    this.reason = reason;
  }
}

class WorkerAwaitDeadlineError extends Error {
  constructor() {
    super("Worker await exceeded the remaining elapsed-time budget.");
    this.name = "WorkerAwaitDeadlineError";
  }
}

class WorkerOperationAbortedError extends Error {
  constructor() {
    super("Worker operation aborted.");
    this.name = "WorkerOperationAbortedError";
  }
}

class WorkerProviderPhaseError extends Error {
  readonly result: WorkerRuntimeProviderResult;
  readonly phase: "plan" | "evaluate";

  constructor(phase: "plan" | "evaluate", result: WorkerRuntimeProviderResult) {
    super(`Worker provider ${phase} phase ended with ${result.finishReason}.`);
    this.name = "WorkerProviderPhaseError";
    this.phase = phase;
    this.result = result;
  }
}

class WorkerProviderInvocationError extends Error {
  readonly providerCallId: string;
  readonly phase: "plan" | "evaluate";

  constructor(phase: "plan" | "evaluate", providerCallId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : `Worker provider ${phase} invocation failed.`, {
      cause,
    });
    this.name = "WorkerProviderInvocationError";
    this.phase = phase;
    this.providerCallId = providerCallId;
  }
}

class WorkerPerRunProviderBudgetExceededError extends Error {
  constructor() {
    super("Worker per-run provider budget has no remaining reservable amount.");
    this.name = "WorkerPerRunProviderBudgetExceededError";
  }
}

/**
 * The rolling budget could not reserve the call's worst-case cost only because
 * other runs hold outstanding reservations; settled spend alone still leaves
 * room. The call is retried after a backoff instead of ending the run.
 */
class WorkerRollingBudgetDeferredError extends Error {
  readonly scope: "workspace" | "deployment";

  constructor(scope: "workspace" | "deployment") {
    super(`Worker ${scope} rolling budget is temporarily held by outstanding reservations.`);
    this.name = "WorkerRollingBudgetDeferredError";
    this.scope = scope;
  }
}

/**
 * Derives the run-unique action id for a provider tool call. Provider tool-call
 * ids are only unique within one response (Ollama numbers them per response), so
 * the iteration and plan position make the id safe for receipts, approvals, and
 * checkpoint action ledgers.
 */
export function workerRunActionId(
  iteration: number,
  index: number,
  providerToolCallId: string,
): string {
  return `${iteration}:${index}:${providerToolCallId}`;
}

export function assignWorkerRunActionIds(
  result: WorkerRuntimeProviderResult,
  iteration: number,
): WorkerRuntimeProviderResult {
  return {
    ...result,
    toolCalls: result.toolCalls.map((call, index) => ({
      id: workerRunActionId(iteration, index, call.id),
      name: call.name,
      input: call.input,
      providerToolCallId: call.id,
    })),
  };
}

class WorkerCheckpointPersistenceError extends Error {
  constructor(readonly cause: unknown) {
    super(
      `Worker checkpoint persistence failed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "WorkerCheckpointPersistenceError";
  }
}

export interface RunWorkerSupervisorInput {
  readonly context: WorkerRuntimeContext;
  readonly lease: WorkerLease;
  readonly ports: WorkerSupervisorPorts;
  readonly signal: AbortSignal;
  readonly startupError?: string;
}

export interface RunWorkerSupervisorResult {
  readonly state: WorkerSupervisorState;
  readonly run: WorkerRun;
}

export async function runWorkerSupervisor(
  input: RunWorkerSupervisorInput,
): Promise<RunWorkerSupervisorResult> {
  const { context, ports, signal } = input;
  const retry = context.version.content.policy.retry;
  const limits = {
    ...context.version.content.policy.budgets,
    maxConsecutiveFailures: Math.min(
      context.version.content.policy.budgets.maxConsecutiveFailures,
      retry.maxAttempts,
    ),
  };
  let state = initialWorkerSupervisorState(context.run.budgetUsage, limits);
  let lease = input.lease;
  let rollingBudgetDeferrals = 0;
  // Scope and phase of the last journaled deferral in the current contiguous
  // deferral period, so retries do not each append an event (a full store
  // write in JSON mode).
  let journaledDeferral: string | undefined;
  let runRevision = context.run.revision;
  let checkpointSequence = context.checkpoint?.sequence ?? -1;
  const monotonicStartedAt = ports.clock.monotonicMs();
  const elapsedAtStart = context.run.budgetUsage.elapsedMs;

  const observeElapsed = (): void => {
    state = reduceWorkerSupervisor(state, {
      type: "elapsed.observed",
      elapsedMs: elapsedAtStart + Math.max(0, ports.clock.monotonicMs() - monotonicStartedAt),
    });
  };

  const inspectSignal = (): void => {
    if (!signal.aborted || state.terminal) return;
    if (signal.reason === WORKER_SCHEDULER_SHUTDOWN_REASON) {
      throw new WorkerRuntimeReleasedError("scheduler_shutdown");
    }
    state = reduceWorkerSupervisor(state, {
      type: "cancelled",
      reason: "operator_cancelled",
    });
  };

  const leaseHeartbeatMs = (): number => {
    const ttlMs = Date.parse(lease.expiresAt) - Date.parse(lease.renewedAt);
    const remainingMs = Date.parse(lease.expiresAt) - ports.clock.now().getTime();
    const basisMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : remainingMs;
    return Math.max(1, Math.floor(basisMs / LEASE_HEARTBEATS_PER_TTL));
  };

  /**
   * Keeps the execution lease alive while a single operation is pending.
   * Renewal also carries the current usage snapshot so the run ledger advances
   * even if the lease is genuinely lost before the next checkpoint. Resolves
   * with "lost" only when the store affirmatively reports the lease is no
   * longer ours, or a renewal could not be completed before expiry.
   */
  const keepLeaseAlive = async (guard: AbortSignal): Promise<"lost" | "released"> => {
    for (;;) {
      try {
        await ports.clock.sleep(leaseHeartbeatMs(), guard);
      } catch {
        return "released";
      }
      if (guard.aborted) return "released";
      observeElapsed();
      const now = ports.clock.now();
      let renewed: WorkerLease | null;
      try {
        renewed = await ports.leases.renew({
          workspaceId: context.run.workspaceId,
          workerRunId: context.run.id,
          lease,
          now,
          budgetUsage: state.usage,
        });
      } catch {
        if (guard.aborted) return "released";
        if (Date.parse(lease.expiresAt) <= ports.clock.now().getTime()) return "lost";
        continue;
      }
      if (guard.aborted) return "released";
      if (!renewed) return "lost";
      lease = renewed;
    }
  };

  const awaitBounded = async <T>(
    operation: (operationSignal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    observeElapsed();
    inspectSignal();
    if (state.terminal) throw new WorkerAwaitDeadlineError();
    const remainingMs = Math.max(1, limits.maxElapsedMs - state.usage.elapsedMs);
    const operationController = new AbortController();
    const guardController = new AbortController();
    let rejectAbort: ((error: Error) => void) | undefined;
    const onAbort = (): void => {
      operationController.abort(signal.reason);
      rejectAbort?.(new WorkerOperationAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
      if (signal.aborted) onAbort();
    });
    const deadline = ports.clock.sleep(remainingMs, guardController.signal).then(() => {
      operationController.abort("elapsed_time");
      throw new WorkerAwaitDeadlineError();
    });
    let rejectLeaseLost: ((error: Error) => void) | undefined;
    const leaseLost = new Promise<never>((_resolve, reject) => {
      rejectLeaseLost = reject;
    });
    void keepLeaseAlive(guardController.signal).then((outcome) => {
      if (outcome !== "lost" || guardController.signal.aborted) return;
      state = reduceWorkerSupervisor(state, { type: "cancelled", reason: "lease_lost" });
      operationController.abort("lease_lost");
      rejectLeaseLost?.(new WorkerRuntimeReleasedError("lease_lost"));
    });
    try {
      return await Promise.race([
        operation(operationController.signal),
        deadline,
        leaseLost,
        aborted,
      ]);
    } finally {
      guardController.abort();
      signal.removeEventListener("abort", onAbort);
      observeElapsed();
      inspectSignal();
    }
  };

  const refreshControl = async (): Promise<void> => {
    observeElapsed();
    inspectSignal();
    if (state.terminal) return;

    const cancellation = await awaitBounded(() =>
      ports.cancellation.inspect({
        workspaceId: context.run.workspaceId,
        workerRunId: context.run.id,
        workerDeploymentId: context.run.workerDeploymentId,
      }),
    );
    if (cancellation.kind === "paused") {
      throw new WorkerRuntimeReleasedError("operator_paused");
    }
    if (cancellation.kind !== "active") {
      state = reduceWorkerSupervisor(state, {
        type: "cancelled",
        reason: cancellation.kind,
      });
      return;
    }

    const now = ports.clock.now();
    if (Date.parse(lease.expiresAt) <= now.getTime()) {
      state = reduceWorkerSupervisor(state, { type: "cancelled", reason: "lease_lost" });
      throw new WorkerRuntimeReleasedError("lease_lost");
    }
    const renewed = await awaitBounded(() =>
      ports.leases.renew({
        workspaceId: context.run.workspaceId,
        workerRunId: context.run.id,
        lease,
        now,
        budgetUsage: state.usage,
      }),
    );
    if (!renewed) {
      state = reduceWorkerSupervisor(state, { type: "cancelled", reason: "lease_lost" });
      throw new WorkerRuntimeReleasedError("lease_lost");
    }
    lease = renewed;
  };

  const persistState = async (
    cursor = state.cursor,
  ): Promise<{ checkpointId: string; checkpointSequence: number }> => {
    try {
      const result = await awaitBounded(() =>
        ports.checkpoints.save({
          workspaceId: context.run.workspaceId,
          workerRunId: context.run.id,
          workerVersionId: context.run.workerVersionId,
          expectedRunRevision: runRevision,
          expectedCheckpointSequence: checkpointSequence,
          fencingToken: lease.fencingToken,
          cursor,
          budgetUsage: state.usage,
          workingMemory: snapshotWorkerSupervisorState(state),
          completedActionIds: state.completedActionIds,
          pendingApprovalIds: state.pendingApprovalIds,
          artifactRefs: state.artifactRefs,
          effectReceiptIds: state.effectReceiptIds,
        }),
      );
      runRevision = result.runRevision;
      checkpointSequence = result.checkpointSequence;
      return result;
    } catch (error) {
      if (
        error instanceof WorkerRuntimeReleasedError ||
        error instanceof WorkerAwaitDeadlineError ||
        error instanceof WorkerOperationAbortedError
      ) {
        throw error;
      }
      const control = await ports.cancellation.inspect({
        workspaceId: context.run.workspaceId,
        workerRunId: context.run.id,
        workerDeploymentId: context.run.workerDeploymentId,
      });
      if (control.kind !== "active") {
        throw new WorkerRuntimeReleasedError(
          control.kind === "paused" ? "operator_paused" : "operator_controlled",
        );
      }
      throw new WorkerCheckpointPersistenceError(error);
    }
  };

  const emit = async (type: string, summary: string, data?: JsonObject): Promise<void> => {
    await refreshControl();
    if (state.terminal) return;
    await awaitBounded(() =>
      ports.events.append({
        context,
        fencingToken: lease.fencingToken,
        event: {
          type,
          phase: state.phase,
          cursor: state.cursor,
          summary,
          ...(data ? { data } : {}),
        },
      }),
    );
    await refreshControl();
  };

  const appendPolicyDecision = async (decision: ToolPolicyDecision): Promise<void> => {
    await ports.events.append({
      context,
      fencingToken: lease.fencingToken,
      event: {
        type: decision.allowed ? "worker.policy.allowed" : "worker.policy.denied",
        phase: state.phase,
        cursor: state.cursor,
        summary: decision.allowed
          ? `Worker policy allowed ${decision.tool}.`
          : `Worker policy denied ${decision.tool}.`,
        data: {
          decision: decision.allowed ? "allow" : "deny",
          code: decision.code,
          tool: decision.tool,
          verb: decision.verb,
          effect: decision.effect,
          operationDigest: decision.operationDigest,
          resourceCount: decision.resourceCount,
          resourceSchemes: [...decision.resourceSchemes],
          ...(decision.policyDigest ? { policyDigest: decision.policyDigest } : {}),
          ...(decision.capabilityId ? { capabilityId: decision.capabilityId } : {}),
          ...(decision.approvalGrantId ? { approvalGrantId: decision.approvalGrantId } : {}),
          ...(decision.attentionRequestId
            ? { attentionRequestId: decision.attentionRequestId }
            : {}),
        },
      },
    });
  };

  const emitProviderFailure = async (error: unknown): Promise<void> => {
    if (error instanceof WorkerProviderInvocationError) {
      await emit("worker.provider.failed", "Worker provider call failed.", {
        providerCallId: error.providerCallId,
        phase: error.phase,
      });
      return;
    }
    if (error instanceof WorkerProviderPhaseError) {
      await emit("worker.provider.failed", "Worker provider call returned an unusable result.", {
        ...(error.result.providerCallId ? { providerCallId: error.result.providerCallId } : {}),
        phase: error.phase,
        finishReason: error.result.finishReason,
      });
    }
  };

  const failPhase = async (error: unknown): Promise<void> => {
    const message = error instanceof Error ? error.message : String(error);
    const failedPhase = state.phase;
    const consecutiveFailures = state.usage.consecutiveFailures + 1;
    const backoffMs = retryBackoffMs(retry, consecutiveFailures);
    await emit("worker.phase.failed", "Worker supervisor phase failed.", {
      phase: failedPhase,
      consecutiveFailures,
      backoffMs,
    });
    if (state.terminal) return;
    state = reduceWorkerSupervisor(state, { type: "phase.failed", error: message });
    if (state.terminal) return;
    await persistState();
    await refreshControl();
    if (state.terminal) return;
    await awaitBounded((operationSignal) => ports.clock.sleep(backoffMs, operationSignal));
    await refreshControl();
  };

  const applyBudgetExhaustion = (error: unknown): boolean => {
    if (error instanceof WorkerPerRunProviderBudgetExceededError) {
      state = reduceWorkerSupervisor(state, {
        type: "bound.reached",
        reason: "provider_cost",
      });
      return true;
    }
    if (error instanceof WorkerRollingBudgetExceededError) {
      state = reduceWorkerSupervisor(state, {
        type: "bound.reached",
        reason:
          error.kind === "provider_cost_usd" ? "rolling_provider_cost" : "rolling_billable_actions",
      });
      return true;
    }
    return false;
  };

  /**
   * A bounded await hit its elapsed-time deadline. The clock-driven deadline is
   * authoritative even if the monotonic observation lags it slightly, so a
   * non-terminal run ends on the elapsed-time bound instead of looping.
   */
  const applyAwaitDeadline = (): void => {
    observeElapsed();
    if (!state.terminal) {
      state = reduceWorkerSupervisor(state, { type: "bound.reached", reason: "elapsed_time" });
    }
  };

  /**
   * Waits out a rolling-budget deferral without consuming the failure budget.
   * The elapsed-time bound still caps how long a run can keep deferring.
   * `worker.budget.deferred` is journaled once per contiguous deferral period,
   * and again only if the limiting scope (or phase) changes.
   */
  const deferForRollingBudget = async (
    error: WorkerRollingBudgetDeferredError,
    phase: "plan" | "evaluate",
  ): Promise<void> => {
    rollingBudgetDeferrals += 1;
    const backoffMs = Math.max(
      ROLLING_BUDGET_DEFERRAL_MIN_MS,
      retryBackoffMs(retry, rollingBudgetDeferrals),
    );
    const deferral = `${phase}:${error.scope}`;
    if (journaledDeferral !== deferral) {
      journaledDeferral = deferral;
      await emit("worker.budget.deferred", "Worker provider call deferred by the rolling budget.", {
        phase,
        scope: error.scope,
        deferrals: rollingBudgetDeferrals,
        backoffMs,
      });
    }
    if (state.terminal) return;
    await awaitBounded((operationSignal) => ports.clock.sleep(backoffMs, operationSignal));
  };

  /** Journals a provider call whose cost could not be priced and was charged an estimate. */
  const recordUnpricedCost = async (
    result: WorkerRuntimeProviderResult,
    phase: "plan" | "evaluate",
  ): Promise<void> => {
    if (result.usage.costUnknown !== true) return;
    await emit(
      "worker.provider.cost_unpriced",
      "Worker provider call could not be priced; a conservative estimate was charged.",
      {
        ...(result.providerCallId ? { providerCallId: result.providerCallId } : {}),
        phase,
        provider: result.provider,
        model: result.model,
        chargedCostUsd: result.usage.costUsd,
      },
    );
  };

  try {
    if (context.checkpoint) {
      try {
        state = restoreWorkerSupervisorState(context.checkpoint, context.run.budgetUsage, limits);
      } catch (error) {
        // A checkpoint that cannot be restored can never be resumed safely;
        // quarantine instead of escaping and being retried forever.
        const message = redactedErrorMessage(error);
        await emit(
          "worker.checkpoint.restore_failed",
          "Worker checkpoint could not be restored; the run is quarantined.",
          { checkpointId: context.checkpoint.id },
        );
        state = reduceWorkerSupervisor(state, {
          type: "quarantined",
          error: `Worker checkpoint could not be restored: ${message}`,
        });
      }
    }
    if (!state.terminal) await emit("worker.run.started", "Worker supervisor started.");
    if (input.startupError) {
      while (!state.terminal) {
        state = reduceWorkerSupervisor(state, {
          type: "phase.failed",
          error: input.startupError,
        });
      }
    }

    while (!state.terminal) {
      await refreshControl();
      if (state.terminal) break;

      if (state.phase === "plan") {
        if (!state.iterationOpen) {
          state = reduceWorkerSupervisor(state, { type: "iteration.begin" });
          if (state.terminal) break;
          await persistState();
        }
        try {
          const result = assignWorkerRunActionIds(
            await callProvider(
              ports,
              context,
              state,
              lease.fencingToken,
              "plan",
              signal,
              awaitBounded,
            ),
            state.cursor.iteration,
          );
          rollingBudgetDeferrals = 0;
          journaledDeferral = undefined;
          await recordUnpricedCost(result, "plan");
          if (state.terminal) continue;
          state = reduceWorkerSupervisor(state, {
            type: "provider.plan_succeeded",
            result,
          });
          await persistState();
          await emit("worker.provider.completed", "Worker provider planning call completed.", {
            ...(result.providerCallId ? { providerCallId: result.providerCallId } : {}),
            phase: "plan",
            provider: result.provider,
            model: result.model,
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            costUsd: result.usage.costUsd,
            ...(result.usage.costUnknown === true ? { costUnknown: true } : {}),
          });
          await emit("worker.phase.planned", "Worker planning phase completed.", {
            iteration: state.cursor.iteration,
            requestedToolCalls: result.toolCalls.length,
            providerCostUsd: result.usage.costUsd,
            ...(result.providerCallId ? { providerCallId: result.providerCallId } : {}),
          });
        } catch (error) {
          if (
            error instanceof WorkerRuntimeReleasedError ||
            error instanceof WorkerCheckpointPersistenceError ||
            error instanceof WorkerEffectInterruptionError
          ) {
            throw error;
          }
          if (error instanceof WorkerUnsafeReplayError) {
            state = reduceWorkerSupervisor(state, {
              type: "quarantined",
              error: error.message,
            });
            continue;
          }
          if (applyBudgetExhaustion(error)) continue;
          if (error instanceof WorkerRollingBudgetDeferredError) {
            await deferForRollingBudget(error, "plan");
            continue;
          }
          if (error instanceof WorkerAwaitDeadlineError) {
            applyAwaitDeadline();
          } else {
            await emitProviderFailure(error);
            if (error instanceof WorkerProviderPhaseError) {
              await recordUnpricedCost(error.result, "plan");
              state = reduceWorkerSupervisor(state, {
                type: "provider.evaluation_charged",
                result: error.result,
              });
              if (state.terminal) continue;
            }
            await failPhase(error);
          }
        }
        continue;
      }

      if (state.phase === "act") {
        const call = state.pendingTools[state.cursor.actionIndex];
        if (!call) {
          state = reduceWorkerSupervisor(state, {
            type: "quarantined",
            error: "Worker action cursor did not resolve to a planned tool call.",
          });
          continue;
        }
        try {
          const authorizationInput = {
            workspaceId: context.run.workspaceId,
            workerDefinitionId: context.run.workerDefinitionId,
            workerRunId: context.run.id,
            workerVersionId: context.run.workerVersionId,
            workerVersionContentDigest: context.version.contentDigest,
            declaredCredentialRefs: context.version.content.credentialRefs,
            workerDeploymentId: context.run.workerDeploymentId,
            workerDeploymentRevision: context.deployment.revision,
            ...(context.deployment.compiledPolicy
              ? { compiledPolicy: context.deployment.compiledPolicy }
              : {}),
            budgetUsage: state.usage,
            actor: WORKER_TOOL_ACTOR,
            call,
            authorizedAt: ports.clock.now(),
            signal,
          };
          let approval: WorkerToolApprovalEvidence | undefined;
          let decision = await awaitBounded((operationSignal) =>
            ports.tools.authorize({
              ...authorizationInput,
              signal: operationSignal,
            }),
          );
          if (decision.code === "approval_required") {
            await appendPolicyDecision(decision);
            const resolution = await ports.attention.resolve({
              context,
              workspaceId: context.run.workspaceId,
              workerRunId: context.run.id,
              workerVersionId: context.run.workerVersionId,
              expectedRunRevision: runRevision,
              expectedCheckpointSequence: checkpointSequence,
              fencingToken: lease.fencingToken,
              cursor: state.cursor,
              budgetUsage: state.usage,
              workingMemory: snapshotWorkerSupervisorState(state),
              completedActionIds: state.completedActionIds,
              pendingApprovalIds: state.pendingApprovalIds,
              artifactRefs: state.artifactRefs,
              effectReceiptIds: state.effectReceiptIds,
              actionId: call.id,
              policyDecision: decision,
              requestedAt: ports.clock.now(),
            });
            if (resolution.disposition !== "approved") {
              state = {
                ...state,
                pendingApprovalIds: [
                  ...new Set([...state.pendingApprovalIds, resolution.attention.id]),
                ],
              };
              return { state, run: resolution.run };
            }
            approval = resolution.approval;
            decision = await awaitBounded((operationSignal) =>
              ports.tools.authorize({
                ...authorizationInput,
                approval,
                signal: operationSignal,
              }),
            );
          }
          if (!decision.allowed) {
            await appendPolicyDecision(decision);
            await failPhase(
              new Error(`Worker policy denied tool "${call.name}" (${decision.code}).`),
            );
            continue;
          }
          state = reduceWorkerSupervisor(state, { type: "tool.reserve" });
          if (state.terminal) continue;
          const result = await awaitBounded((operationSignal) =>
            ports.tools.execute({
              workspaceId: context.run.workspaceId,
              workerDefinitionId: context.run.workerDefinitionId,
              workerRunId: context.run.id,
              workerVersionId: context.run.workerVersionId,
              workerVersionContentDigest: context.version.contentDigest,
              declaredCredentialRefs: context.version.content.credentialRefs,
              workerDeploymentId: context.run.workerDeploymentId,
              workerDeploymentRevision: context.deployment.revision,
              ...(context.deployment.compiledPolicy
                ? { compiledPolicy: context.deployment.compiledPolicy }
                : {}),
              budgetUsage: state.usage,
              budgetPolicy: context.version.content.policy.budgets,
              actor: WORKER_TOOL_ACTOR,
              iteration: state.cursor.iteration,
              fencingToken: lease.fencingToken,
              reservedAt: ports.clock.now(),
              call,
              ...(approval ? { approval } : {}),
              recordPolicyDecision: appendPolicyDecision,
              signal: operationSignal,
            }),
          );
          await refreshControl();
          if (state.terminal) continue;
          if (result.status !== "ok") {
            await emit("worker.tool.failed", `Worker tool ${result.toolName} failed.`, {
              callId: result.callId,
              tool: result.toolName,
              status: result.status,
              durationMs: result.durationMs,
              ...(result.effectReceiptId ? { effectReceiptId: result.effectReceiptId } : {}),
            });
            await failPhase(new Error(result.error ?? `Tool ${result.toolName} failed.`));
            continue;
          }
          if (approval) {
            state = {
              ...state,
              pendingApprovalIds: state.pendingApprovalIds.filter(
                (id) => id !== approval.attentionRequestId,
              ),
            };
          }
          state = reduceWorkerSupervisor(state, {
            type: "tool.succeeded",
            result,
            ...(result.effectReceiptId ? { effectReceiptId: result.effectReceiptId } : {}),
          });
          await persistState();
          await emit("worker.tool.completed", `Worker tool ${result.toolName} completed.`, {
            callId: result.callId,
            tool: result.toolName,
            status: result.status,
            durationMs: result.durationMs,
            ...(result.effectReceiptId ? { effectReceiptId: result.effectReceiptId } : {}),
          });
        } catch (error) {
          if (
            error instanceof WorkerRuntimeReleasedError ||
            error instanceof WorkerCheckpointPersistenceError ||
            error instanceof WorkerEffectInterruptionError
          ) {
            throw error;
          }
          if (error instanceof WorkerUnsafeReplayError) {
            state = reduceWorkerSupervisor(state, {
              type: "quarantined",
              error: error.message,
            });
            continue;
          }
          if (applyBudgetExhaustion(error)) continue;
          if (error instanceof WorkerAwaitDeadlineError) {
            applyAwaitDeadline();
          } else {
            if (error instanceof WorkerProviderPhaseError) {
              state = reduceWorkerSupervisor(state, {
                type: "provider.evaluation_charged",
                result: error.result,
              });
              if (state.terminal) continue;
            }
            await emit("worker.tool.failed", `Worker tool ${call.name} failed.`, {
              callId: call.id,
              tool: call.name,
              status: "error",
            });
            await failPhase(error);
          }
        }
        continue;
      }

      if (state.phase === "evaluate") {
        try {
          const result = await callProvider(
            ports,
            context,
            state,
            lease.fencingToken,
            "evaluate",
            signal,
            awaitBounded,
          );
          rollingBudgetDeferrals = 0;
          journaledDeferral = undefined;
          await recordUnpricedCost(result, "evaluate");
          if (state.terminal) continue;
          // Parse before applying the cost bound: the call is already paid for,
          // so a matched exit evaluation completes even when its cost lands on
          // (or past) the per-run provider-cost cap.
          const evaluation = parseWorkerEvaluation(
            result.content,
            context.version.content.exitPredicates,
            state.cursor.iteration,
          );
          state = reduceWorkerSupervisor(state, {
            type: "provider.evaluation_charged",
            result,
            ...(evaluation?.matched ? { matchedEvaluation: true } : {}),
          });
          if (state.terminal) continue;
          await emit("worker.provider.completed", "Worker provider evaluation call completed.", {
            ...(result.providerCallId ? { providerCallId: result.providerCallId } : {}),
            phase: "evaluate",
            provider: result.provider,
            model: result.model,
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            costUsd: result.usage.costUsd,
            ...(result.usage.costUnknown === true ? { costUnknown: true } : {}),
          });
          if (!evaluation) {
            await failPhase(
              new Error("Provider returned an invalid or undeclared Worker exit evaluation."),
            );
            continue;
          }
          state = reduceWorkerSupervisor(state, {
            type: "evaluation.accepted",
            evaluation,
          });
          const checkpoint = await persistState({
            ...state.cursor,
            phase: "decide",
          });
          await emit("worker.checkpoint.saved", "Worker phase cursor checkpointed.", {
            checkpointId: checkpoint.checkpointId,
            runRevision,
          });
          state = reduceWorkerSupervisor(state, { type: "checkpoint.saved" });
          await emit("worker.phase.evaluated", "Worker exit predicate evaluated.", {
            predicateId: evaluation.predicateId,
            predicateKind: evaluation.predicateKind,
            matched: evaluation.matched,
            checkpointId: checkpoint.checkpointId,
            ...(result.providerCallId ? { providerCallId: result.providerCallId } : {}),
          });
        } catch (error) {
          if (
            error instanceof WorkerRuntimeReleasedError ||
            error instanceof WorkerCheckpointPersistenceError
          ) {
            throw error;
          }
          if (applyBudgetExhaustion(error)) continue;
          if (error instanceof WorkerRollingBudgetDeferredError) {
            await deferForRollingBudget(error, "evaluate");
            continue;
          }
          if (error instanceof WorkerAwaitDeadlineError) applyAwaitDeadline();
          else {
            await emitProviderFailure(error);
            if (error instanceof WorkerProviderPhaseError) {
              // An unusable evaluation result was still billed: charge the
              // per-run budget exactly as the planning path does.
              await recordUnpricedCost(error.result, "evaluate");
              state = reduceWorkerSupervisor(state, {
                type: "provider.evaluation_charged",
                result: error.result,
              });
              if (state.terminal) continue;
            }
            await failPhase(error);
          }
        }
        continue;
      }

      if (state.phase === "checkpoint") {
        try {
          const result = await persistState({
            ...state.cursor,
            phase: "decide",
          });
          state = reduceWorkerSupervisor(state, { type: "checkpoint.saved" });
          await emit("worker.checkpoint.saved", "Worker phase cursor checkpointed.", {
            checkpointId: result.checkpointId,
            runRevision,
          });
        } catch (error) {
          if (
            error instanceof WorkerRuntimeReleasedError ||
            error instanceof WorkerCheckpointPersistenceError
          ) {
            throw error;
          }
          if (error instanceof WorkerAwaitDeadlineError) applyAwaitDeadline();
          else await failPhase(error);
        }
        continue;
      }

      if (state.phase === "decide") {
        state = reduceWorkerSupervisor(state, { type: "decide" });
        if (!state.terminal) await persistState();
        continue;
      }

      state = reduceWorkerSupervisor(state, {
        type: "quarantined",
        error: `Unsupported supervisor phase ${state.phase}.`,
      });
    }
  } catch (error) {
    if (
      error instanceof WorkerRuntimeReleasedError ||
      error instanceof WorkerCheckpointPersistenceError ||
      error instanceof WorkerEffectInterruptionError
    ) {
      throw error;
    }
    if (error instanceof WorkerAwaitDeadlineError) {
      applyAwaitDeadline();
    } else if (!state.terminal) {
      // An unclassified error outside a phase (for example a transient store
      // failure while refreshing control state or renewing the lease) says
      // nothing about the Worker's own progress. Escape so the execution job
      // retries from the durable checkpoint under the scheduler's bounded
      // attempts, instead of forcing a healthy run to failure_limit.
      throw error;
    }
  }

  const selected = state.terminal;
  if (!selected) {
    throw new Error("Worker supervisor stopped without a reducer-selected terminal outcome.");
  }
  let run: WorkerRun;
  try {
    run = await ports.runs.finalize({
      context,
      finalization: {
        expectedRunRevision: runRevision,
        fencingToken: lease.fencingToken,
        status: selected.status,
        terminalReason: selected.reason,
        budgetUsage: state.usage,
        ...(selected.output !== undefined ? { output: selected.output } : {}),
        ...(selected.error !== undefined ? { error: selected.error } : {}),
      },
      now: ports.clock.now(),
    });
  } catch (error) {
    // A fenced conflict at the terminal write means this supervisor no longer
    // owns the run (lease replaced between heartbeats, or an operator moved
    // it). Release rather than fail so the next attempt resolves it cleanly.
    if (!(error instanceof WorkerLifecycleError) || error.code !== "conflict") throw error;
    const control = await ports.cancellation.inspect({
      workspaceId: context.run.workspaceId,
      workerRunId: context.run.id,
      workerDeploymentId: context.run.workerDeploymentId,
    });
    if (control.kind === "paused") throw new WorkerRuntimeReleasedError("operator_paused");
    if (control.kind !== "active") throw new WorkerRuntimeReleasedError("operator_controlled");
    throw new WorkerRuntimeReleasedError("lease_lost");
  }
  await ports.leases.release({
    workspaceId: context.run.workspaceId,
    workerRunId: context.run.id,
    lease,
    now: ports.clock.now(),
  });
  return { state, run };
}

async function callProvider(
  ports: WorkerSupervisorPorts,
  context: WorkerRuntimeContext,
  state: WorkerSupervisorState,
  fencingToken: number,
  phase: "plan" | "evaluate",
  parentSignal: AbortSignal,
  awaitBounded: <T>(operation: (signal: AbortSignal) => Promise<T>) => Promise<T>,
): Promise<WorkerRuntimeProviderResult> {
  const reservableAmount = state.limits.maxProviderCostUsd - state.usage.providerCostUsd;
  if (!Number.isFinite(reservableAmount) || reservableAmount <= 0) {
    throw new WorkerPerRunProviderBudgetExceededError();
  }
  const reservationResult = await ports.budgets.reserve({
    workspaceId: context.run.workspaceId,
    workerDeploymentId: context.run.workerDeploymentId,
    workerRunId: context.run.id,
    workerVersionId: context.run.workerVersionId,
    fencingToken,
    reservationKey: [
      context.run.id,
      fencingToken,
      "provider",
      phase,
      state.cursor.iteration,
      state.usage.consecutiveFailures,
    ].join(":"),
    kind: "provider_cost_usd",
    amount: reservableAmount,
    policy: resolveWorkerRollingBudgetPolicy(state.limits),
    now: ports.clock.now(),
  });
  if (!reservationResult.allowed) {
    const scope = reservationResult.code === "workspace_limit" ? "workspace" : "deployment";
    // Each call reserves the run's whole remaining cost, so concurrent runs can
    // be denied by one another's outstanding reservations even though settled
    // spend leaves room. That is contention, not exhaustion: defer and retry.
    if (isDeferrableWorkerRollingBudgetDenial(reservationResult)) {
      throw new WorkerRollingBudgetDeferredError(scope);
    }
    throw new WorkerRollingBudgetExceededError("provider_cost_usd", scope);
  }
  const request = providerRequest(context, state, phase, parentSignal, ports);
  let result: WorkerRuntimeProviderResult;
  try {
    result = await awaitBounded((signal) => ports.provider.call({ ...request, signal }));
  } catch (error) {
    await ports.budgets.release({
      workspaceId: context.run.workspaceId,
      workerRunId: context.run.id,
      fencingToken,
      reservationId: reservationResult.reservation.id,
      reason: "call_failed_before_result",
      now: ports.clock.now(),
    });
    if (
      error instanceof WorkerAwaitDeadlineError ||
      error instanceof WorkerOperationAbortedError ||
      error instanceof WorkerRuntimeReleasedError
    ) {
      throw error;
    }
    throw new WorkerProviderInvocationError(phase, request.providerCallId, error);
  }
  // An unpriced call (costUnknown) is charged its provider's conservative
  // estimate (token counts at the provider's dearest table rates), capped at
  // this call's reservation, so one unpriced call neither runs free nor books
  // the run's whole remaining budget as phantom spend. An adapter that flags
  // costUnknown without any usable estimate still fails closed at the full
  // reservation.
  if (result.usage.costUnknown === true) {
    result = {
      ...result,
      usage: {
        ...result.usage,
        costUsd: unpricedChargeUsd(result.usage, reservableAmount),
        costUnknown: true,
      },
    };
  }
  await ports.budgets.settle({
    workspaceId: context.run.workspaceId,
    workerRunId: context.run.id,
    fencingToken,
    reservationId: reservationResult.reservation.id,
    actualAmount: Math.max(0, result.usage.costUsd),
    now: ports.clock.now(),
  });
  if (
    result.finishReason === "error" ||
    result.finishReason === "length" ||
    result.finishReason === "refusal"
  ) {
    throw new WorkerProviderPhaseError(phase, result);
  }
  return result;
}

/**
 * The amount an unpriced provider call is charged: the provider's estimate,
 * capped at the reservation. A missing estimate (non-finite, negative, or zero
 * for a call that consumed tokens) is charged the full reservation.
 */
function unpricedChargeUsd(
  usage: WorkerRuntimeProviderResult["usage"],
  reservableAmount: number,
): number {
  const estimate = usage.costUsd;
  const consumedTokens = usage.promptTokens + usage.completionTokens > 0;
  if (!Number.isFinite(estimate) || estimate < 0 || (estimate === 0 && consumedTokens)) {
    return reservableAmount;
  }
  return Math.min(estimate, reservableAmount);
}

function providerRequest(
  context: WorkerRuntimeContext,
  state: WorkerSupervisorState,
  phase: "plan" | "evaluate",
  signal: AbortSignal,
  ports: WorkerSupervisorPorts,
): WorkerRuntimeProviderRequest {
  const content = context.version.content;
  const base = {
    providerCallId: randomUUID(),
    workspaceId: context.run.workspaceId,
    workerRunId: context.run.id,
    routeKey: content.execution.routeKey,
    ...(content.execution.providerId ? { providerId: content.execution.providerId } : {}),
    ...(content.execution.model ? { model: content.execution.model } : {}),
    phase,
    signal,
  } as const;
  if (phase === "plan") {
    return {
      ...base,
      systemPrompt:
        "You are the planning phase of a bounded PacketAgent Worker. Use only supplied tools. Return a concise result when no tool is needed.",
      userPrompt: [
        `OBJECTIVE: ${content.objective}`,
        `INSTRUCTIONS: ${content.instructions}`,
        `INPUT: ${JSON.stringify(context.input)}`,
        `ITERATION: ${state.cursor.iteration}`,
        state.toolResults.length > 0
          ? `PRIOR TOOL RESULTS: ${JSON.stringify(state.toolResults)}`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
      tools: ports.tools.definitions(executableCapabilities(context)),
    };
  }
  return {
    ...base,
    systemPrompt:
      "You are the evaluation phase of a bounded PacketAgent Worker. Return only JSON with predicateId, matched, and evidence. Test exactly one declared predicate.",
    userPrompt: [
      `OBJECTIVE: ${content.objective}`,
      `CANDIDATE OUTPUT: ${JSON.stringify(state.candidateOutput ?? null)}`,
      `TOOL RESULTS: ${JSON.stringify(state.toolResults)}`,
      `EXIT PREDICATES: ${JSON.stringify(content.exitPredicates)}`,
      'RESPONSE SHAPE: {"predicateId":"declared-id","matched":true,"evidence":"concise evidence"}',
    ].join("\n"),
    tools: [],
  };
}

function executableCapabilities(
  context: WorkerRuntimeContext,
): readonly WorkerCompiledCapability[] {
  return context.deployment.compiledPolicy?.capabilities ?? [];
}

function retryBackoffMs(policy: WorkerRetryPolicy, failure: number): number {
  const exponent = Math.max(0, failure - 1);
  return Math.min(
    policy.maxBackoffMs,
    Math.floor(policy.initialBackoffMs * policy.backoffMultiplier ** exponent),
  );
}
