import { Fragment, useState, type ReactNode, type Ref } from "react";
import { useNavigate } from "react-router-dom";

import { I, Icon, type IconKey } from "./icons";
import { useActiveView, type ViewKey } from "./active-view";
import { useUser, useWorkbench, useWorkspaceName } from "./workbench-state";
import { useCommandPalette } from "./command-palette-state";
import { systemStatusPresentation, useSystemStatus } from "./system-status";
import { brand } from "@/config/brand";

type NavSpec = { id: ViewKey; label: string; icon: IconKey; badge?: string; title?: string };

export const SIDEBAR_ID = "workbench-sidebar";

export function MenuIcon({ size = 16 }: { size?: number }) {
  return <Icon size={size} d="M4 6h16M4 12h16M4 18h16" aria-hidden="true" />;
}

export function Sidebar({
  agentBadge,
  drawer = false,
  drawerOpen = false,
  onCloseDrawer,
  closeButtonRef,
}: {
  agentBadge?: string;
  /** True below the drawer breakpoint: the sidebar is an off-canvas drawer. */
  drawer?: boolean;
  drawerOpen?: boolean;
  onCloseDrawer?: () => void;
  closeButtonRef?: Ref<HTMLButtonElement>;
}) {
  const navigate = useNavigate();
  const active = useActiveView();
  const { signOut } = useWorkbench();
  const user = useUser();
  const workspaceName = useWorkspaceName();
  const role = useWorkbench().session.workspace.role ?? "member";
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const palette = useCommandPalette();

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
    } catch (error) {
      setSignOutError(
        `Sign-out failed: ${error instanceof Error ? error.message : String(error)}. Try again.`,
      );
      setSigningOut(false);
    }
  };

  const setActive = (key: ViewKey) => {
    navigate(`/${key}`);
  };

  const primary: NavSpec[] = [
    {
      id: "builder",
      label: "Build",
      icon: "code",
      badge: "live",
      title: "Create and iterate on apps and agents",
    },
    {
      id: "agents",
      label: "Projects",
      icon: "layout",
      badge: agentBadge,
      title: "Browse generated apps and agents in this workspace",
    },
    { id: "runs", label: "Runs", icon: "activity", title: "See past agent runs" },
    {
      id: "admin",
      label: "Admin",
      icon: "settings",
      title: "Workspace settings, integrations, secrets, billing",
    },
  ];

  const initial = (workspaceName.trim()[0] ?? "W").toUpperCase();
  const userInitials =
    user.displayName
      .split(/\s+/)
      .map((p) => p[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase() || "U";

  const hiddenDrawer = drawer && !drawerOpen;

  return (
    <aside
      id={SIDEBAR_ID}
      className={`sidebar${drawerOpen ? " open" : ""}`}
      aria-label="Workbench navigation"
      // Closed drawer: out of the tab order and the accessibility tree.
      inert={hiddenDrawer}
    >
      <div className="brand">
        <div className="brand-mark" aria-hidden="true"></div>
        <div style={{ minWidth: 0 }}>
          <div className="brand-name">{brand.name}</div>
          <div className="brand-tag">{brand.tagline}</div>
        </div>
        {drawer ? (
          <button
            ref={closeButtonRef}
            type="button"
            className="sidebar-close"
            onClick={onCloseDrawer}
            aria-label="Close navigation"
          >
            <I.close size={14} />
          </button>
        ) : null}
      </div>

      <div className="ws-switch" title="Current workspace">
        <div className="ws-avatar" aria-hidden="true">
          {initial}
        </div>
        <div className="ws-meta">
          <div className="ws-name">{workspaceName}</div>
          <div className="ws-role">{role}</div>
        </div>
      </div>

      <button
        type="button"
        className="nav-search"
        onClick={() => palette.open()}
        aria-label="Open command palette"
      >
        <I.search size={14} />
        <span>Search…</span>
        <kbd>⌘K</kbd>
      </button>

      <nav className="nav-section" aria-label="Primary">
        {primary.map((it) => (
          <NavItem
            key={it.id}
            item={it}
            active={active === it.id}
            onClick={() => setActive(it.id)}
          />
        ))}
      </nav>

      <div className="sidebar-foot">
        <div className="sidebar-user">
          <div className="avatar" aria-hidden="true">
            {userInitials}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="user-name">{user.displayName}</div>
            <div className="user-mail">{user.email}</div>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost sign-out-btn"
            onClick={() => {
              void handleSignOut();
            }}
            disabled={signingOut}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
        {signOutError ? (
          <div role="alert" className="sign-out-error">
            {signOutError}
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function NavItem({
  item,
  active,
  onClick,
}: {
  item: NavSpec;
  active: boolean;
  onClick: () => void;
}) {
  const Ico = I[item.icon] || I.home;
  return (
    <button
      type="button"
      className={`nav-item ${active ? "active" : ""}`}
      title={item.title}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
    >
      <Ico size={15} className="ico" />
      <span>{item.label}</span>
      {item.badge && <span className="badge">{item.badge}</span>}
    </button>
  );
}

export function Topbar({ crumbs, actions }: { crumbs: string[]; actions?: ReactNode }) {
  const workspaceName = useWorkspaceName();
  const navigate = useNavigate();
  const systemStatus = useSystemStatus();
  const status = systemStatusPresentation(systemStatus);
  const finalCrumbs = crumbs[0] === "__WS__" ? [workspaceName, ...crumbs.slice(1)] : crumbs;
  return (
    <div className="topbar">
      <nav className="crumb" aria-label="Breadcrumb">
        {finalCrumbs.map((c, i) => (
          <Fragment key={i}>
            <span
              className={i === finalCrumbs.length - 1 ? "here" : "trail"}
              aria-current={i === finalCrumbs.length - 1 ? "page" : undefined}
              title={c}
            >
              {c}
            </span>
            {i < finalCrumbs.length - 1 && (
              <span className="sep" aria-hidden="true">
                /
              </span>
            )}
          </Fragment>
        ))}
      </nav>
      <div className="topbar-actions">
        {systemStatus.available ? (
          <button
            type="button"
            className="top-btn"
            onClick={() => navigate("/admin/operations")}
            aria-label={`System status: ${status.label}`}
            title={`System status: ${status.label}`}
          >
            <span className="dot" data-tone={status.tone} aria-hidden="true"></span>
            <span className="top-btn-label">System status</span>
          </button>
        ) : null}
        {actions}
        <button
          type="button"
          className="top-btn"
          onClick={() => navigate("/admin/notifications")}
          aria-label="Open notifications"
          title="Notifications"
        >
          <I.bell size={13} />
        </button>
      </div>
    </div>
  );
}

export function Stat({
  label,
  value,
  sub,
  tone = "default",
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "default" | "good" | "danger";
}) {
  const color =
    tone === "good" ? "var(--green)" : tone === "danger" ? "var(--danger)" : "var(--silver-50)";
  return (
    <div className="card" style={{ padding: 14 }}>
      <div className="kicker">{label}</div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 6, marginTop: 4 }}>
        <div style={{ fontSize: 26, fontWeight: 500, letterSpacing: "-0.02em", color }}>
          {value}
        </div>
      </div>
      {sub !== undefined && (
        <div className="muted mono" style={{ fontSize: 11, marginTop: 2 }}>
          {sub}
        </div>
      )}
    </div>
  );
}

export function PanelHeader({
  title,
  sub,
  action,
}: {
  title: ReactNode;
  sub?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        padding: "12px 16px",
        borderBottom: "1px solid var(--line)",
      }}
    >
      <div>
        <div className="h3" style={{ fontSize: 13.5 }}>
          {title}
        </div>
        {sub && (
          <div className="muted" style={{ fontSize: 11.5 }}>
            {sub}
          </div>
        )}
      </div>
      <div style={{ marginLeft: "auto" }}>{action}</div>
    </div>
  );
}
