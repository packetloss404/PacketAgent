import { randomUUID } from "node:crypto";
import {
  evaluateWorkerToolPolicy,
  type WorkerToolPolicyEvaluation,
} from "../workers/policy-enforcement.js";
import type { WorkerCapabilityEffect } from "../workers/types.js";
import { authorizeRegisteredWorkerToolExecution } from "./execution-guard.js";
import type { ToolCallRecord, ToolContext, ToolDefinition, ToolEffectDescriptor } from "./types.js";

/**
 * Thrown by {@link executeTool} for a Worker call to a mutating tool whose
 * handler was still running when its deadline (plus the abort grace period)
 * passed. The handler may still perform, or may already have performed, its
 * side effect, so the call has no trustworthy result. Throwing (instead of
 * returning a "timeout" record) keeps the Worker effect receipt "prepared":
 * the effect coordinator never marks it completed, and a retry of the same
 * action goes through the uncertain-effect path (quarantine for
 * non-replayable effects, reconciliation or keyed replay otherwise) instead
 * of re-issuing the mutation as if it had never happened.
 */
export class ToolOutcomeUncertainError extends Error {
  constructor(
    readonly toolName: string,
    readonly timeoutMs: number,
  ) {
    super(
      `tool "${toolName}" did not stop within ${ABORT_GRACE_MS}ms of its ${timeoutMs}ms deadline; ` +
        "its side effect may have occurred and its outcome is unknown.",
    );
    this.name = "ToolOutcomeUncertainError";
  }
}

/** The abort grace period expired while the handler was still running. */
class ToolAbortGraceExpiredError extends Error {
  constructor() {
    super("tool aborted");
    this.name = "ToolAbortGraceExpiredError";
  }
}

export interface ExecuteToolParams {
  tool: ToolDefinition;
  input: Record<string, unknown>;
  context: Omit<ToolContext, "signal"> & { signal?: AbortSignal };
}

export function preflightWorkerToolPolicy(input: {
  readonly tool: ToolDefinition;
  readonly toolInput: Record<string, unknown>;
  readonly context: ToolContext;
}): WorkerToolPolicyEvaluation | undefined {
  if (!input.context.worker) return undefined;
  const fallbackEffect = toolCapabilityEffect(input.tool);
  if (!input.tool.authorization) {
    return evaluateWorkerToolPolicy({
      tool: input.tool.name,
      worker: input.context.worker,
      fallbackEffect,
    });
  }
  try {
    const authorization = input.tool.authorization.describe(input.toolInput, input.context);
    const describedEffect = describeToolEffect(input.tool, input.toolInput);
    const expectedEffect =
      describedEffect.classification === "read_only"
        ? "read"
        : input.tool.side === "exec"
          ? "execute"
          : "write";
    return evaluateWorkerToolPolicy({
      tool: input.tool.name,
      descriptor:
        authorization.effect === expectedEffect
          ? authorization
          : { ...authorization, effect: expectedEffect },
      worker: input.context.worker,
      fallbackEffect,
    });
  } catch {
    return evaluateWorkerToolPolicy({
      tool: input.tool.name,
      descriptor: {
        verb: "UNKNOWN",
        resources: [],
        effect: fallbackEffect,
      },
      worker: input.context.worker,
      fallbackEffect,
    });
  }
}

export async function executeTool({
  tool,
  input,
  context,
}: ExecuteToolParams): Promise<ToolCallRecord> {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  const internalCtrl = new AbortController();
  if (context.signal) {
    if (context.signal.aborted) internalCtrl.abort();
    else context.signal.addEventListener("abort", () => internalCtrl.abort(), { once: true });
  }

  const timeoutMs = tool.timeoutMs ?? 30_000;
  const timer = setTimeout(() => internalCtrl.abort(), timeoutMs);

  let ctx: ToolContext = { ...context, signal: internalCtrl.signal };

  try {
    const policy = preflightWorkerToolPolicy({ tool, toolInput: input, context: ctx });
    if (policy) {
      await ctx.worker!.recordPolicyDecision(policy.decision);
      if (!policy.decision.allowed || !policy.decision.capabilityId || !policy.operation) {
        return {
          id,
          toolName: tool.name,
          input,
          error: `Worker policy denied tool "${tool.name}" (${policy.decision.code}).`,
          durationMs: Date.now() - t0,
          startedAt,
          completedAt: new Date().toISOString(),
          status: "error",
        };
      }
      const effect = describeToolEffect(tool, input);
      ctx = {
        ...ctx,
        worker: {
          ...ctx.worker!,
          capability: { id: policy.decision.capabilityId },
          effect: {
            classification: effect.classification,
            operation: effect.operation,
            effect: policy.operation.effect,
          },
        },
      };
      authorizeRegisteredWorkerToolExecution(ctx, tool.name);
    }
    const result = await raceAbort(tool.handle(input, ctx), internalCtrl.signal);
    return {
      id,
      toolName: tool.name,
      input,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
      ...(result.artifacts ? { artifacts: result.artifacts } : {}),
      durationMs: Date.now() - t0,
      startedAt,
      completedAt: new Date().toISOString(),
      status: result.ok ? "ok" : "error",
    };
  } catch (error) {
    const aborted = internalCtrl.signal.aborted;
    // Only a read-only call may be abandoned as a plain timeout while its
    // handler is still running. A mutating handler that outlived the grace
    // period may still be performing its effect.
    const unsettledMutation =
      error instanceof ToolAbortGraceExpiredError && toolCallMutates(tool, input, ctx);
    if (unsettledMutation && ctx.worker) {
      throw new ToolOutcomeUncertainError(tool.name, timeoutMs);
    }
    if (unsettledMutation) {
      // Legacy (non-Worker) agent loop: there is no effect receipt to keep
      // open, so report the timeout but tell the model the outcome is unknown
      // rather than implying nothing happened.
      return {
        id,
        toolName: tool.name,
        input,
        error:
          `tool "${tool.name}" timed out after ${timeoutMs}ms and did not stop; its side effect ` +
          "may have occurred. Verify the outcome before retrying.",
        durationMs: Date.now() - t0,
        startedAt,
        completedAt: new Date().toISOString(),
        status: "timeout",
      };
    }
    return {
      id,
      toolName: tool.name,
      input,
      error: aborted
        ? `tool "${tool.name}" timed out after ${timeoutMs}ms`
        : (error as Error).message,
      durationMs: Date.now() - t0,
      startedAt,
      completedAt: new Date().toISOString(),
      status: aborted ? "timeout" : "error",
    };
  } finally {
    clearTimeout(timer);
  }
}

/** How long a handler may take to wind down after its signal aborts. */
const ABORT_GRACE_MS = 1_000;

/**
 * Settles with the handler. Once the signal aborts the handler gets a short
 * grace period to return its own (canceled/killed) result; after that the
 * race rejects, so a handler that ignores its signal can no longer hold the
 * caller past the deadline. Its eventual settlement is then ignored.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    let graceTimer: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      graceTimer = setTimeout(() => reject(new ToolAbortGraceExpiredError()), ABORT_GRACE_MS);
    };
    const finish = (): void => {
      signal.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        finish();
        resolve(value);
      },
      (error: unknown) => {
        finish();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function describeToolEffect(
  tool: ToolDefinition,
  input: Record<string, unknown>,
): ToolEffectDescriptor {
  return (
    tool.effect?.describe(input) ?? {
      classification: tool.side === "read" ? "read_only" : "non_replayable_mutation",
      operation: tool.name,
    }
  );
}

/**
 * Whether a call may change external state. A Worker call uses the effect
 * classification its policy was authorized with; otherwise the tool's own
 * effect descriptor (or its declared side) decides.
 */
function toolCallMutates(
  tool: ToolDefinition,
  input: Record<string, unknown>,
  ctx: ToolContext,
): boolean {
  const classification =
    ctx.worker?.effect?.classification ?? safeDescribeToolEffect(tool, input).classification;
  return classification !== "read_only";
}

function safeDescribeToolEffect(
  tool: ToolDefinition,
  input: Record<string, unknown>,
): ToolEffectDescriptor {
  try {
    return describeToolEffect(tool, input);
  } catch {
    // A descriptor that cannot describe this input fails closed as a mutation.
    return { classification: "non_replayable_mutation", operation: tool.name };
  }
}

function toolCapabilityEffect(tool: ToolDefinition): WorkerCapabilityEffect {
  if (tool.side === "read") return "read";
  if (tool.side === "exec") return "execute";
  return "write";
}
