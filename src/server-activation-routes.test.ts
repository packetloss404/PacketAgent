import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_COOKIE_NAME } from "./auth-utils.js";
import { login } from "./packetagent-services.js";
import { loadStore, resetStoreForTests } from "./packetagent-store.js";
import { app } from "./server.js";

function sessionHeaders(cookieValue: string) {
  return { Cookie: `${SESSION_COOKIE_NAME}=${cookieValue}` };
}

test("activation summaries require a session", async () => {
  resetStoreForTests();
  const readModelsBefore = JSON.stringify(loadStore().activationReadModels);

  const list = await app.request("/api/activation");
  assert.equal(list.status, 401);
  assert.deepEqual(await list.json(), { error: "authentication required" });

  const single = await app.request("/api/activation/alpha");
  assert.equal(single.status, 401);

  assert.equal(
    JSON.stringify(loadStore().activationReadModels),
    readModelsBefore,
    "an unauthenticated read must not persist activation read models",
  );
});

test("activation list returns only the caller's workspace", async () => {
  resetStoreForTests();
  const alpha = login({ email: "alpha@packetagent.local", password: "demo12345" });
  assert.ok(loadStore().workspaces.length > 1, "seed must contain other workspaces");

  const response = await app.request("/api/activation", {
    headers: sessionHeaders(alpha.cookieValue),
  });
  const body = (await response.json()) as {
    summaries: Array<{ subject: { workspaceId: string }; status: unknown; summary: unknown }>;
  };

  assert.equal(response.status, 200);
  assert.equal(body.summaries.length, 1);
  assert.equal(body.summaries[0]?.subject.workspaceId, "alpha");
  assert.ok(body.summaries[0]?.status);
  assert.ok(body.summaries[0]?.summary);
});

test("activation detail is limited to workspaces the caller belongs to", async () => {
  resetStoreForTests();
  const alpha = login({ email: "alpha@packetagent.local", password: "demo12345" });

  const own = await app.request("/api/activation/alpha", {
    headers: sessionHeaders(alpha.cookieValue),
  });
  assert.equal(own.status, 200);
  assert.equal(
    ((await own.json()) as { subject: { workspaceId: string } }).subject.workspaceId,
    "alpha",
  );

  const other = await app.request("/api/activation/beta", {
    headers: sessionHeaders(alpha.cookieValue),
  });
  assert.equal(other.status, 404);
  assert.deepEqual(await other.json(), { error: "not found" });

  const missing = await app.request("/api/activation/does-not-exist", {
    headers: sessionHeaders(alpha.cookieValue),
  });
  assert.equal(missing.status, 404);
});
