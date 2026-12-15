import { test } from "node:test";
import assert from "node:assert/strict";
import { executeTool } from "../executor.js";
import type { ToolDefinition } from "../types.js";

function tool(handle: ToolDefinition["handle"], timeoutMs = 50): ToolDefinition {
  return {
    name: "slow_tool",
    description: "test tool",
    inputSchema: { type: "object", properties: {} },
    side: "read",
    timeoutMs,
    handle,
  };
}

test("executeTool returns a timeout even when the handler ignores its signal", async () => {
  const started = Date.now();
  const record = await executeTool({
    tool: tool(() => new Promise(() => {})),
    input: {},
    context: { workspaceId: "w", userId: "u" },
  });
  assert.equal(record.status, "timeout");
  assert.match(record.error ?? "", /timed out after 50ms/);
  assert.ok(Date.now() - started < 3_000);
});

test("executeTool stops waiting when the caller's signal aborts", async () => {
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 10);
  const record = await executeTool({
    tool: tool(() => new Promise(() => {}), 60_000),
    input: {},
    context: { workspaceId: "w", userId: "u", signal: ctrl.signal },
  });
  assert.notEqual(record.status, "ok");
});

test("executeTool still returns the handler result when it finishes in time", async () => {
  const record = await executeTool({
    tool: tool(async () => ({ ok: true, output: { value: 1 } })),
    input: {},
    context: { workspaceId: "w", userId: "u" },
  });
  assert.equal(record.status, "ok");
  assert.deepEqual(record.output, { value: 1 });
});

test("a legacy mutating call that outlives its deadline reports an unknown outcome", async () => {
  const record = await executeTool({
    tool: { ...tool(() => new Promise(() => {})), side: "write" },
    input: {},
    context: { workspaceId: "w", userId: "u" },
  });
  assert.equal(record.status, "timeout");
  assert.match(record.error ?? "", /may have occurred/);
});

test("a mutating handler that honours its abort keeps its own result", async () => {
  const record = await executeTool({
    tool: {
      ...tool(
        (_input, ctx) =>
          new Promise((resolve) =>
            ctx.signal.addEventListener("abort", () =>
              resolve({ ok: false, output: null, error: "canceled before sending" }),
            ),
          ),
      ),
      side: "write",
    },
    input: {},
    context: { workspaceId: "w", userId: "u" },
  });
  assert.equal(record.status, "error");
  assert.equal(record.error, "canceled before sending");
});
