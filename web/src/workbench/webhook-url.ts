/** Public trigger URL for an agent webhook token (see src/webhook-readiness.ts). */
export function agentWebhookUrl(origin: string, token: string): string {
  return `${origin}/api/public/webhooks/agents/${encodeURIComponent(token)}`;
}
