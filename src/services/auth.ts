import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { buildActivationSummaryCard } from "../activation/view-model";
import {
  clearStoreCache,
  findSessionByIdIndexed,
  findSessionByIdIndexedAsync,
  loadStore,
  loadStoreAsync,
  mutateStore,
  mutateStoreAsync,
  recordActivity,
  resolvePacketAgentStoreMode,
  upsertWorkspaceMembership,
} from "../packetagent-store";
import {
  generateId,
  hashPassword,
  hashSessionSecret,
  normalizeEmail,
  now,
  parseSessionCookieValue,
  SESSION_COOKIE_NAME,
  slugify,
  verifyPassword,
} from "../auth-utils";
import {
  type AuthenticatedContext,
  buildAuthenticatedContext,
  clearSessionCookie,
  createSessionRecord,
  httpError,
  makeActivity,
  syncWorkspaceActivation,
} from "./context.js";
import { admitRegistration } from "./registration-policy.js";

export function register(input: {
  email: string;
  password: string;
  displayName: string;
  invitationToken?: string;
}) {
  const email = normalizeEmail(input.email);
  if (!email.includes("@")) throw httpError(400, "valid email is required");
  if (input.password.length < 8) throw httpError(400, "password must be at least 8 characters");
  if (input.displayName.trim().length < 2)
    throw httpError(400, "display name must be at least 2 characters");

  return mutateStore((data) => {
    // Same gate as registerAsync: this variant is exported, so it must not
    // become a way around the invite-only policy. Admission runs before the
    // existence check so a caller who is not admitted cannot learn whether an
    // address already has an account.
    admitRegistration(data, email, input.invitationToken);
    if (data.users.some((user) => normalizeEmail(user.email) === email)) {
      throw httpError(409, "an account with that email already exists");
    }

    const timestamp = now();
    const userId = generateId();
    const workspaceId = generateId();
    const displayName = input.displayName.trim();
    const workspaceName = `${displayName.split(" ")[0] || "PacketAgent"} workspace`;

    data.users.push({
      id: userId,
      email,
      displayName,
      timezone: "UTC",
      passwordHash: hashPassword(input.password),
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    data.workspaces.push({
      id: workspaceId,
      slug: slugify(workspaceName) || workspaceId,
      name: workspaceName,
      website: "",
      automationGoal: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    data.memberships.push({
      workspaceId,
      userId,
      role: "owner",
      joinedAt: timestamp,
    });

    data.onboardingStates.push({
      workspaceId,
      status: "not_started",
      currentStep: "create_workspace_profile",
      completedSteps: [],
      updatedAt: timestamp,
    });

    data.activationFacts[workspaceId] = { now: timestamp };
    recordActivity(
      data,
      makeActivity(
        workspaceId,
        "account",
        "account.created",
        { type: "user", id: userId, displayName },
        { title: `Account created for ${displayName}` },
        timestamp,
      ),
    );
    recordActivity(
      data,
      makeActivity(
        workspaceId,
        "workspace",
        "workspace.created",
        { type: "user", id: userId, displayName },
        { title: `Workspace ${workspaceName} created` },
        timestamp,
      ),
    );

    const session = createSessionRecord(userId, timestamp);
    data.sessions.push(session.record);
    return {
      cookieValue: session.cookieValue,
      context: buildAuthenticatedContext(data, userId),
    };
  });
}

export async function registerAsync(input: {
  email: string;
  password: string;
  displayName: string;
  invitationToken?: string;
}) {
  const email = normalizeEmail(input.email);
  if (!email.includes("@")) throw httpError(400, "valid email is required");
  if (input.password.length < 8) throw httpError(400, "password must be at least 8 characters");
  if (input.displayName.trim().length < 2)
    throw httpError(400, "display name must be at least 2 characters");

  return mutateStoreAsync((data) => {
    // Gate before any record is created and before the existence check: an
    // invite-only instance must not be usable to enumerate addresses (a caller
    // who is not admitted gets the same 403 whether or not the account exists)
    // or to create orphaned users.
    const admission = admitRegistration(data, email, input.invitationToken);
    if (data.users.some((user) => normalizeEmail(user.email) === email)) {
      throw httpError(409, "an account with that email already exists");
    }

    const timestamp = now();
    const userId = generateId();
    const workspaceId = generateId();
    const displayName = input.displayName.trim();
    const workspaceName = `${displayName.split(" ")[0] || "PacketAgent"} workspace`;

    data.users.push({
      id: userId,
      email,
      displayName,
      timezone: "UTC",
      passwordHash: hashPassword(input.password),
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    data.workspaces.push({
      id: workspaceId,
      slug: slugify(workspaceName) || workspaceId,
      name: workspaceName,
      website: "",
      automationGoal: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    data.memberships.push({
      workspaceId,
      userId,
      role: "owner",
      joinedAt: timestamp,
    });

    data.onboardingStates.push({
      workspaceId,
      status: "not_started",
      currentStep: "create_workspace_profile",
      completedSteps: [],
      updatedAt: timestamp,
    });

    data.activationFacts[workspaceId] = { now: timestamp };
    recordActivity(
      data,
      makeActivity(
        workspaceId,
        "account",
        "account.created",
        { type: "user", id: userId, displayName },
        { title: `Account created for ${displayName}` },
        timestamp,
      ),
    );
    recordActivity(
      data,
      makeActivity(
        workspaceId,
        "workspace",
        "workspace.created",
        { type: "user", id: userId, displayName },
        { title: `Workspace ${workspaceName} created` },
        timestamp,
      ),
    );

    if (admission.invitation) {
      // Consume the invitation in the same transaction that creates the
      // account, so a single token cannot register two users, and so an invited
      // person lands in the inviting workspace without a second step.
      const invitation = data.workspaceInvitations.find(
        (record) => record.id === admission.invitation?.id,
      );
      if (invitation) {
        upsertWorkspaceMembership(data, {
          workspaceId: invitation.workspaceId,
          userId,
          role: invitation.role,
          joinedAt: timestamp,
        });
        invitation.acceptedAt = timestamp;
        invitation.acceptedByUserId = userId;
        recordActivity(
          data,
          makeActivity(
            invitation.workspaceId,
            "workspace",
            "workspace.invitation_accepted",
            { type: "user", id: userId, displayName },
            { title: `${displayName} accepted an invitation`, invitationId: invitation.id },
            timestamp,
          ),
        );
      }
    }

    const session = createSessionRecord(userId, timestamp);
    data.sessions.push(session.record);
    return {
      cookieValue: session.cookieValue,
      context: buildAuthenticatedContext(data, userId),
    };
  });
}

export function login(input: { email: string; password: string }) {
  const email = normalizeEmail(input.email);
  return mutateStore((data) => {
    const user = data.users.find((entry) => normalizeEmail(entry.email) === email);
    if (!user || !verifyPassword(input.password, user.passwordHash)) {
      throw httpError(401, "invalid email or password");
    }

    const session = createSessionRecord(user.id, now());
    data.sessions = data.sessions.filter((entry) => entry.userId !== user.id);
    data.sessions.push(session.record);
    return {
      cookieValue: session.cookieValue,
      context: buildAuthenticatedContext(data, user.id),
    };
  });
}

export async function loginAsync(input: { email: string; password: string }) {
  const email = normalizeEmail(input.email);
  return mutateStoreAsync((data) => {
    const user = data.users.find((entry) => normalizeEmail(entry.email) === email);
    if (!user || !verifyPassword(input.password, user.passwordHash)) {
      throw httpError(401, "invalid email or password");
    }

    const session = createSessionRecord(user.id, now());
    data.sessions = data.sessions.filter((entry) => entry.userId !== user.id);
    data.sessions.push(session.record);
    return {
      cookieValue: session.cookieValue,
      context: buildAuthenticatedContext(data, user.id),
    };
  });
}

export function logout(c: Context) {
  const parsed = parseSessionCookieValue(getCookie(c, SESSION_COOKIE_NAME) ?? "");
  if (parsed) {
    mutateStore((data) => {
      data.sessions = data.sessions.filter((entry) => entry.id !== parsed.sessionId);
    });
  }
  clearSessionCookie(c);
}

export async function logoutAsync(c: Context) {
  const parsed = parseSessionCookieValue(getCookie(c, SESSION_COOKIE_NAME) ?? "");
  if (parsed) {
    await mutateStoreAsync((data) => {
      data.sessions = data.sessions.filter((entry) => entry.id !== parsed.sessionId);
    });
  }
  clearSessionCookie(c);
}

export function restoreSession(c: Context): AuthenticatedContext | null {
  const parsed = parseSessionCookieValue(getCookie(c, SESSION_COOKIE_NAME) ?? "");
  if (!parsed) return null;

  const session = findSessionByIdIndexed(parsed.sessionId);
  if (!session) return null;
  if (session.secretHash !== hashSessionSecret(parsed.secret)) return null;
  if (new Date(session.expiresAt).getTime() <= Date.now()) return null;
  const data = loadStore();
  const liveSession = data.sessions.find((entry) => entry.id === session.id);
  if (liveSession) liveSession.lastAccessedAt = now();
  const context = buildAuthenticatedContext(data, session.userId);
  return context;
}

/**
 * How stale a session's lastAccessedAt may get before an authenticated request
 * writes it again. lastAccessedAt is informational (expiry is driven only by
 * expiresAt), so refreshing it on every request would turn every read into a
 * full-store write transaction.
 */
export const SESSION_LAST_ACCESS_WRITE_INTERVAL_MS = 5 * 60_000;

export function sessionLastAccessRefreshDue(
  lastAccessedAt: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  const last = lastAccessedAt ? Date.parse(lastAccessedAt) : Number.NaN;
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= SESSION_LAST_ACCESS_WRITE_INTERVAL_MS;
}

function usesManagedDatabaseStore(): boolean {
  const resolution = resolvePacketAgentStoreMode();
  return (
    resolution.mode === "managed" ||
    resolution.mode === "postgres" ||
    resolution.managedDatabaseUrlKeys.length > 0
  );
}

export async function restoreSessionAsync(c: Context): Promise<AuthenticatedContext | null> {
  const parsed = parseSessionCookieValue(getCookie(c, SESSION_COOKIE_NAME) ?? "");
  if (!parsed) return null;

  // The managed document store may be shared by several processes; read it
  // through so a session revoked elsewhere is not honored from a stale cache.
  // SQLite resolves the session with an indexed read straight from the
  // database, and loadStoreAsync revalidates its SQLite cache against the
  // database files, so the user, membership and role below reflect writes
  // committed by other processes sharing the file (multi-node scheduler)
  // without a write per request. JSON mode is single-process.
  if (usesManagedDatabaseStore()) clearStoreCache();

  const session = await findSessionByIdIndexedAsync(parsed.sessionId);
  if (!session) return null;
  if (session.secretHash !== hashSessionSecret(parsed.secret)) return null;
  if (new Date(session.expiresAt).getTime() <= Date.now()) return null;

  let data = await loadStoreAsync();
  if (!data.users.some((user) => user.id === session.userId)) {
    // The session row is authoritative; a cached snapshot that predates the
    // user (e.g. written by another process) is refreshed once.
    clearStoreCache();
    data = await loadStoreAsync();
  }
  const context = buildAuthenticatedContext(data, session.userId);

  if (sessionLastAccessRefreshDue(session.lastAccessedAt)) {
    await refreshSessionLastAccess(session.id);
  }
  return context;
}

async function refreshSessionLastAccess(sessionId: string): Promise<void> {
  try {
    await mutateStoreAsync((data) => {
      const live = data.sessions.find((entry) => entry.id === sessionId);
      // Re-check inside the transaction so concurrent requests write once.
      if (live && sessionLastAccessRefreshDue(live.lastAccessedAt)) live.lastAccessedAt = now();
    });
  } catch {
    // lastAccessedAt is informational; failing to record it (for example a
    // busy database) must not fail an otherwise valid authenticated request.
  }
}

export async function getPrivateBootstrap(context: AuthenticatedContext) {
  const status = await syncWorkspaceActivation(context.workspace.id, false, {
    type: "system",
    id: "bootstrap",
  });
  const data = await loadStoreAsync();
  const workspace =
    data.workspaces.find((entry) => entry.id === context.workspace.id) ?? context.workspace;
  const onboarding = data.onboardingStates.find(
    (entry) => entry.workspaceId === context.workspace.id,
  );
  const activities = data.activities
    .filter((entry) => entry.workspaceId === context.workspace.id)
    .slice(0, 20);

  return {
    user: {
      id: context.user.id,
      email: context.user.email,
      displayName: context.user.displayName,
      timezone: context.user.timezone,
    },
    workspace: {
      id: workspace.id,
      slug: workspace.slug,
      name: workspace.name,
      website: workspace.website,
      automationGoal: workspace.automationGoal,
      role: context.role,
    },
    onboarding,
    activation: {
      status,
      summary: buildActivationSummaryCard(status),
    },
    activities,
  };
}

export async function getActivationDetail(context: AuthenticatedContext) {
  const bootstrap = await getPrivateBootstrap(context);
  return {
    workspace: bootstrap.workspace,
    onboarding: bootstrap.onboarding,
    activation: bootstrap.activation,
    activities: bootstrap.activities,
  };
}

export function getSessionPayload(context: AuthenticatedContext) {
  const data = loadStore();
  const onboarding = data.onboardingStates.find(
    (entry) => entry.workspaceId === context.workspace.id,
  );

  return {
    authenticated: true,
    user: {
      id: context.user.id,
      email: context.user.email,
      displayName: context.user.displayName,
      timezone: context.user.timezone,
    },
    workspace: {
      id: context.workspace.id,
      slug: context.workspace.slug,
      name: context.workspace.name,
      website: context.workspace.website,
      automationGoal: context.workspace.automationGoal,
      role: context.role,
    },
    onboarding: onboarding
      ? {
          status: onboarding.status,
          currentStep: onboarding.currentStep,
          completed: onboarding.status === "completed",
          completedSteps: onboarding.completedSteps,
          completedAt: onboarding.completedAt ?? null,
        }
      : {
          status: "not_started",
          currentStep: "create_workspace_profile",
          completed: false,
          completedSteps: [],
          completedAt: null,
        },
  };
}

export async function getSessionPayloadAsync(context: AuthenticatedContext) {
  const data = await loadStoreAsync();
  const onboarding = data.onboardingStates.find(
    (entry) => entry.workspaceId === context.workspace.id,
  );

  return {
    authenticated: true,
    user: {
      id: context.user.id,
      email: context.user.email,
      displayName: context.user.displayName,
      timezone: context.user.timezone,
    },
    workspace: {
      id: context.workspace.id,
      slug: context.workspace.slug,
      name: context.workspace.name,
      website: context.workspace.website,
      automationGoal: context.workspace.automationGoal,
      role: context.role,
    },
    onboarding: onboarding
      ? {
          status: onboarding.status,
          currentStep: onboarding.currentStep,
          completed: onboarding.status === "completed",
          completedSteps: onboarding.completedSteps,
          completedAt: onboarding.completedAt ?? null,
        }
      : {
          status: "not_started",
          currentStep: "create_workspace_profile",
          completed: false,
          completedSteps: [],
          completedAt: null,
        },
  };
}

export async function updateProfile(
  context: AuthenticatedContext,
  input: { displayName: string; timezone: string },
) {
  if (input.displayName.trim().length < 2)
    throw httpError(400, "display name must be at least 2 characters");
  if (!input.timezone.trim()) throw httpError(400, "timezone is required");

  return mutateStoreAsync((data) => {
    const user = data.users.find((entry) => entry.id === context.user.id);
    if (!user) throw httpError(404, "user not found");
    user.displayName = input.displayName.trim();
    user.timezone = input.timezone.trim();
    user.updatedAt = now();
    recordActivity(
      data,
      makeActivity(
        context.workspace.id,
        "account",
        "account.profile_updated",
        { type: "user", id: user.id, displayName: user.displayName },
        { title: "Profile updated" },
        user.updatedAt,
      ),
    );
    return user;
  });
}

export function requireAuthenticatedContext(c: Context): AuthenticatedContext {
  const context = restoreSession(c);
  if (!context) throw httpError(401, "authentication required");
  return context;
}

export async function requireAuthenticatedContextAsync(c: Context): Promise<AuthenticatedContext> {
  const context = await restoreSessionAsync(c);
  if (!context) throw httpError(401, "authentication required");
  return context;
}
