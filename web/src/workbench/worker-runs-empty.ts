/**
 * Which empty state the Worker runs list shows. With no filters an empty list
 * means the workspace has never run a Worker, so it gets a first-run
 * explanation and a way to author one; with filters it is just "no match".
 */
export type WorkerRunsEmptyKind = "first-run" | "filtered";

export function workerRunsEmptyKind(input: {
  readonly status: string;
  readonly search: string;
  /** Total runs from the operations read model, when known. */
  readonly totalRuns?: number;
}): WorkerRunsEmptyKind {
  const filtered = input.status !== "all" || input.search.trim() !== "";
  if (filtered) return "filtered";
  if (input.totalRuns !== undefined && input.totalRuns > 0) return "filtered";
  return "first-run";
}

/**
 * Error that should replace the list. Once runs have loaded, a failed
 * background refresh must not blank them; it is shown as a warning instead.
 */
export function workerRunsBlockingError(input: {
  readonly hasRuns: boolean;
  readonly listError: string | null;
  readonly healthError: string | null;
}): { blocking: string | null; stale: string | null } {
  const error = input.listError ?? input.healthError;
  if (!error) return { blocking: null, stale: null };
  return input.hasRuns ? { blocking: null, stale: error } : { blocking: error, stale: null };
}
