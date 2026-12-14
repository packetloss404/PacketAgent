import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import {
  advanceAuthEpoch,
  currentAuthEpoch,
  notifyAuthExpired,
  setAuthExpiredHandler,
} from "../context/auth-state.js";
import { setExternalToastPush } from "../context/toast-state.js";
import { api } from "./api.js";

const realFetch = globalThis.fetch;

function respondWith(status: number, body: unknown = { error: "Authentication required" }) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return urls;
}

/** Simulates AuthProvider: one active session that the handler clears. */
function installSession() {
  let session: { id: string } | null = { id: "s1" };
  let clears = 0;
  advanceAuthEpoch();
  setAuthExpiredHandler(() => {
    if (!session) return false;
    session = null;
    clears += 1;
    return true;
  });
  return {
    get session() {
      return session;
    },
    get clears() {
      return clears;
    },
  };
}

function collectToasts() {
  const toasts: string[] = [];
  setExternalToastPush((input) => {
    toasts.push(input.title);
    return String(toasts.length);
  });
  return toasts;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  setAuthExpiredHandler(null);
  setExternalToastPush(null);
});

test("a 401 from a workspace API call clears the session and announces it once", async () => {
  const auth = installSession();
  const toasts = collectToasts();
  respondWith(401);

  const first = await api.listAgents().catch((error: unknown) => error);
  const second = await api.listAgents().catch((error: unknown) => error);

  assert.equal(auth.session, null);
  assert.equal(auth.clears, 1);
  assert.deepEqual(toasts, ["Your session expired"]);
  for (const error of [first, second]) {
    assert.equal((error as { status?: number }).status, 401);
    assert.equal((error as { surfaced?: boolean }).surfaced, true);
  }
});

test("a 401 from /api/auth/* never signals expiry (bootstrap and sign-in cannot loop)", async () => {
  const auth = installSession();
  const toasts = collectToasts();
  respondWith(401);

  await assert.rejects(api.signIn({ email: "a@example.test", password: "wrong" }));
  await assert.rejects(api.getSession());

  assert.notEqual(auth.session, null);
  assert.deepEqual(toasts, []);
});

test("a late 401 from a request issued before a new sign-in does not clear the new session", () => {
  const auth = installSession();
  const requestEpoch = currentAuthEpoch();
  advanceAuthEpoch(); // the user signed in again while the request was in flight
  assert.equal(notifyAuthExpired(requestEpoch), "ignored");
  assert.notEqual(auth.session, null);
});

test("a 401 with no active session is reported to the caller, not swallowed", async () => {
  advanceAuthEpoch();
  setAuthExpiredHandler(() => false);
  const toasts = collectToasts();
  respondWith(401);

  const error = await api.listAgents().catch((err: unknown) => err);
  assert.equal((error as { surfaced?: boolean }).surfaced, false);
  assert.deepEqual(toasts, []);
});
