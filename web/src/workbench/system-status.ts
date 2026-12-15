import { createContext, useContext } from "react";

/** `overall` from GET /api/app/operations/health (src/operations-health.ts). */
export type OperationsOverall = "ok" | "degraded" | "down" | "disabled";

export interface SystemStatusValue {
  /** False when the viewer cannot read operations health (non-admin), so no indicator is shown. */
  readonly available: boolean;
  readonly overall: OperationsOverall | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export const SystemStatusContext = createContext<SystemStatusValue>({
  available: false,
  overall: null,
  loading: false,
  error: null,
});

export function useSystemStatus(): SystemStatusValue {
  return useContext(SystemStatusContext);
}

export type SystemStatusTone = "good" | "warn" | "danger" | "unknown";

export interface SystemStatusPresentation {
  readonly tone: SystemStatusTone;
  /** Short state word shown beside the dot and read by assistive tech. */
  readonly label: string;
}

/** Map the operations health read to the top-bar indicator. Never claims "healthy" without data. */
export function systemStatusPresentation(status: SystemStatusValue): SystemStatusPresentation {
  if (status.error) return { tone: "unknown", label: "unavailable" };
  if (!status.overall) return { tone: "unknown", label: status.loading ? "checking" : "unknown" };
  switch (status.overall) {
    case "ok":
      return { tone: "good", label: "healthy" };
    case "degraded":
      return { tone: "warn", label: "degraded" };
    case "down":
      return { tone: "danger", label: "down" };
    case "disabled":
      return { tone: "unknown", label: "disabled" };
  }
}

export function parseOperationsOverall(payload: unknown): OperationsOverall | null {
  const overall = (payload as { overall?: unknown } | null)?.overall;
  return overall === "ok" || overall === "degraded" || overall === "down" || overall === "disabled"
    ? overall
    : null;
}
