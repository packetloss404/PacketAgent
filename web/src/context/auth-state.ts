import { createContext, useContext } from "react";

import type { Session } from "@/lib/types";

export interface AuthContextValue {
  session: Session | null;
  loading: boolean;
  refreshSession: () => Promise<Session | null>;
  signIn: (body: { email: string; password: string }) => Promise<void>;
  signUp: (body: { displayName: string; email: string; password: string }) => Promise<void>;
  signOut: () => Promise<void>;
  setSession: (session: Session | null) => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return value;
}

/**
 * Session-expiry signal shared by the API client and `AuthProvider`.
 *
 * The API client cannot reach React state, so it captures the auth epoch when
 * a request starts and reports a 401 through `notifyAuthExpired`. The epoch
 * advances whenever a new session is established, so a 401 from a request
 * that started before the user signed in again cannot clear the new session.
 */
type AuthExpiredHandler = () => boolean;

let authEpoch = 0;
let authExpiredHandler: AuthExpiredHandler | null = null;

export function currentAuthEpoch(): number {
  return authEpoch;
}

export function advanceAuthEpoch(): number {
  authEpoch += 1;
  return authEpoch;
}

/** Registers the handler that clears the session. It returns whether a session was active. */
export function setAuthExpiredHandler(handler: AuthExpiredHandler | null) {
  authExpiredHandler = handler;
}

export type AuthExpiryOutcome =
  /** An active session was cleared; announce it once. */
  | "cleared"
  /** An earlier 401 in the same epoch already cleared the session. */
  | "already-expired"
  /** The request predates the current session, or no session was ever active. */
  | "ignored";

let expiredEpoch = -1;

/**
 * Reports that a request which started at `requestEpoch` was rejected with a
 * 401, and clears the active session when the request belongs to it.
 */
export function notifyAuthExpired(requestEpoch: number): AuthExpiryOutcome {
  if (requestEpoch !== authEpoch) return "ignored";
  if (authExpiredHandler?.()) {
    expiredEpoch = authEpoch;
    return "cleared";
  }
  return expiredEpoch === authEpoch ? "already-expired" : "ignored";
}
