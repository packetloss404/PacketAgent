import { useState } from "react";
import { I } from "../icons";
import { AdminToggle } from "./admin-controls";
import { useApiData } from "../useApiData";
import { useMutation } from "../useMutation";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MutationError } from "@/components/MutationError";
import { deleteSecretCopy } from "../confirm-copy";
import { api } from "@/lib/api";

export function SecretsView() {
  const envVars = useApiData(() => api.listEnvVars(), []);
  const deleteSecret = useMutation((id: string) => api.deleteEnvVar(id), {
    onSuccess: () => envVars.refresh(),
    successToast: "Secret deleted.",
    inlineError: true,
  });
  const [confirmTarget, setConfirmTarget] = useState<{ id: string; key: string } | null>(null);
  const list = envVars.data ?? [];
  const secrets = list.filter((e) => e.secret);
  const confirmCopy = confirmTarget ? deleteSecretCopy(confirmTarget.key) : null;

  return (
    <div style={{ padding: "26px 28px 60px", maxWidth: 1180 }}>
      <p className="muted" style={{ fontSize: 13, marginBottom: 20 }}>
        {secrets.length} secret{secrets.length === 1 ? "" : "s"} · {list.length - secrets.length}{" "}
        non-secret env vars · accessed via reference, never returned in plaintext over HTTP.
      </p>

      {envVars.loading && <div className="muted">Loading…</div>}
      <div className="card" style={{ overflowX: "auto", marginBottom: 18 }}>
        <MutationError error={deleteSecret.error} />
        <table className="tbl">
          <thead>
            <tr>
              <th>Name</th>
              <th>Scope</th>
              <th>Length</th>
              <th>Updated</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {secrets.map((s) => (
              <tr key={s.id}>
                <td>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <I.shield size={12} style={{ color: "var(--green)" }} />
                    <span className="mono" style={{ color: "var(--silver-50)", fontSize: 12 }}>
                      {s.key}
                    </span>
                  </div>
                </td>
                <td>
                  <span className="pill muted">{s.scope}</span>
                </td>
                <td className="mono muted" style={{ fontSize: 11.5 }}>
                  {s.valueLength ?? "—"} chars
                </td>
                <td className="muted" style={{ fontSize: 12 }}>
                  {new Date(s.updatedAt).toLocaleDateString()}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ padding: "3px 8px", color: "var(--danger)" }}
                    disabled={deleteSecret.pending}
                    aria-label={`Delete secret ${s.key}`}
                    onClick={() => setConfirmTarget({ id: s.id, key: s.key })}
                  >
                    {deleteSecret.activeInput === s.id ? "Deleting…" : "Delete"}
                  </button>
                </td>
              </tr>
            ))}
            {secrets.length === 0 && !envVars.loading && (
              <tr>
                <td colSpan={5} className="muted" style={{ padding: 18, textAlign: "center" }}>
                  No secrets in the vault yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={confirmTarget !== null}
        title={confirmCopy?.title ?? ""}
        description={confirmCopy?.description}
        confirmLabel={confirmCopy?.confirmLabel}
        busy={deleteSecret.pending}
        onCancel={() => setConfirmTarget(null)}
        onConfirm={() => {
          if (!confirmTarget) return;
          void deleteSecret.run(confirmTarget.id).finally(() => setConfirmTarget(null));
        }}
      />

      <div className="card" style={{ padding: 18 }}>
        <div className="h3" style={{ fontSize: 14, marginBottom: 6 }}>
          Rotation policy
        </div>
        <p className="muted" style={{ fontSize: 12.5, lineHeight: 1.5, marginBottom: 14 }}>
          Secrets are stored encrypted at rest with envelope encryption. Rotations create a new
          version and invalidate prior plaintext.
        </p>
        <AdminToggle
          label="Auto-rotate when overdue"
          sub="Triggers a rotation job 24h after policy expiry"
          on={true}
        />
        <AdminToggle
          label="Block reveal in production"
          sub="Reveal returns reference id only; plaintext never leaves the host"
          on={true}
        />
        <AdminToggle
          label="Require approval for cross-scope reads"
          sub="2 reviewers required for workspace → agent secret reads"
          on={false}
        />
      </div>
    </div>
  );
}
