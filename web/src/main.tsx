import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { AuthProvider } from "./context/AuthContext";
import { ToastProvider } from "./context/ToastContext";
import "./index.css";
import "./workbench/workbench.css";

// Route code is split into hashed chunks. After a redeploy, a tab opened on the
// previous build can ask for a chunk that no longer exists; reload once to pick
// up the new build instead of showing the error boundary. The session flag stops
// a reload loop if the chunk is missing for another reason.
const CHUNK_RELOAD_FLAG = "packetagent:chunk-reload";
window.addEventListener("vite:preloadError", (event) => {
  if (sessionStorage.getItem(CHUNK_RELOAD_FLAG)) return;
  sessionStorage.setItem(CHUNK_RELOAD_FLAG, String(Date.now()));
  event.preventDefault();
  window.location.reload();
});
window.addEventListener("load", () => {
  window.setTimeout(() => sessionStorage.removeItem(CHUNK_RELOAD_FLAG), 10_000);
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <BrowserRouter>
        <ToastProvider>
          <AuthProvider>
            <App />
          </AuthProvider>
        </ToastProvider>
      </BrowserRouter>
    </AppErrorBoundary>
  </React.StrictMode>,
);
