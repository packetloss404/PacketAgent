import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/context/auth-state";
import { api } from "@/lib/api";
import { canManageWorkspaceRole } from "@/lib/roles";
import { brand } from "@/config/brand";
import { AsyncStateBoundary } from "@/components/AsyncStateBoundary";
import { MenuIcon, Sidebar, SIDEBAR_ID } from "./Shell";
import { I } from "./icons";
import { WorkbenchProvider } from "./WorkbenchContext";
import { CommandPaletteProvider } from "./CommandPalette";
import { useCommandPalette } from "./command-palette-state";
import { useApiData } from "./useApiData";
import { useWorkbench } from "./workbench-state";
import { LoggedOutView } from "./views/logged-out";
import {
  parseOperationsOverall,
  SystemStatusContext,
  type SystemStatusValue,
} from "./system-status";
import { DRAWER_MEDIA_QUERY, useMediaQuery } from "./use-media-query";

// Route-level code splitting: each view loads on first visit, so the shell and
// the Builder no longer pay for the sandbox console, run inspector, and twelve
// admin tabs up front.
const DashboardView = lazy(() =>
  import("./views/dashboard").then((m) => ({ default: m.DashboardView })),
);
const AgentsView = lazy(() => import("./views/agents").then((m) => ({ default: m.AgentsView })));
const AgentEditorView = lazy(() =>
  import("./views/agent-editor").then((m) => ({ default: m.AgentEditorView })),
);
const WorkerRunsView = lazy(() =>
  import("./views/worker-runs").then((m) => ({ default: m.WorkerRunsView })),
);
const WorkerRunDetailView = lazy(() =>
  import("./views/worker-run-detail").then((m) => ({ default: m.WorkerRunDetailView })),
);
const RunDeepView = lazy(() =>
  import("./views/run-deep").then((m) => ({ default: m.RunDeepView })),
);
const RunsView = lazy(() => import("./views/runs").then((m) => ({ default: m.RunsView })));
const RunDetailView = lazy(() =>
  import("./views/run-detail").then((m) => ({ default: m.RunDetailView })),
);
const SettingsView = lazy(() =>
  import("./views/settings").then((m) => ({ default: m.SettingsView })),
);
const AdminPage = lazy(() => import("./views/admin"));

const SYSTEM_STATUS_POLL_MS = 60_000;

export function ViewLoading() {
  return (
    <div style={{ padding: "26px 28px" }}>
      <AsyncStateBoundary
        state={{ kind: "loading", message: "Loading view…", role: "status", ariaLive: "polite" }}
      />
    </div>
  );
}

export default function Workbench() {
  const { session, loading, signIn, signOut } = useAuth();
  const navigate = useNavigate();

  const handleSignIn = () => {
    navigate("/sign-in");
  };

  if (loading) {
    return (
      <div className="wb-root">
        <div
          role="status"
          aria-live="polite"
          style={{
            height: "100vh",
            display: "grid",
            placeItems: "center",
            color: "var(--silver-300)",
          }}
        >
          Loading workbench…
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="wb-root">
        <LoggedOutView onSignIn={handleSignIn} />
      </div>
    );
  }

  // touch signIn so eslint doesn't complain it's unused; reserved for future inline-auth flow
  void signIn;

  return (
    <div className="wb-root">
      <WorkbenchProvider session={session} signOut={signOut}>
        <CommandPaletteProvider>
          <WorkbenchInner />
        </CommandPaletteProvider>
      </WorkbenchProvider>
    </div>
  );
}

function useOperationsStatus(): SystemStatusValue {
  const role = useWorkbench().session.workspace.role;
  // GET /api/app/operations/health is admin-only; other roles get no indicator
  // rather than a request that is bound to fail.
  const available = canManageWorkspaceRole(role);
  const health = useApiData(
    () => (available ? api.getOperationsHealth() : Promise.resolve(null)),
    [available],
  );
  const { refresh } = health;
  useEffect(() => {
    if (!available) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, SYSTEM_STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [available, refresh]);
  const overall = parseOperationsOverall(health.data);
  return useMemo(
    () => ({ available, overall, loading: health.loading, error: health.error }),
    [available, overall, health.loading, health.error],
  );
}

function WorkbenchInner() {
  // Sidebar agent badge from real agent count
  const agents = useApiData(() => api.listAgents(), []);
  const agentBadge = agents.data ? String(agents.data.length) : undefined;
  const systemStatus = useOperationsStatus();

  const isDrawer = useMediaQuery(DRAWER_MEDIA_QUERY);
  const { pathname } = useLocation();
  // The drawer remembers the route it was opened on, so any route change
  // closes it without an extra render pass.
  const [openPath, setOpenPath] = useState<string | null>(null);
  const drawerOpen = isDrawer && openPath === pathname;
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const closeNav = useCallback(() => setOpenPath(null), []);

  // Crossing the breakpoint closes the drawer, so it never reappears stale
  // when the window shrinks again.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(DRAWER_MEDIA_QUERY);
    const onChange = () => setOpenPath(null);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, []);

  // Focus moves into the drawer on open and back to the toggle on close.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (drawerOpen) closeRef.current?.focus();
    else if (wasOpen.current) toggleRef.current?.focus();
    wasOpen.current = drawerOpen;
  }, [drawerOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpenPath(null);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  return (
    <SystemStatusContext.Provider value={systemStatus}>
      <div className={`shell${drawerOpen ? " nav-open" : ""}`}>
        <Sidebar
          agentBadge={agentBadge}
          drawer={isDrawer}
          drawerOpen={drawerOpen}
          onCloseDrawer={closeNav}
          closeButtonRef={closeRef}
        />
        {drawerOpen ? <div className="nav-backdrop" aria-hidden="true" onClick={closeNav} /> : null}
        {/* While the drawer is open the page behind it is inert, like a modal. */}
        <main className="main" inert={drawerOpen}>
          {isDrawer ? (
            <MobileBar
              toggleRef={toggleRef}
              expanded={drawerOpen}
              onToggle={() => setOpenPath(drawerOpen ? null : pathname)}
            />
          ) : null}
          <div className="view">
            <Suspense fallback={<ViewLoading />}>
              <Routes>
                <Route index element={<Navigate to="builder" replace />} />
                <Route path="dashboard" element={<DashboardView />} />
                <Route path="agents" element={<AgentsView />} />
                <Route path="agents/new" element={<AgentEditorView />} />
                <Route path="agents/:id" element={<AgentEditorView />} />
                <Route path="runs" element={<WorkerRunsView />} />
                <Route path="runs/worker/:id" element={<WorkerRunDetailView />} />
                <Route path="runs/:id" element={<RunDeepView />} />
                <Route path="activity" element={<RunsView />} />
                <Route path="activity/:id" element={<RunDetailView />} />
                <Route path="settings" element={<SettingsView />} />
                <Route path="admin/:tab?" element={<AdminPage />} />
                <Route path="roles" element={<Navigate to="/admin/roles" replace />} />
                <Route path="sso" element={<Navigate to="/admin/sso" replace />} />
                <Route path="secrets" element={<Navigate to="/admin/secrets" replace />} />
                <Route path="rate-limits" element={<Navigate to="/admin/rate-limits" replace />} />
                <Route path="webhooks" element={<Navigate to="/admin/webhooks" replace />} />
                <Route
                  path="notifications"
                  element={<Navigate to="/admin/notifications" replace />}
                />
                <Route path="operations" element={<Navigate to="/admin/operations" replace />} />
                <Route
                  path="integrations"
                  element={<Navigate to="/admin/integrations" replace />}
                />
                <Route path="activation" element={<Navigate to="/admin/activation" replace />} />
                <Route path="sandbox" element={<Navigate to="/admin/sandbox" replace />} />
                <Route path="workflows" element={<Navigate to="/admin/workflows" replace />} />
                <Route path="billing" element={<Navigate to="/admin/billing" replace />} />
                <Route path="alerts" element={<Navigate to="/admin/operations" replace />} />
                <Route path="*" element={<RedirectToBuilder />} />
              </Routes>
            </Suspense>
          </div>
        </main>
      </div>
    </SystemStatusContext.Provider>
  );
}

/** Compact bar shown below the drawer breakpoint: navigation toggle, brand, and search. */
function MobileBar({
  toggleRef,
  expanded,
  onToggle,
}: {
  toggleRef: RefObject<HTMLButtonElement | null>;
  expanded: boolean;
  onToggle: () => void;
}) {
  const palette = useCommandPalette();
  return (
    <div className="mobile-bar">
      <button
        ref={toggleRef}
        type="button"
        className="mobile-bar-btn"
        aria-label="Open navigation"
        aria-expanded={expanded}
        aria-controls={SIDEBAR_ID}
        onClick={onToggle}
      >
        <MenuIcon size={16} />
      </button>
      <div className="mobile-bar-brand">
        <div className="brand-mark" aria-hidden="true"></div>
        <span className="brand-name">{brand.name}</span>
      </div>
      <button
        type="button"
        className="mobile-bar-btn"
        aria-label="Open command palette"
        onClick={() => palette.open()}
      >
        <I.search size={15} />
      </button>
    </div>
  );
}

function RedirectToBuilder() {
  const navigate = useNavigate();
  useEffect(() => {
    navigate("/builder", { replace: true });
  }, [navigate]);
  return null;
}
