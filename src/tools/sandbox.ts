import { spawn } from "node:child_process";
import { mkdirSync, existsSync, statSync, writeFileSync } from "node:fs";
import { resolve as resolvePath, dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { inputAuthorization, stringInput } from "./authorization.js";
import type { ToolDefinition } from "./types.js";

const PROJECT_ROOT = process.cwd();
const ARTIFACT_ROOT = resolvePath(PROJECT_ROOT, "data", "artifacts");

const DEFAULT_ALLOWLIST = [
  "node",
  "npm",
  "git",
  "ls",
  "cat",
  "echo",
  "pwd",
  "wc",
  "head",
  "tail",
  "grep",
  "find",
];

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;

/** Same opt-in the sandbox service uses before it runs anything on the host. */
const HOST_EXECUTION_ENV = "PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX";

function hostExecutionAllowedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(env[HOST_EXECUTION_ENV] ?? "")
      .trim()
      .toLowerCase(),
  );
}

function ensureArtifactDir(runId: string): string {
  const dir = resolvePath(ARTIFACT_ROOT, runId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function isPathInside(parent: string, candidate: string): boolean {
  const rel = resolvePath(candidate);
  const base = resolvePath(parent);
  return rel === base || rel.startsWith(base + (process.platform === "win32" ? "\\" : "/"));
}

export interface SandboxOptions {
  allowedCommands?: string[];
  timeoutMs?: number;
  cwdAllowlist?: string[];
  /**
   * Allow the unisolated host path used when there is no Worker context.
   * Defaults to PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX; otherwise commands
   * without a Worker (which routes through the Docker sandbox) are refused.
   */
  allowHostExecution?: boolean;
  /** Delay between SIGTERM and SIGKILL when a host command is stopped. */
  killGraceMs?: number;
}

export function createSandboxedShellTool(options: SandboxOptions = {}): ToolDefinition {
  const allowed = new Set(options.allowedCommands ?? DEFAULT_ALLOWLIST);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cwdAllow = options.cwdAllowlist ?? [PROJECT_ROOT, ARTIFACT_ROOT];
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  return {
    name: "run_command",
    description: `Run a sandboxed shell command. Allowed binaries: ${[...allowed].join(", ")}. cwd must be inside the project or artifact root. Output is captured (max ${MAX_OUTPUT_BYTES} bytes).`,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Binary to run (no shell, no pipes)." },
        args: { type: "array", items: { type: "string" }, default: [] },
        cwd: {
          type: "string",
          description: "Working directory (absolute or relative to project root).",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    side: "exec",
    effect: {
      describe: () => ({
        classification: "non_replayable_mutation",
        operation: "sandbox.command.execute",
      }),
    },
    authorization: inputAuthorization((input: Record<string, unknown>, context) => {
      const requestedCwd = stringInput(input.cwd);
      const cwd = requestedCwd
        ? isAbsolute(requestedCwd)
          ? resolvePath(requestedCwd)
          : resolvePath(PROJECT_ROOT, requestedCwd)
        : context.runId
          ? resolvePath(ARTIFACT_ROOT, context.runId)
          : PROJECT_ROOT;
      return {
        verb: "EXECUTE",
        effect: "execute",
        resources: [`command:${stringInput(input.command)}`, pathToFileURL(cwd).toString()],
      };
    }),
    timeoutMs: timeoutMs + killGraceMs + 1_000,
    async handle(input, ctx) {
      const {
        command,
        args = [],
        cwd,
      } = input as { command: string; args?: string[]; cwd?: string };
      if (!allowed.has(command)) {
        return { ok: false, error: `command "${command}" is not in the sandbox allowlist` };
      }
      if (ctx.worker) {
        if (cwd) {
          return {
            ok: false,
            error: "Worker sandbox commands cannot use a host working directory.",
          };
        }
        if (!ctx.worker.services) {
          return { ok: false, error: "Worker runtime security services are unavailable." };
        }
        try {
          const result = await ctx.worker.services.sandbox.execute({
            workspaceId: ctx.workspaceId,
            command,
            args,
            timeoutMs,
            signal: ctx.signal,
            network: "none",
          });
          const output = {
            command,
            args,
            cwd: "/tmp",
            exitCode: result.exitCode ?? null,
            signal: null,
            stdout: result.stdout,
            stderr: result.stderr,
            killed: result.status === "timeout" || result.status === "canceled",
            execId: result.execId,
          };
          return result.status === "success"
            ? { ok: true, output }
            : { ok: false, error: result.error ?? `sandbox ${result.status}`, output };
        } catch (error) {
          if (ctx.signal.aborted) throw error;
          return { ok: false, error: `sandbox failed: ${(error as Error).message}` };
        }
      }
      const resolvedCwd = cwd
        ? isAbsolute(cwd)
          ? cwd
          : resolvePath(PROJECT_ROOT, cwd)
        : ctx.runId
          ? ensureArtifactDir(ctx.runId)
          : PROJECT_ROOT;

      if (!cwdAllow.some((root) => isPathInside(root, resolvedCwd))) {
        return { ok: false, error: `cwd "${resolvedCwd}" is not inside the sandbox allowlist` };
      }
      if (!(options.allowHostExecution ?? hostExecutionAllowedByEnv())) {
        return {
          ok: false,
          error: `host command execution is disabled: run_command without a Worker runs unisolated on the host. Run it from a Worker (Docker sandbox), or set ${HOST_EXECUTION_ENV}=true only on a trusted development host.`,
        };
      }
      if (!existsSync(resolvedCwd)) {
        try {
          mkdirSync(resolvedCwd, { recursive: true });
        } catch {
          return {
            ok: false,
            error: `cwd "${resolvedCwd}" does not exist and could not be created`,
          };
        }
      }
      try {
        if (!statSync(resolvedCwd).isDirectory()) {
          return { ok: false, error: `cwd "${resolvedCwd}" is not a directory` };
        }
      } catch (error) {
        return { ok: false, error: `cwd check failed: ${(error as Error).message}` };
      }

      return await new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let killed = false;

        const child = spawn(command, args, {
          cwd: resolvedCwd,
          env: { PATH: process.env.PATH ?? "", NODE_ENV: "sandbox" },
          shell: false,
          windowsHide: true,
        });

        let exited = false;
        let killTimer: NodeJS.Timeout | null = null;
        // SIGTERM first; escalate to SIGKILL if the process ignores it.
        const stop = () => {
          if (killed || exited) return;
          killed = true;
          try {
            child.kill("SIGTERM");
          } catch {
            /* ignore */
          }
          killTimer = setTimeout(() => {
            if (exited) return;
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }, killGraceMs);
          killTimer.unref?.();
        };
        const settle = () => {
          exited = true;
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          ctx.signal.removeEventListener("abort", stop);
        };
        ctx.signal.addEventListener("abort", stop, { once: true });

        const timer = setTimeout(stop, timeoutMs);

        child.stdout?.on("data", (chunk: Buffer) => {
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes <= MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderrBytes += chunk.byteLength;
          if (stderrBytes <= MAX_OUTPUT_BYTES) stderr += chunk.toString("utf8");
        });
        child.on("error", (error) => {
          settle();
          resolve({ ok: false, error: `spawn failed: ${error.message}` });
        });
        child.on("close", (code, signal) => {
          settle();
          const out = {
            command,
            args,
            cwd: resolvedCwd,
            exitCode: code,
            signal,
            stdout:
              stdoutBytes > MAX_OUTPUT_BYTES
                ? stdout + `\n…[stdout truncated at ${MAX_OUTPUT_BYTES} bytes]`
                : stdout,
            stderr:
              stderrBytes > MAX_OUTPUT_BYTES
                ? stderr + `\n…[stderr truncated at ${MAX_OUTPUT_BYTES} bytes]`
                : stderr,
            killed,
          };
          if (killed) {
            resolve({ ok: false, error: `command terminated (timeout or cancel)`, output: out });
          } else if (code === 0) {
            resolve({ ok: true, output: out });
          } else {
            resolve({ ok: false, error: `exit code ${code}`, output: out });
          }
        });
      });
    },
  };
}

export function writeArtifact(
  runId: string,
  name: string,
  contents: string | Buffer,
): { path: string; bytes: number } {
  const dir = ensureArtifactDir(runId);
  const path = resolvePath(dir, name);
  if (!isPathInside(dir, path)) throw new Error(`artifact path ${name} escapes runId dir`);
  mkdirSync(dirname(path), { recursive: true });
  const buffer = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
  writeFileSync(path, buffer);
  return { path, bytes: buffer.byteLength };
}
