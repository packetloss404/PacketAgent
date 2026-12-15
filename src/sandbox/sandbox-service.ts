/**
 * Sandbox orchestration service.
 *
 * Owns driver selection, exec lifecycle, in-memory active-exec map, output
 * buffering, timeout enforcement, persistence, and SSE event emission.
 *
 * Environment variables:
 *   PACKETAGENT_SANDBOX_DRIVER          docker | native | auto (default: auto)
 *   PACKETAGENT_SANDBOX_DEFAULT_RUNTIME default runtime id (default: node-20)
 *   PACKETAGENT_SANDBOX_DEFAULT_TIMEOUT_MS default exec timeout (default: 120000)
 *   PACKETAGENT_SANDBOX_MAX_TIMEOUT_MS   maximum requested timeout (default: 120000)
 *   PACKETAGENT_SANDBOX_MEMORY_MB       per-exec memory limit (default: 512)
 *   PACKETAGENT_SANDBOX_CPUS            per-exec cpu count (default: 1)
 *   PACKETAGENT_SANDBOX_PIDS_LIMIT      per-exec process limit (default: 64)
 *   PACKETAGENT_SANDBOX_TMPFS_MB        writable /tmp limit (default: 256)
 *   PACKETAGENT_SANDBOX_EGRESS_ALLOWLIST exact origins for brokered GET inputs
 *   PACKETAGENT_SANDBOX_EGRESS_TIMEOUT_MS per-fetch timeout (default: 15000)
 *   PACKETAGENT_SANDBOX_EGRESS_MAX_RESPONSE_BYTES per-fetch cap (default: 65536)
 *
 * Future hook for the app builder integration:
 *   `runBuildInSandbox(appId, checkpointId)` — the eventual entry point that
 *   `app-builder-service.ts` will use to route `npm test`, `vite build`, and
 *   shell commands through this subsystem instead of running them on the host.
 *   That function lives in `app-builder-service.ts` (not here) so app-builder
 *   ownership is preserved; this comment marks the integration seam.
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createDockerDriver } from "./docker-driver.js";
import { createNativeDriver } from "./native-driver.js";
import type { WorkerNetworkPort } from "../workers/network.js";
import {
  type SandboxChunkEvent,
  type SandboxDriver,
  type SandboxExitEvent,
  type SandboxHandle,
  type SandboxRuntimeDescriptor,
  type SandboxSubscription,
} from "./sandbox-driver.js";
import { createSandboxStore, type SandboxStore } from "./sandbox-store.js";
import {
  describeSandboxEgressConfig,
  materializeSandboxEgress,
  resolveSandboxEgressPlan,
  type SandboxEgressMaterialization,
} from "./sandbox-egress.js";
import { redactedSandboxEnvironment, resolveSandboxExecutionPolicy } from "./sandbox-policy.js";
import type {
  SandboxDriver as SandboxDriverId,
  SandboxEgressRequest,
  SandboxExecRecord,
  SandboxExecStatus,
  SandboxRuntimeView,
  SandboxStatusView,
} from "./types.js";

const PREVIEW_BYTE_BUDGET = 16 * 1024;
const DEFAULT_RUNTIME = "node-20";
const NATIVE_INSECURE_NOTE =
  "Native driver is active for owner/admin trusted-host diagnostics only. It has no isolation, is not a sandbox, and never runs generated or autonomous code.";
const NATIVE_PRODUCTION_BLOCK_MESSAGE =
  "sandbox: native driver is blocked; it runs untrusted code on the host with no isolation. Use PACKETAGENT_SANDBOX_DRIVER=docker, or set PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX=true only for a trusted development host";
const DOCKER_UNAVAILABLE_BLOCK_MESSAGE =
  "sandbox: Docker is unavailable and the native fallback is disabled. Start Docker (PACKETAGENT_SANDBOX_DRIVER=docker), or set PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX=true only for a trusted development host to allow the insecure native fallback";
const NATIVE_UNTRUSTED_BLOCK_MESSAGE =
  "sandbox: untrusted execution requires Docker; the native host driver is restricted to explicit owner/admin trusted-host diagnostics";

export interface SandboxExecRequest {
  workspaceId: string;
  appId?: string;
  checkpointId?: string;
  command: string;
  runtime?: string;
  workingDir?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  egress?: SandboxEgressRequest[];
  /** Internal-only: reject execution unless this driver is selected. */
  requiredDriver?: SandboxDriverId;
  /** Internal-only trusted image and bind-mount overrides. */
  image?: string;
  mounts?: ReadonlyArray<{
    source: string;
    target: string;
    readOnly?: boolean;
  }>;
}

export type AggregateSmokeStatus = "pass" | "fail" | "warn";
export type SmokeItemStatus = "pass" | "fail" | "timeout" | "canceled";

export interface SandboxSmokeItemResult {
  name: string;
  status: SmokeItemStatus;
  execId: string;
  exitCode?: number;
  durationMs?: number;
  stdoutPreview?: string;
  stderrPreview?: string;
  errorMessage?: string;
}

export interface SandboxSmokeBatchResult {
  status: AggregateSmokeStatus;
  items: SandboxSmokeItemResult[];
}

function mapExecStatusToSmoke(status: SandboxExecStatus): SmokeItemStatus {
  switch (status) {
    case "success":
      return "pass";
    case "timeout":
      return "timeout";
    case "canceled":
      return "canceled";
    default:
      return "fail";
  }
}

export interface SandboxServiceEvents {
  "exec.update": (record: SandboxExecRecord) => void;
  "exec.chunk": (record: SandboxExecRecord, event: SandboxChunkEvent) => void;
  "exec.done": (record: SandboxExecRecord) => void;
}

export interface SandboxServiceFailureSnapshot {
  id: string;
  status: SandboxExecStatus;
  errorMessage?: string;
  completedAt?: string;
}

export interface SandboxServiceHealthSnapshot {
  driver: SandboxDriverId;
  available: boolean;
  executionClass: "isolated" | "trusted-host-only";
  untrustedCodeSupported: boolean;
  runtimes: SandboxRuntimeView[];
  activeExecs: number;
  recentFailures: SandboxServiceFailureSnapshot[];
  note?: string;
}

interface ActiveExec {
  record: SandboxExecRecord;
  driver: SandboxDriver;
  handle: SandboxHandle;
  subscription: SandboxSubscription;
  stdoutBuffer: BufferedStream;
  stderrBuffer: BufferedStream;
  cleanup: () => Promise<void>;
  done: Promise<SandboxExecRecord>;
}

class BufferedStream {
  private buffer = Buffer.alloc(0);
  truncated = false;

  constructor(private readonly limit: number) {}

  push(data: string): void {
    if (data.length === 0) return;
    let incoming = Buffer.from(data, "utf8");
    if (incoming.length >= this.limit) {
      incoming = incoming.subarray(incoming.length - this.limit);
      this.buffer = incoming;
      this.truncated = true;
      return;
    }
    const combined = Buffer.concat([this.buffer, incoming], this.buffer.length + incoming.length);
    if (combined.length > this.limit) {
      this.buffer = combined.subarray(combined.length - this.limit);
      this.truncated = true;
    } else {
      this.buffer = combined;
    }
  }

  read(): string {
    const value = this.buffer.toString("utf8");
    return this.truncated && value.startsWith("\uFFFD") ? value.slice(1) : value;
  }
}

export interface SandboxServiceDeps {
  store?: SandboxStore;
  dockerDriver?: SandboxDriver;
  nativeDriver?: SandboxDriver;
  /** Selection override – mainly for tests. */
  forcedDriver?: SandboxDriverId;
  env?: NodeJS.ProcessEnv;
  network?: WorkerNetworkPort;
  now?: () => Date;
}

export class SandboxService {
  readonly events = new EventEmitter();
  private readonly store: SandboxStore;
  private readonly dockerDriver: SandboxDriver;
  private readonly nativeDriver: SandboxDriver;
  private readonly env: NodeJS.ProcessEnv;
  private readonly network?: WorkerNetworkPort;
  private readonly forcedDriver?: SandboxDriverId;
  private readonly nowFn: () => Date;
  private readonly active = new Map<string, ActiveExec>();
  private readonly recentFailures: SandboxServiceFailureSnapshot[] = [];
  private cachedDriver: SandboxDriver | null = null;
  private cachedDriverAvailable: boolean | null = null;

  constructor(deps: SandboxServiceDeps = {}) {
    this.store = deps.store ?? createSandboxStore();
    this.dockerDriver = deps.dockerDriver ?? createDockerDriver();
    this.nativeDriver = deps.nativeDriver ?? createNativeDriver();
    this.env = deps.env ?? process.env;
    this.network = deps.network;
    this.nowFn = deps.now ?? (() => new Date());
    if (deps.forcedDriver) this.forcedDriver = deps.forcedDriver;
  }

  async getStatus(): Promise<SandboxStatusView> {
    const driver = await this.resolveDriver();
    const available = await driver.available();
    const runtimes = driver.runtimes();
    const egress = describeSandboxEgressConfig(this.env);
    const view: SandboxStatusView = {
      driver: driver.id,
      available,
      executionClass: driver.id === "docker" ? "isolated" : "trusted-host-only",
      untrustedCodeSupported: driver.id === "docker" && available,
      runtimes,
      egressPolicy: egress.policy,
      egressAllowedOrigins: egress.allowedOrigins,
      egressMaxFetches: egress.maxFetches,
      egressMaxResponseBytes: egress.maxResponseBytes,
    };
    if (driver.id === "native") view.note = NATIVE_INSECURE_NOTE;
    return view;
  }

  async listRuntimes(): Promise<SandboxRuntimeDescriptor[]> {
    const driver = await this.resolveDriver();
    return driver.runtimes();
  }

  async getHealthSnapshot(): Promise<SandboxServiceHealthSnapshot> {
    const driver = await this.resolveDriver();
    const available = await driver.available();
    const snapshot: SandboxServiceHealthSnapshot = {
      driver: driver.id,
      available,
      executionClass: driver.id === "docker" ? "isolated" : "trusted-host-only",
      untrustedCodeSupported: driver.id === "docker" && available,
      runtimes: driver.runtimes(),
      activeExecs: this.active.size,
      recentFailures: this.recentFailures.slice(-5),
    };
    if (driver.id === "native") snapshot.note = NATIVE_INSECURE_NOTE;
    return snapshot;
  }

  /** Returns the persisted record for an exec, falling back to in-memory. */
  async getExec(workspaceId: string, id: string): Promise<SandboxExecRecord | null> {
    const persisted = await this.store.getExec(workspaceId, id);
    if (persisted) return this.withPreviewIfActive(persisted);
    const active = this.active.get(id);
    if (active && active.record.workspaceId === workspaceId) return this.snapshotActive(active);
    return null;
  }

  async listExecs(
    workspaceId: string,
    filters: { appId?: string; status?: SandboxExecStatus; limit?: number } = {},
  ): Promise<SandboxExecRecord[]> {
    return this.store.listExecs(workspaceId, filters);
  }

  /**
   * Starts untrusted execution. Docker is the only supported security
   * boundary; native host execution always fails closed here.
   */
  async startExec(request: SandboxExecRequest): Promise<SandboxExecRecord> {
    return await this.startExecWithTrust(request, false);
  }

  /**
   * Explicit operator-only diagnostic path. Callers must independently prove
   * owner/admin authority before using it. It never becomes a generated-code
   * or autonomous-Worker fallback.
   */
  async startTrustedHostExec(request: SandboxExecRequest): Promise<SandboxExecRecord> {
    return await this.startExecWithTrust(request, true);
  }

  private async startExecWithTrust(
    request: SandboxExecRequest,
    trustedHostDiagnostic: boolean,
  ): Promise<SandboxExecRecord> {
    const driver = await this.resolveDriver();
    if (driver.id === "native" && !trustedHostDiagnostic) {
      throw new Error(NATIVE_UNTRUSTED_BLOCK_MESSAGE);
    }
    if (request.requiredDriver && driver.id !== request.requiredDriver) {
      throw new Error(
        `sandbox: execution requires ${request.requiredDriver}; selected driver is ${driver.id}`,
      );
    }
    const now = this.nowFn().toISOString();
    const id = randomUUID();
    const runtime = request.runtime ?? this.defaultRuntime();
    const egressPlan = resolveSandboxEgressPlan(request.egress, this.env, driver.id);
    assertNoEgressMountOverlap(request.mounts, egressPlan !== null);
    const policy = resolveSandboxExecutionPolicy({
      driver: driver.id,
      command: request.command,
      workingDir: request.workingDir ?? defaultWorkingDirForDriver(driver.id),
      ...(request.env ? { requestedEnv: request.env } : {}),
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      hasBrokeredEgress: egressPlan !== null,
      configEnv: this.env,
    });

    const baseRecord: SandboxExecRecord = {
      id,
      workspaceId: request.workspaceId,
      sandboxId: "",
      driver: driver.id,
      runtime,
      command: request.command,
      workingDir: policy.workingDir,
      status: "queued",
      cpuLimitMs: policy.timeoutMs,
      wallClockTimeoutMs: policy.timeoutMs,
      networkPolicy: policy.networkPolicy,
      filesystemPolicy: policy.filesystemPolicy,
      environmentPolicy: policy.environmentPolicy,
      createdAt: now,
      updatedAt: now,
    };
    if (driver.id === "docker") {
      baseRecord.cpuLimit = policy.cpus;
      baseRecord.memoryLimitMb = policy.memoryLimitMb;
      baseRecord.processLimit = policy.pidsLimit;
      baseRecord.tmpfsSizeMb = policy.tmpfsSizeMb;
    }
    if (request.appId !== undefined) baseRecord.appId = request.appId;
    if (request.checkpointId !== undefined) baseRecord.checkpointId = request.checkpointId;
    if (Object.keys(policy.env).length > 0) {
      baseRecord.env = redactedSandboxEnvironment(policy.env);
    }
    if (egressPlan) {
      baseRecord.egress = egressPlan.requests.map((entry) => entry.receipt);
    }

    await this.store.insertExec(baseRecord);

    let queuedRecord = baseRecord;
    let egressMaterialization: SandboxEgressMaterialization | null = null;
    let handle: SandboxHandle;
    try {
      if (egressPlan) {
        egressMaterialization = await materializeSandboxEgress(egressPlan, {
          ...(this.network ? { network: this.network } : {}),
        });
        const updated = await this.persistUpdate(id, {
          egress: egressMaterialization.receipts,
        });
        if (!updated)
          throw new Error("sandbox exec record disappeared during egress materialization");
        queuedRecord = updated;
      }
      const mounts = [
        ...(request.mounts ?? []),
        ...(egressMaterialization ? [egressMaterialization.mount] : []),
      ];
      handle = await driver.start({
        execId: id,
        runtime,
        command: request.command,
        workingDir: queuedRecord.workingDir,
        ...(Object.keys(policy.env).length > 0 ? { env: policy.env } : {}),
        ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
        timeoutMs: policy.timeoutMs,
        memoryLimitMb: policy.memoryLimitMb,
        cpus: policy.cpus,
        pidsLimit: policy.pidsLimit,
        tmpfsSizeMb: policy.tmpfsSizeMb,
        networkPolicy: policy.driverNetworkPolicy,
        ...(request.image ? { image: request.image } : {}),
        ...(mounts.length > 0 ? { mounts } : {}),
      });
    } catch (error) {
      await egressMaterialization?.cleanup().catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      const failedRecord = await this.persistUpdate(id, {
        status: "failed",
        errorMessage: message,
        completedAt: this.nowFn().toISOString(),
        durationMs: 0,
      });
      if (failedRecord) {
        this.recordFailure(failedRecord);
        this.emitUpdate(failedRecord);
        this.emitDone(failedRecord);
      }
      throw error;
    }

    const startedAt = this.nowFn().toISOString();
    const stdoutBuffer = new BufferedStream(PREVIEW_BYTE_BUDGET);
    const stderrBuffer = new BufferedStream(PREVIEW_BYTE_BUDGET);

    // Subscribe before any further await: an exit (spawn error, instant
    // command) can fire while the running status is being persisted. Exit
    // handling waits until the exec is registered as active.
    let markRegistered!: () => void;
    const registered = new Promise<void>((resolve) => {
      markRegistered = resolve;
    });
    let fallbackRecord: SandboxExecRecord = queuedRecord;
    let resolveCompletion!: (record: SandboxExecRecord) => void;
    const completion = new Promise<SandboxExecRecord>((resolve) => {
      resolveCompletion = resolve;
    });
    const subscription = driver.subscribe(
      handle,
      (chunk) => {
        void this.onChunk(id, chunk, stdoutBuffer, stderrBuffer);
      },
      (exit) => {
        registered
          .then(() => this.onExit(id, exit, stdoutBuffer, stderrBuffer, startedAt))
          .then(resolveCompletion)
          .catch((err) => {
            // Make absolutely sure we always resolve so /stream callers don't hang
            const record = this.active.get(id)?.record ?? fallbackRecord;
            resolveCompletion({
              ...record,
              status: "failed",
              errorMessage: err instanceof Error ? err.message : String(err),
              updatedAt: this.nowFn().toISOString(),
            });
          });
      },
    );

    let startedRecord: SandboxExecRecord | null;
    try {
      startedRecord = await this.persistUpdate(id, {
        sandboxId: handle.sandboxId,
        status: "running",
        startedAt,
      });
    } catch (error) {
      subscription.unsubscribe();
      await driver.cancel(handle).catch(() => {});
      await egressMaterialization?.cleanup().catch(() => {});
      throw error;
    }
    if (!startedRecord) {
      subscription.unsubscribe();
      await driver.cancel(handle).catch(() => {});
      await handle.done.catch(() => {});
      await egressMaterialization?.cleanup().catch(() => {});
      throw new Error("sandbox exec record disappeared after start");
    }
    fallbackRecord = startedRecord;

    this.active.set(id, {
      record: startedRecord,
      driver,
      handle,
      subscription,
      stdoutBuffer,
      stderrBuffer,
      cleanup: egressMaterialization?.cleanup ?? (async () => {}),
      done: completion,
    });
    markRegistered();

    this.emitUpdate(startedRecord);
    return startedRecord;
  }

  async cancelExec(workspaceId: string, id: string): Promise<SandboxExecRecord | null> {
    const active = this.active.get(id);
    if (active && active.record.workspaceId === workspaceId) {
      try {
        await active.driver.cancel(active.handle);
      } catch {
        /* swallow – the exit handler will still fire on close */
      }
      const record = await this.persistUpdate(id, {
        status: "canceled",
        completedAt: this.nowFn().toISOString(),
      });
      if (record) {
        active.record = record;
        this.emitUpdate(record);
      }
      return record;
    }
    return this.store.getExec(workspaceId, id);
  }

  /**
   * Runs a batch of smoke commands sequentially and aggregates results.
   * Used by `app-builder-service` integration to gate smoke / build status
   * on real sandbox-isolated exec exit codes instead of synthetic checks.
   */
  async runSmokeBatch(
    workspaceId: string,
    items: ReadonlyArray<{
      name: string;
      command: string;
      runtime?: string;
      appId?: string;
      checkpointId?: string;
      timeoutMs?: number;
      env?: Record<string, string>;
    }>,
  ): Promise<SandboxSmokeBatchResult> {
    const results: SandboxSmokeItemResult[] = [];
    for (const item of items) {
      const request: SandboxExecRequest = {
        workspaceId,
        command: item.command,
        ...(item.runtime ? { runtime: item.runtime } : {}),
        ...(item.appId ? { appId: item.appId } : {}),
        ...(item.checkpointId ? { checkpointId: item.checkpointId } : {}),
        ...(item.timeoutMs ? { timeoutMs: item.timeoutMs } : {}),
        ...(item.env ? { env: item.env } : {}),
      };
      let started: SandboxExecRecord;
      try {
        started = await this.startExec(request);
      } catch (error) {
        results.push({
          name: item.name,
          status: "fail",
          execId: "",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const final = (await this.waitForExec(started.id)) ?? started;
      const item_result: SandboxSmokeItemResult = {
        name: item.name,
        status: mapExecStatusToSmoke(final.status),
        execId: final.id,
      };
      if (final.exitCode !== undefined) item_result.exitCode = final.exitCode;
      if (final.durationMs !== undefined) item_result.durationMs = final.durationMs;
      if (final.stderrPreview) item_result.stderrPreview = final.stderrPreview;
      if (final.stdoutPreview) item_result.stdoutPreview = final.stdoutPreview;
      if (final.errorMessage) item_result.errorMessage = final.errorMessage;
      results.push(item_result);
    }
    const status: AggregateSmokeStatus = results.every((r) => r.status === "pass")
      ? "pass"
      : results.some((r) => r.status === "fail" || r.status === "timeout")
        ? "fail"
        : "warn";
    return { status, items: results };
  }

  /** Wait until the exec terminates. Useful in tests. */
  async waitForExec(id: string): Promise<SandboxExecRecord | null> {
    const active = this.active.get(id);
    if (active) {
      const result = await active.done;
      return result;
    }
    return null;
  }

  async resolveDriver(): Promise<SandboxDriver> {
    // Only a *positive* Docker selection is cached across the process lifetime.
    // The native driver is never cached so the fail-closed guard is re-evaluated
    // on every resolution and an out-of-band insecure opt-in can never be
    // "stuck" past a config change.
    if (this.cachedDriver === this.dockerDriver && this.cachedDriverAvailable) {
      return this.dockerDriver;
    }
    const requested = (
      this.forcedDriver ??
      this.env.PACKETAGENT_SANDBOX_DRIVER ??
      "auto"
    ).toLowerCase();
    if (requested === "native") {
      // Explicit native: refused unless the operator opted into the insecure flag.
      this.assertNativeAllowed();
      return this.nativeDriver;
    }
    if (requested === "docker") {
      const dockerOk = await this.dockerDriver.available().catch(() => false);
      if (!dockerOk) {
        // Fail closed: never silently run native when Docker was explicitly requested.
        throw new Error(DOCKER_UNAVAILABLE_BLOCK_MESSAGE);
      }
      this.cachedDriver = this.dockerDriver;
      this.cachedDriverAvailable = true;
      return this.dockerDriver;
    }
    // auto
    const dockerOk = await this.dockerDriver.available().catch(() => false);
    if (dockerOk) {
      this.cachedDriver = this.dockerDriver;
      this.cachedDriverAvailable = true;
      return this.dockerDriver;
    }
    // Docker unavailable under auto. Fail closed: only fall back to the
    // insecure native driver when the operator explicitly opted in.
    if (!this.nativeOptIn()) {
      throw new Error(DOCKER_UNAVAILABLE_BLOCK_MESSAGE);
    }
    this.assertNativeAllowed();
    return this.nativeDriver;
  }

  private async onChunk(
    id: string,
    chunk: SandboxChunkEvent,
    stdoutBuffer: BufferedStream,
    stderrBuffer: BufferedStream,
  ): Promise<void> {
    const buffer = chunk.stream === "stdout" ? stdoutBuffer : stderrBuffer;
    buffer.push(chunk.data);
    const active = this.active.get(id);
    if (!active) return;
    const record: SandboxExecRecord = {
      ...active.record,
      stdoutPreview: stdoutBuffer.read(),
      stderrPreview: stderrBuffer.read(),
      updatedAt: this.nowFn().toISOString(),
    };
    active.record = record;
    this.events.emit("exec.chunk", record, chunk);
  }

  private async onExit(
    id: string,
    exit: SandboxExitEvent,
    stdoutBuffer: BufferedStream,
    stderrBuffer: BufferedStream,
    startedAt: string,
  ): Promise<SandboxExecRecord> {
    const active = this.active.get(id);
    const completedAt = this.nowFn().toISOString();
    const durationMs = Math.max(0, Date.parse(completedAt) - Date.parse(startedAt));
    const status = this.deriveStatus(exit, active?.record.status);

    const patch: Partial<SandboxExecRecord> = {
      status,
      completedAt,
      durationMs,
      stdoutPreview: stdoutBuffer.read(),
      stderrPreview: stderrBuffer.read(),
    };
    if (typeof exit.exitCode === "number") patch.exitCode = exit.exitCode;
    if (exit.errorMessage) patch.errorMessage = exit.errorMessage;

    let updated: SandboxExecRecord | null = null;
    try {
      updated = await this.persistUpdate(id, patch);
    } finally {
      if (active) {
        active.subscription.unsubscribe();
        this.active.delete(id);
        await active.cleanup().catch(() => {});
      }
    }
    if (updated) {
      if (updated.status !== "success") this.recordFailure(updated);
      this.emitUpdate(updated);
      this.emitDone(updated);
    }
    return updated ?? (active?.record as SandboxExecRecord);
  }

  private deriveStatus(
    exit: SandboxExitEvent,
    currentStatus?: SandboxExecStatus,
  ): SandboxExecStatus {
    if (currentStatus === "canceled") return "canceled";
    if (exit.errorMessage?.includes("timed out")) return "timeout";
    if (exit.errorMessage?.includes("canceled")) return "canceled";
    if (exit.errorMessage) return "failed";
    if (typeof exit.exitCode === "number") {
      return exit.exitCode === 0 ? "success" : "failed";
    }
    return "failed";
  }

  private async persistUpdate(
    id: string,
    patch: Partial<SandboxExecRecord>,
  ): Promise<SandboxExecRecord | null> {
    const updated = await this.store.updateExec(id, {
      ...patch,
      updatedAt: this.nowFn().toISOString(),
    });
    if (updated) {
      const active = this.active.get(id);
      if (active) active.record = updated;
    }
    return updated ?? null;
  }

  private snapshotActive(active: ActiveExec): SandboxExecRecord {
    return {
      ...active.record,
      stdoutPreview: active.stdoutBuffer.read(),
      stderrPreview: active.stderrBuffer.read(),
    };
  }

  private withPreviewIfActive(record: SandboxExecRecord): SandboxExecRecord {
    const active = this.active.get(record.id);
    if (!active) return record;
    return {
      ...record,
      stdoutPreview: active.stdoutBuffer.read(),
      stderrPreview: active.stderrBuffer.read(),
    };
  }

  private emitUpdate(record: SandboxExecRecord): void {
    this.events.emit("exec.update", record);
  }

  private emitDone(record: SandboxExecRecord): void {
    this.events.emit("exec.done", record);
  }

  private recordFailure(record: SandboxExecRecord): void {
    const snapshot: SandboxServiceFailureSnapshot = {
      id: record.id,
      status: record.status,
    };
    if (record.errorMessage) snapshot.errorMessage = record.errorMessage;
    if (record.completedAt) snapshot.completedAt = record.completedAt;
    this.recentFailures.push(snapshot);
    while (this.recentFailures.length > 20) this.recentFailures.shift();
  }

  private defaultRuntime(): string {
    const value = this.env.PACKETAGENT_SANDBOX_DEFAULT_RUNTIME;
    return value && value.length > 0 ? value : DEFAULT_RUNTIME;
  }

  private nativeOptIn(): boolean {
    return isTruthy(this.env.PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX);
  }

  /**
   * Refuses the native (no-isolation) driver in ALL environments unless the
   * operator explicitly opts in via PACKETAGENT_ALLOW_INSECURE_NATIVE_SANDBOX.
   * This is independent of NODE_ENV — the native driver runs untrusted code
   * directly on the host, so it must always be opt-in (fail closed).
   */
  private assertNativeAllowed(): void {
    if (this.nativeOptIn()) return;
    throw new Error(NATIVE_PRODUCTION_BLOCK_MESSAGE);
  }
}

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function defaultWorkingDirForDriver(driver: SandboxDriverId): string {
  return driver === "native" ? process.cwd() : "/workspace";
}

function assertNoEgressMountOverlap(
  mounts: SandboxExecRequest["mounts"],
  hasBrokeredEgress: boolean,
): void {
  if (!hasBrokeredEgress) return;
  if (
    mounts?.some(
      (mount) =>
        mount.target === "/input" ||
        mount.target === "/input/egress" ||
        mount.target.startsWith("/input/egress/"),
    )
  ) {
    throw Object.assign(new Error("sandbox egress: trusted mount overlaps /input/egress"), {
      status: 400,
    });
  }
}

let defaultInstance: SandboxService | null = null;

export function getDefaultSandboxService(): SandboxService {
  if (!defaultInstance) defaultInstance = new SandboxService();
  return defaultInstance;
}

export function setDefaultSandboxServiceForTests(service: SandboxService | null): void {
  defaultInstance = service;
}
