import { useState } from "react";
import { I } from "../icons";
import { useApiData } from "../useApiData";
import { useMutation } from "../useMutation";
import { removeWebhookCopy, rotateWebhookCopy } from "../confirm-copy";
import { CopyTextButton } from "../CopyTextButton";
import { agentWebhookUrl } from "../webhook-url";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MutationError } from "@/components/MutationError";
import { api } from "@/lib/api";

type WebhookActionInput = { kind: "rotate" | "remove"; agentId: string; agentName: string };

function currentOrigin(): string {
  return typeof window === "undefined" ? "" : window.location.origin;
}

export function WebhooksView() {
  const agents = useApiData(() => api.listAgents(), []);
  const [confirmTarget, setConfirmTarget] = useState<WebhookActionInput | null>(null);
  // The full token is returned exactly once by the rotate call; the list only
  // carries a masked preview afterwards, so hold it here until dismissed.
  const [revealed, setRevealed] = useState<{ agentId: string; url: string } | null>(null);
  const webhookAction = useMutation(
    async ({ kind, agentId }: WebhookActionInput) => {
      if (kind === "rotate") return api.rotateAgentWebhook(agentId);
      await api.removeAgentWebhook(agentId);
      return null;
    },
    {
      onSuccess: async (token, { kind, agentId }) => {
        if (kind === "rotate" && token) {
          setRevealed({ agentId, url: agentWebhookUrl(currentOrigin(), token) });
        } else if (revealed?.agentId === agentId) {
          setRevealed(null);
        }
        await agents.refresh();
      },
      successToast: (_result, { kind }) =>
        kind === "rotate"
          ? "Webhook token rotated. Copy the new URL now; it is shown only once."
          : "Webhook removed.",
      inlineError: true,
    },
  );
  const webhookAgents = (agents.data ?? []).filter((a) => a.triggerKind === "webhook");
  const confirmCopy = confirmTarget
    ? confirmTarget.kind === "rotate"
      ? rotateWebhookCopy(confirmTarget.agentName)
      : removeWebhookCopy(confirmTarget.agentName)
    : null;

  const events = [
    "run.started",
    "run.completed",
    "run.failed",
    "run.canceled",
    "release.confirmed",
    "release.rolled_back",
    "alert.fired",
    "alert.resolved",
    "agent.created",
    "agent.updated",
    "agent.deleted",
    "member.invited",
    "member.joined",
    "member.removed",
  ];

  return (
    <div style={{ padding: "26px 28px 60px", maxWidth: 1180 }}>
      <p className="muted" style={{ fontSize: 13, marginBottom: 20 }}>
        {webhookAgents.length} agent{webhookAgents.length === 1 ? "" : "s"} listening on webhook
        triggers · authenticated by a per-agent URL token; outbound deliveries retry with
        exponential backoff.
      </p>

      {agents.loading && <div className="muted">Loading…</div>}
      <MutationError error={webhookAction.error} />
      <div style={{ display: "grid", gap: 10, marginBottom: 22 }}>
        {webhookAgents.map((a) => (
          <div key={a.id} className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ padding: "12px 16px", display: "flex", alignItems: "center", gap: 10 }}>
              <I.webhook
                size={14}
                style={{ color: a.hasWebhookToken ? "var(--green)" : "var(--warn)" }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--silver-50)" }}>
                  {a.name}
                </div>
                <div className="mono muted" style={{ fontSize: 11.5 }}>
                  token: {a.webhookTokenPreview ?? "—"}
                </div>
              </div>
              <span className={`pill ${a.hasWebhookToken ? "good" : "warn"}`}>
                <span className="dot"></span>
                {a.hasWebhookToken ? "ready" : "needs token"}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={webhookAction.pending}
                aria-label={`Rotate webhook token for ${a.name}`}
                onClick={() =>
                  setConfirmTarget({ kind: "rotate", agentId: a.id, agentName: a.name })
                }
              >
                <I.refresh size={12} />{" "}
                {webhookAction.activeInput?.agentId === a.id &&
                webhookAction.activeInput.kind === "rotate"
                  ? "Rotating…"
                  : "Rotate"}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                style={{ padding: "3px 8px", color: "var(--danger)" }}
                aria-label={`Remove webhook for ${a.name}`}
                disabled={webhookAction.pending}
                onClick={() =>
                  setConfirmTarget({ kind: "remove", agentId: a.id, agentName: a.name })
                }
              >
                <I.trash size={12} />
              </button>
            </div>
            {revealed?.agentId === a.id ? (
              <WebhookUrlReveal url={revealed.url} onDismiss={() => setRevealed(null)} />
            ) : null}
          </div>
        ))}
        {webhookAgents.length === 0 && !agents.loading && (
          <div className="card muted" style={{ padding: 14 }}>
            No webhook-triggered agents configured.
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmTarget !== null}
        title={confirmCopy?.title ?? ""}
        description={confirmCopy?.description}
        confirmLabel={confirmCopy?.confirmLabel}
        busy={webhookAction.pending}
        onCancel={() => setConfirmTarget(null)}
        onConfirm={() => {
          if (!confirmTarget) return;
          void webhookAction.run(confirmTarget).finally(() => setConfirmTarget(null));
        }}
      />

      <div className="card" style={{ padding: 18 }}>
        <div className="h3" style={{ fontSize: 14, marginBottom: 10 }}>
          Available events
        </div>
        <p className="muted" style={{ fontSize: 12, marginBottom: 12 }}>
          {events.length} events emitted by the workspace runtime.
        </p>
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {events.map((e) => (
            <span
              key={e}
              className="mono"
              style={{
                fontSize: 11,
                padding: "3px 7px",
                background: "var(--bg-elev)",
                border: "1px solid var(--line)",
                borderRadius: 4,
                color: "var(--silver-200)",
              }}
            >
              {e}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

export function WebhookUrlReveal({ url, onDismiss }: { url: string; onDismiss: () => void }) {
  return (
    <div
      role="region"
      aria-label="New webhook URL"
      style={{
        borderTop: "1px solid var(--line)",
        padding: "12px 16px",
        display: "grid",
        gap: 8,
        background: "var(--bg-elev)",
      }}
    >
      <div className="mono" style={{ fontSize: 11, color: "var(--warn)" }}>
        New webhook URL. Copy it now: after you dismiss this or reload, only a masked preview is
        shown.
      </div>
      <code
        className="mono"
        style={{
          fontSize: 11.5,
          padding: "8px 10px",
          background: "var(--ink)",
          border: "1px solid var(--line)",
          borderRadius: 6,
          color: "var(--silver-100)",
          wordBreak: "break-all",
          userSelect: "all",
        }}
      >
        POST {url}
      </code>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <CopyTextButton text={url} label="Copy URL" />
        <button type="button" className="btn btn-sm btn-ghost" onClick={onDismiss}>
          I have copied it
        </button>
      </div>
    </div>
  );
}
