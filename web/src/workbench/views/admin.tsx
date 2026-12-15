import { lazy, Suspense, useEffect, useMemo, type ComponentType } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { AccessibleTabPanel, AccessibleTabs } from "@/components/AccessibleTabs";
import { AsyncStateBoundary } from "@/components/AsyncStateBoundary";

// Each Admin surface is its own chunk; the sandbox console alone is ~900 lines.
const ActivationView = lazy(() =>
  import("./activation").then((m) => ({ default: m.ActivationView })),
);
const BillingView = lazy(() => import("./billing").then((m) => ({ default: m.BillingView })));
const IntegrationsView = lazy(() =>
  import("./integrations").then((m) => ({ default: m.IntegrationsView })),
);
const NotificationsView = lazy(() =>
  import("./notifications").then((m) => ({ default: m.NotificationsView })),
);
const OperationsView = lazy(() =>
  import("./operations").then((m) => ({ default: m.OperationsView })),
);
const RateLimitsView = lazy(() =>
  import("./rate-limits").then((m) => ({ default: m.RateLimitsView })),
);
const RolesView = lazy(() => import("./roles").then((m) => ({ default: m.RolesView })));
const SandboxView = lazy(() => import("./sandbox").then((m) => ({ default: m.SandboxView })));
const SecretsView = lazy(() => import("./secrets").then((m) => ({ default: m.SecretsView })));
const SSOView = lazy(() => import("./sso").then((m) => ({ default: m.SSOView })));
const WebhooksView = lazy(() => import("./webhooks").then((m) => ({ default: m.WebhooksView })));
const WorkflowsView = lazy(() => import("./workflows").then((m) => ({ default: m.WorkflowsView })));

interface AdminTab {
  id: string;
  label: string;
  Component: ComponentType;
}

const ADMIN_TABS: AdminTab[] = [
  { id: "roles", label: "Roles", Component: RolesView },
  { id: "sso", label: "SSO & auth", Component: SSOView },
  { id: "secrets", label: "Secrets vault", Component: SecretsView },
  { id: "rate-limits", label: "Rate limits", Component: RateLimitsView },
  { id: "webhooks", label: "Webhooks", Component: WebhooksView },
  { id: "notifications", label: "Notifications", Component: NotificationsView },
  { id: "operations", label: "Operations", Component: OperationsView },
  { id: "integrations", label: "Integrations", Component: IntegrationsView },
  { id: "activation", label: "Activation", Component: ActivationView },
  { id: "sandbox", label: "Sandbox", Component: SandboxView },
  { id: "workflows", label: "Workflows", Component: WorkflowsView },
  { id: "billing", label: "Billing", Component: BillingView },
];

const DEFAULT_TAB_ID = "roles";

export function AdminPage() {
  const navigate = useNavigate();
  const { tab } = useParams<{ tab?: string }>();

  const activeTab = useMemo(() => {
    return ADMIN_TABS.find((t) => t.id === tab) ?? ADMIN_TABS[0];
  }, [tab]);

  useEffect(() => {
    if (!tab || !ADMIN_TABS.some((t) => t.id === tab)) {
      navigate(`/admin/${DEFAULT_TAB_ID}`, { replace: true });
    }
  }, [tab, navigate]);

  const ActiveComponent = activeTab.Component;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <AccessibleTabs
        id="admin"
        label="Admin sections"
        tabs={ADMIN_TABS.map((tabDefinition) => ({
          id: tabDefinition.id,
          label: tabDefinition.label,
        }))}
        activeId={activeTab.id}
        onSelect={(id) => navigate(`/admin/${id}`)}
        className="tabbar admin-tabbar"
      />
      <AccessibleTabPanel id="admin" tabId={activeTab.id} className="admin-tab-panel">
        <Suspense
          fallback={
            <div style={{ padding: "26px 28px" }}>
              <AsyncStateBoundary
                state={{
                  kind: "loading",
                  message: `Loading ${activeTab.label}…`,
                  role: "status",
                  ariaLive: "polite",
                }}
              />
            </div>
          }
        >
          <ActiveComponent />
        </Suspense>
      </AccessibleTabPanel>
    </div>
  );
}

export default AdminPage;
