import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxedShellTool } from "../sandbox.js";
import { executeTool } from "../executor.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "packetagent-sandbox-"));
}

test("rejects commands not on the allowlist", async () => {
  const tool = createSandboxedShellTool({ allowedCommands: ["echo"] });
  const record = await executeTool({
    tool,
    input: { command: "rm", args: ["-rf", "/"] },
    context: { workspaceId: "w", userId: "u" },
  });
  assert.equal(record.status, "error");
  assert.match(record.error ?? "", /not in the sandbox allowlist/);
});

test("rejects cwd outside allowlist", async () => {
  const tool = createSandboxedShellTool({
    allowedCommands: ["echo"],
    cwdAllowlist: [process.cwd()],
  });
  const record = await executeTool({
    tool,
    input: { command: "echo", args: ["hi"], cwd: "/etc" },
    context: { workspaceId: "w", userId: "u" },
  });
  assert.equal(record.status, "error");
  assert.match(record.error ?? "", /not inside the sandbox allowlist/);
});

test("runs an allowed command and captures stdout", async () => {
  const dir = makeTempDir();
  try {
    const tool = createSandboxedShellTool({
      allowedCommands: process.platform === "win32" ? ["cmd"] : ["echo"],
      cwdAllowlist: [dir],
      allowHostExecution: true,
    });
    const isWin = process.platform === "win32";
    const record = await executeTool({
      tool,
      input: isWin
        ? { command: "cmd", args: ["/c", "echo", "hello"], cwd: dir }
        : { command: "echo", args: ["hello"], cwd: dir },
      context: { workspaceId: "w", userId: "u" },
    });
    assert.equal(record.status, "ok");
    const out = record.output as { stdout: string; exitCode: number };
    assert.equal(out.exitCode, 0);
    assert.match(out.stdout, /hello/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kills a long-running command via timeout", async () => {
  const dir = makeTempDir();
  try {
    // Run node directly: on Windows a `cmd /c ping` grandchild survives the
    // kill and keeps the temp cwd locked.
    const cmd = "node";
    const args = ["-e", "setInterval(()=>{},1000)"];
    const tool = createSandboxedShellTool({
      allowedCommands: [cmd],
      cwdAllowlist: [dir],
      timeoutMs: 200,
      allowHostExecution: true,
    });
    const record = await executeTool({
      tool,
      input: { command: cmd, args, cwd: dir },
      context: { workspaceId: "w", userId: "u" },
    });
    assert.equal(record.status, "error");
    const out = record.output as { killed: boolean } | undefined;
    if (out) assert.equal(out.killed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host execution without a Worker fails closed unless explicitly allowed", async () => {
  const dir = makeTempDir();
  const previous = process.env.PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX;
  delete process.env.PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX;
  try {
    const tool = createSandboxedShellTool({ allowedCommands: ["node"], cwdAllowlist: [dir] });
    const record = await executeTool({
      tool,
      input: { command: "node", args: ["--version"], cwd: dir },
      context: { workspaceId: "w", userId: "u" },
    });
    assert.equal(record.status, "error");
    assert.match(record.error ?? "", /host command execution is disabled/);

    process.env.PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX = "true";
    const allowed = await executeTool({
      tool,
      input: { command: "node", args: ["--version"], cwd: dir },
      context: { workspaceId: "w", userId: "u" },
    });
    assert.equal(allowed.status, "ok");
  } finally {
    if (previous === undefined) delete process.env.PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX;
    else process.env.PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("escalates to SIGKILL when a host command ignores SIGTERM", async () => {
  const dir = makeTempDir();
  try {
    const tool = createSandboxedShellTool({
      allowedCommands: ["node"],
      cwdAllowlist: [dir],
      timeoutMs: 300,
      killGraceMs: 200,
      allowHostExecution: true,
    });
    const started = Date.now();
    const record = await executeTool({
      tool,
      input: {
        command: "node",
        args: ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
        cwd: dir,
      },
      context: { workspaceId: "w", userId: "u" },
    });
    assert.equal(record.status, "error");
    const out = record.output as { killed: boolean } | undefined;
    assert.equal(out?.killed, true);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
