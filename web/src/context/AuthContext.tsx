import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";

import { api } from "@/lib/api";
import type { Session } from "@/lib/types";
import { advanceAuthEpoch, AuthContext, setAuthExpiredHandler } from "./auth-state";

function sameSessionIdentity(current: Session | null, next: Session) {
  return current?.user.id === next.user.id && current.workspace.id === next.workspace.id;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [session, setSessionState] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const sessionRef = useRef<Session | null>(null);

  // Every session change goes through here. Establishing a session (after
  // sign-in, or for a different user or workspace) advances the auth epoch so
  // a late 401 from a request issued before it cannot sign the user out again.
  const applySession = useCallback((nextSession: Session | null) => {
    if (nextSession && !sameSessionIdentity(sessionRef.current, nextSession)) advanceAuthEpoch();
    sessionRef.current = nextSession;
    setSessionState(nextSession);
  }, []);

  // A 401 from any workspace API call means the session expired server-side.
  // Clearing it renders the existing signed-out path (LoggedOutView in the
  // workbench, or RequireAuth's /sign-in?next= redirect) at the current URL,
  // so the deep link survives re-authentication.
  useEffect(() => {
    setAuthExpiredHandler(() => {
      if (!sessionRef.current) return false;
      applySession(null);
      return true;
    });
    return () => setAuthExpiredHandler(null);
  }, [applySession]);

  const setSession = useCallback(
    (nextSession: Session | null) => {
      applySession(nextSession);
    },
    [applySession],
  );

  const refreshSession = useCallback(async () => {
    try {
      const nextSession = await api.getSession();
      applySession(nextSession);
      return nextSession;
    } catch (error) {
      if ((error as Error & { status?: number }).status === 401) {
        applySession(null);
        return null;
      }
      throw error;
    } finally {
      setLoading(false);
    }
  }, [applySession]);

  const signIn = useCallback(
    async (body: { email: string; password: string }) => {
      const nextSession = await api.signIn(body);
      applySession(nextSession);
    },
    [applySession],
  );

  const signUp = useCallback(
    async (body: {
      displayName: string;
      email: string;
      password: string;
      invitationToken?: string;
    }) => {
      const nextSession = await api.signUp(body);
      applySession(nextSession);
    },
    [applySession],
  );

  const signOut = useCallback(async () => {
    await api.signOut();
    applySession(null);
    navigate("/", { replace: true });
  }, [applySession, navigate]);

  useEffect(() => {
    let active = true;
    void api
      .getSession()
      .then((nextSession) => {
        if (active) applySession(nextSession);
      })
      .catch(() => {
        if (active) applySession(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applySession]);

  const value = useMemo(
    () => ({ session, loading, refreshSession, signIn, signUp, signOut, setSession }),
    [session, loading, refreshSession, signIn, signUp, signOut, setSession],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
