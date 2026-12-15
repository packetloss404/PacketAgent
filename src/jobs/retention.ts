import {
  mutateStoreAsync,
  type ActivityRecord,
  type AgentRunRecord,
  type AgentRunStatus,
  type JobRecord,
  type JobStatus,
  type PacketAgentData,
} from "../packetagent-store.js";
import {
  resolveWorkerRollingBudgetPolicy,
  type WorkerBudgetReservationRecord,
} from "../workers/budget-types.js";
import type { WorkerDeploymentStatus, WorkerRunStatus } from "../workers/types.js";

/**
 * Terminal jobs are history, not work. Without a bound they accumulate forever,
 * and because the SQLite backend rewrites the whole `jobs` table on every
 * store mutation, an unbounded table makes every scheduler poll progressively
 * more expensive until the process stops answering. Retention keeps the table
 * bounded: terminal jobs older than the window are dropped, newest-first, up to
 * a per-pass cap so a single cleanup never becomes its own long transaction.
 */
export const DEFAULT_JOB_RETENTION_DAYS = 7;
export const DEFAULT_JOB_RETENTION_MAX_PER_PASS = 5_000;

const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  "success",
  "failed",
  "canceled",
]);

export interface JobsRetentionOptions {
  retentionDays?: number;
  maxPerPass?: number;
  now?: Date;
}

export function parseJobRetentionDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_JOB_RETENTION_DAYS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_JOB_RETENTION_DAYS;
  return parsed;
}

/**
 * Removes up to `maxPerPass` terminal jobs whose last update is older than the
 * retention window. Queued and running jobs are never touched, regardless of
 * age. Returns the number removed.
 */
export function pruneTerminalJobs(
  data: PacketAgentData,
  options: JobsRetentionOptions = {},
): number {
  const retentionDays = options.retentionDays ?? DEFAULT_JOB_RETENTION_DAYS;
  const maxPerPass = Math.max(0, options.maxPerPass ?? DEFAULT_JOB_RETENTION_MAX_PER_PASS);
  const cutoff = (options.now ?? new Date()).getTime() - retentionDays * 86_400_000;
  if (maxPerPass === 0) return 0;

  const candidates = (Array.isArray(data.jobs) ? data.jobs : [])
    .filter((job: JobRecord) => {
      if (!TERMINAL_STATUSES.has(job.status)) return false;
      const updated = Date.parse(job.updatedAt);
      return Number.isFinite(updated) && updated < cutoff;
    })
    .sort((left: JobRecord, right: JobRecord) => {
      const cmp = Date.parse(left.updatedAt) - Date.parse(right.updatedAt);
      return cmp !== 0 ? cmp : left.id.localeCompare(right.id);
    })
    .slice(0, maxPerPass);

  if (candidates.length === 0) return 0;
  const drop = new Set(candidates.map((job: JobRecord) => job.id));
  data.jobs = data.jobs.filter((job: JobRecord) => !drop.has(job.id));
  return candidates.length;
}

/**
 * Run history other than jobs is bounded too. Records are pruned only when they
 * describe finished work older than the window and nothing live or
 * idempotency-bearing depends on them:
 *
 * - activities: except `activation`-scope activities and signed bundle imports,
 *   whose stable ids are dedupe keys (`recordActivity(..., { dedupe: true })`);
 * - agentRuns: terminal (`success`/`failed`/`canceled`) runs whose linked
 *   WorkerRun (if any) is terminal as well;
 * - workerBudgetReservations: `settled`/`released` reservations of a terminal
 *   WorkerRun that are older than both the window and the reservation's own
 *   rolling-budget window (so they no longer count toward any limit, and
 *   `reserve` cannot reuse their key because it requires a live fenced run).
 *
 * Worker notification deliveries are NOT pruned: their `deliveryKey` is the
 * send-once guard for attention notifications, so removing a delivered record
 * could re-send it.
 *
 * `PACKETAGENT_RECORD_RETENTION_DAYS` (default 30) sets the window; `0`
 * disables this pass. The pass shares the per-pass cap.
 */
export const DEFAULT_RECORD_RETENTION_DAYS = 30;

export function parseRecordRetentionDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RECORD_RETENTION_DAYS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
    return DEFAULT_RECORD_RETENTION_DAYS;
  }
  return parsed;
}

export interface RunHistoryRetentionOptions {
  /** Days to keep; 0 disables the pass. */
  retentionDays?: number;
  maxPerPass?: number;
  now?: Date;
}

export interface RunHistoryRetentionResult {
  activities: number;
  agentRuns: number;
  workerBudgetReservations: number;
}

const TERMINAL_AGENT_RUN_STATUSES: ReadonlySet<AgentRunStatus> = new Set<AgentRunStatus>([
  "success",
  "failed",
  "canceled",
]);

const TERMINAL_WORKER_RUN_STATUSES: ReadonlySet<WorkerRunStatus> = new Set<WorkerRunStatus>([
  "completed",
  "failed",
  "budget_exhausted",
  "cancelled",
]);

const DEDUPE_KEYED_ACTIVITY_EVENTS: ReadonlySet<string> = new Set(["agent.bundle_imported"]);

function olderThan(timestamp: string | undefined, cutoff: number): boolean {
  if (timestamp === undefined) return false;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) && parsed < cutoff;
}

function latestTimestamp(values: readonly (string | undefined)[]): string | undefined {
  let latest: string | undefined;
  let latestMs = -Infinity;
  for (const value of values) {
    if (value === undefined) continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > latestMs) {
      latest = value;
      latestMs = parsed;
    }
  }
  return latest;
}

/**
 * Remove finished run history older than the retention window, oldest first,
 * up to `maxPerPass` records in total across the collections.
 */
export function pruneRunHistory(
  data: PacketAgentData,
  options: RunHistoryRetentionOptions = {},
): RunHistoryRetentionResult {
  const result: RunHistoryRetentionResult = {
    activities: 0,
    agentRuns: 0,
    workerBudgetReservations: 0,
  };
  const retentionDays = options.retentionDays ?? DEFAULT_RECORD_RETENTION_DAYS;
  let budget = Math.max(0, options.maxPerPass ?? DEFAULT_JOB_RETENTION_MAX_PER_PASS);
  if (retentionDays <= 0 || budget === 0) return result;
  const nowMs = (options.now ?? new Date()).getTime();
  const cutoff = nowMs - retentionDays * 86_400_000;

  const workerRunStatus = new Map<string, WorkerRunStatus>();
  for (const run of Array.isArray(data.workerRuns) ? data.workerRuns : []) {
    workerRunStatus.set(`${run.workspaceId}\u0000${run.id}`, run.status);
  }
  const workerRunIsTerminal = (workspaceId: string, workerRunId: string): boolean => {
    const status = workerRunStatus.get(`${workspaceId}\u0000${workerRunId}`);
    return status !== undefined && TERMINAL_WORKER_RUN_STATUSES.has(status);
  };

  const reservations = Array.isArray(data.workerBudgetReservations)
    ? data.workerBudgetReservations
    : [];
  // A reservation is summed by every later reservation in its workspace using
  // the *reserving* run's window, which can be longer than the window the
  // record itself was made under. Keep everything that the longest window any
  // current reservation or live deployment in the workspace uses could count.
  const workspaceWindowMs = longestRollingWindowByWorkspace(data, reservations);
  const reservationsToDrop = takeOldest(
    reservations.filter((record: WorkerBudgetReservationRecord) => {
      if (record.status !== "settled" && record.status !== "released") return false;
      if (!workerRunIsTerminal(record.workspaceId, record.workerRunId)) return false;
      const finishedAt = reservationFinishedAt(record);
      const windowMs = Math.max(
        record.windowMs,
        workspaceWindowMs.get(record.workspaceId) ?? record.windowMs,
      );
      return olderThan(finishedAt, Math.min(cutoff, nowMs - windowMs));
    }),
    reservationFinishedAt,
    budget,
  );
  if (reservationsToDrop.size > 0) {
    data.workerBudgetReservations = reservations.filter(
      (record) => !reservationsToDrop.has(record),
    );
  }
  result.workerBudgetReservations = reservationsToDrop.size;
  budget -= reservationsToDrop.size;

  const agentRuns = Array.isArray(data.agentRuns) ? data.agentRuns : [];
  const agentRunsToDrop = takeOldest(
    agentRuns.filter((record: AgentRunRecord) => {
      if (!TERMINAL_AGENT_RUN_STATUSES.has(record.status)) return false;
      if (record.workerRunId && !workerRunIsTerminal(record.workspaceId, record.workerRunId)) {
        return false;
      }
      return olderThan(agentRunFinishedAt(record), cutoff);
    }),
    agentRunFinishedAt,
    budget,
  );
  if (agentRunsToDrop.size > 0) {
    data.agentRuns = agentRuns.filter((record) => !agentRunsToDrop.has(record));
  }
  result.agentRuns = agentRunsToDrop.size;
  budget -= agentRunsToDrop.size;

  const activities = Array.isArray(data.activities) ? data.activities : [];
  const activitiesToDrop = takeOldest(
    activities.filter(
      (record: ActivityRecord) =>
        record.scope !== "activation" &&
        !DEDUPE_KEYED_ACTIVITY_EVENTS.has(record.event) &&
        olderThan(record.occurredAt, cutoff),
    ),
    (record) => record.occurredAt,
    budget,
  );
  if (activitiesToDrop.size > 0) {
    data.activities = activities.filter((record) => !activitiesToDrop.has(record));
  }
  result.activities = activitiesToDrop.size;
  return result;
}

/** Deployments that can no longer admit runs, so their windows no longer matter. */
const INACTIVE_DEPLOYMENT_STATUSES: ReadonlySet<WorkerDeploymentStatus> =
  new Set<WorkerDeploymentStatus>(["retired", "rejected", "revoked"]);

/**
 * The longest rolling-budget window per workspace across its reservation
 * records and the pinned versions of its live (non-retired) deployments.
 */
function longestRollingWindowByWorkspace(
  data: PacketAgentData,
  reservations: readonly WorkerBudgetReservationRecord[],
): Map<string, number> {
  const longest = new Map<string, number>();
  const note = (workspaceId: string, windowMs: unknown): void => {
    if (typeof windowMs !== "number" || !Number.isFinite(windowMs) || windowMs <= 0) return;
    longest.set(workspaceId, Math.max(longest.get(workspaceId) ?? 0, windowMs));
  };
  for (const record of reservations) note(record.workspaceId, record.windowMs);

  const deployments = Array.isArray(data.workerDeployments) ? data.workerDeployments : [];
  const live = deployments.filter(
    (deployment) => !INACTIVE_DEPLOYMENT_STATUSES.has(deployment.status),
  );
  if (live.length === 0) return longest;
  const versions = new Map(
    (Array.isArray(data.workerVersions) ? data.workerVersions : []).map((version) => [
      `${version.workspaceId}\u0000${version.id}`,
      version,
    ]),
  );
  for (const deployment of live) {
    const version = versions.get(`${deployment.workspaceId}\u0000${deployment.workerVersionId}`);
    const budgets = version?.content?.policy?.budgets;
    if (!budgets) continue;
    try {
      note(deployment.workspaceId, resolveWorkerRollingBudgetPolicy(budgets).windowMs);
    } catch {
      // A malformed version policy is validated elsewhere; it must not stop pruning.
    }
  }
  return longest;
}

function reservationFinishedAt(record: WorkerBudgetReservationRecord): string | undefined {
  return latestTimestamp([record.settledAt, record.releasedAt, record.updatedAt]);
}

function agentRunFinishedAt(record: AgentRunRecord): string | undefined {
  return latestTimestamp([record.completedAt, record.updatedAt, record.createdAt]);
}

function takeOldest<T>(
  candidates: T[],
  timestamp: (record: T) => string | undefined,
  limit: number,
): Set<T> {
  if (limit <= 0 || candidates.length === 0) return new Set();
  const sorted =
    candidates.length > limit
      ? candidates.sort(
          (left, right) => Date.parse(timestamp(left) ?? "") - Date.parse(timestamp(right) ?? ""),
        )
      : candidates;
  return new Set(sorted.slice(0, limit));
}

export interface StoreRetentionOptions extends JobsRetentionOptions {
  /** Window for non-job run history; defaults to PACKETAGENT_RECORD_RETENTION_DAYS. */
  recordRetentionDays?: number;
}

/**
 * The hourly retention pass: terminal jobs, then other finished run history,
 * in one mutation and under one shared per-pass cap. Returns the number of
 * records removed.
 */
export async function runJobsRetention(options: StoreRetentionOptions = {}): Promise<number> {
  const maxPerPass = Math.max(0, options.maxPerPass ?? DEFAULT_JOB_RETENTION_MAX_PER_PASS);
  const recordRetentionDays =
    options.recordRetentionDays ??
    parseRecordRetentionDays(process.env.PACKETAGENT_RECORD_RETENTION_DAYS);
  return await mutateStoreAsync((data) => {
    const jobs = pruneTerminalJobs(data, { ...options, maxPerPass });
    const history = pruneRunHistory(data, {
      retentionDays: recordRetentionDays,
      maxPerPass: maxPerPass - jobs,
      ...(options.now ? { now: options.now } : {}),
    });
    return jobs + history.activities + history.agentRuns + history.workerBudgetReservations;
  });
}
