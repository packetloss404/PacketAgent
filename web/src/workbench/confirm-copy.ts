/**
 * Copy for the workbench's destructive confirmations. Each entry names the
 * target and states what happens, so `ConfirmDialog` never asks a bare
 * "Are you sure?". Kept pure so the wording is testable without a DOM.
 */

export interface ConfirmCopy {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
}

export function archiveAgentCopy(agentName: string): ConfirmCopy {
  return {
    title: `Archive agent ${agentName}?`,
    description:
      "Its schedule and webhook triggers stop and it leaves the Projects list. Past runs stay in history, but the agent cannot be restored from the workbench.",
    confirmLabel: "Archive agent",
  };
}

export function rotateWebhookCopy(agentName: string): ConfirmCopy {
  return {
    title: `Rotate the webhook token for ${agentName}?`,
    description:
      "The current webhook URL stops working immediately. The new URL is shown once after rotation; update every caller before closing it.",
    confirmLabel: "Rotate token",
  };
}

export function removeWebhookCopy(agentName: string): ConfirmCopy {
  return {
    title: `Remove the webhook for ${agentName}?`,
    description:
      "The webhook URL stops accepting requests immediately. Generating a new one later produces a different URL.",
    confirmLabel: "Remove webhook",
  };
}

export function deleteSecretCopy(secretKey: string): ConfirmCopy {
  return {
    title: `Delete secret ${secretKey}?`,
    description:
      "The encrypted value is removed from the vault. Agents and Workers that reference it fail until it is stored again. This cannot be undone.",
    confirmLabel: "Delete secret",
  };
}

export function revokeApiKeyCopy(label: string, provider: string): ConfirmCopy {
  return {
    title: `Revoke API key ${label}?`,
    description: `Runs that route to ${provider} through this key fail until another key is stored. The stored value is deleted and cannot be recovered.`,
    confirmLabel: "Revoke key",
  };
}

export function removeMemberCopy(displayName: string, email: string): ConfirmCopy {
  return {
    title: `Remove ${displayName} from this workspace?`,
    description: `${email} loses access to every agent, run, and secret in this workspace immediately. They need a new invitation to return.`,
    confirmLabel: "Remove member",
  };
}

export function revokeInvitationCopy(email: string): ConfirmCopy {
  return {
    title: `Revoke the invitation for ${email}?`,
    description:
      "The invitation link stops working immediately. Send a new invitation if they still need access.",
    confirmLabel: "Revoke invitation",
  };
}

export function revokeShareCopy(scope: string, tokenPreview?: string): ConfirmCopy {
  return {
    title: `Revoke share token${tokenPreview ? ` ${tokenPreview}` : ""}?`,
    description: `Anyone holding this ${scope} link loses access immediately. This cannot be undone; create a new share to grant access again.`,
    confirmLabel: "Revoke share",
  };
}
