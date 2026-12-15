import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router-dom";
import { PublicOnly, RequireOnboarding } from "./components/RouteGuards";
import { BuilderLayout } from "./workbench/BuilderLayout";

// Route-level code splitting: sign-in, onboarding, the Builder, and the
// Workbench shell each load as their own chunk.
const AuthPage = lazy(() => import("./pages/AuthPage"));
const OnboardingPage = lazy(() => import("./pages/Onboarding"));
const NotFoundPage = lazy(() => import("./pages/NotFound"));
const PublicSharePage = lazy(() => import("./pages/PublicShare"));
const Workbench = lazy(() => import("./workbench/Workbench"));
const BuilderView = lazy(() =>
  import("./workbench/views/builder").then((m) => ({ default: m.BuilderView })),
);
const AppPreviewView = lazy(() =>
  import("./workbench/views/app-preview").then((m) => ({ default: m.AppPreviewView })),
);

function RouteLoading() {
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
        Loading…
      </div>
    </div>
  );
}

export default function App() {
  return (
    <Suspense fallback={<RouteLoading />}>
      <AppRoutes />
    </Suspense>
  );
}

function AppRoutes() {
  return (
    <Routes>
      <Route
        path="/sign-in"
        element={
          <PublicOnly>
            <AuthPage mode="sign-in" />
          </PublicOnly>
        }
      />
      <Route
        path="/login"
        element={
          <PublicOnly>
            <AuthPage mode="sign-in" />
          </PublicOnly>
        }
      />
      <Route
        path="/sign-up"
        element={
          <PublicOnly>
            <AuthPage mode="sign-up" />
          </PublicOnly>
        }
      />
      <Route
        path="/onboarding"
        element={
          <RequireOnboarding>
            <OnboardingPage />
          </RequireOnboarding>
        }
      />
      <Route path="/share/:token" element={<PublicSharePage />} />
      <Route path="/404" element={<NotFoundPage />} />
      <Route
        path="/builder/*"
        element={
          <BuilderLayout>
            <Suspense
              fallback={
                <div
                  role="status"
                  aria-live="polite"
                  style={{ display: "grid", placeItems: "center", height: "100%" }}
                  className="muted"
                >
                  Loading Builder…
                </div>
              }
            >
              <Routes>
                <Route index element={<BuilderView />} />
                <Route path="preview/:workspaceId/:appId/*" element={<AppPreviewView />} />
              </Routes>
            </Suspense>
          </BuilderLayout>
        }
      />
      <Route path="/*" element={<Workbench />} />
    </Routes>
  );
}
