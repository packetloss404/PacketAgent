import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_COOKIE_NAME } from "./auth-utils.js";
import { login } from "./packetagent-services.js";
import { loadStore, mutateStore, resetStoreForTests } from "./packetagent-store.js";
import { app } from "./server.js";
import { registerDefaultTools } from "./tools/bootstrap.js";

function prepareToolAgentForMember() {
  resetStoreForTests();
  registerDefaultTools();
  mutateStore((data) => {
    const agent = data.agents.find((entry) => entry.id === "agent_alpha_support");
    assert.ok(agent, "expected seeded alpha agent");
    agent.enabledTools = ["read_workflow_brief"];
    const membership = data.memberships.find(
      (entry) => entry.workspaceId === "alpha" && entry.userId === "user_alpha",
    );
    assert.ok(membership, "expected alpha membership");
    membership.role = "member";
  });
  return login({ email: "alpha@packetagent.local", password: "demo12345" });
}

for (const triggerKind of ["webhook", "schedule", "manual", undefined]) {
  test(`authenticated agent run with triggerKind ${String(triggerKind)} still requires manual tool approval`, async () => {
    const alpha = prepareToolAgentForMember();
    const runsBefore = (loadStore().agentRuns ?? []).length;

    const response = await app.request("/api/app/agents/agent_alpha_support/runs", {
      method: "POST",
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${alpha.cookieValue}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(triggerKind ? { triggerKind, inputs: {} } : { inputs: {} }),
    });
    const body = (await response.json()) as {
      approval?: { triggerKind?: string; tools: Array<{ name: string }> };
      run?: unknown;
    };

    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(body.approval, "expected the manual tool-launch approval gate");
    assert.equal(body.run, undefined);
    assert.equal(body.approval.triggerKind, "manual");
    assert.deepEqual(
      body.approval.tools.map((tool) => tool.name),
      ["read_workflow_brief"],
    );
    assert.equal((loadStore().agentRuns ?? []).length, runsBefore, "no run may be recorded");
  });
}
