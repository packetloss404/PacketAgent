/**
 * Sandbox driver interface.
 *
 * Drivers are the only place in the sandbox subsystem that touches process
 * spawning, container lifecycles, or the host filesystem. The orchestrator
 * (sandbox-service.ts) consumes this contract so that tests can substitute a
 * fake driver without spawning real processes.
 */

export type SandboxDriverId = "docker" | "native";

export interface SandboxRuntimeDescriptor {
  id: string;
  ready: boolean;
  image?: string;
  description?: string;
}

export interface SandboxStartSpec {
  /** Stable identifier for tracing/logging only. */
  execId: string;
  runtime: string;
  command: string;
  workingDir: string;
  env?: Record<string, string>;
  stdin?: string;
  /** Hard wall-clock timeout (ms). The orchestrator also enforces this; the
   * driver may use it to set its own kill timer if it has one. */
  timeoutMs: number;
  memoryLimitMb?: number;
  cpus?: number;
  pidsLimit?: number;
  tmpfsSizeMb?: number;
  networkPolicy?: "none" | "host";
  /** Trusted internal image override. Public sandbox routes do not expose it. */
  image?: string;
  /** Trusted internal bind mounts. Public sandbox routes do not expose them. */
  mounts?: ReadonlyArray<{
    source: string;
    target: string;
    readOnly?: boolean;
  }>;
}

export interface SandboxHandle {
  /** Driver-specific identifier (container id, pid namespace id, etc.). */
  sandboxId: string;
  /** Resolves when the underlying process is fully torn down. */
  done: Promise<void>;
}

export type SandboxStreamName = "stdout" | "stderr";

export interface SandboxChunkEvent {
  stream: SandboxStreamName;
  data: string;
}

export interface SandboxExitEvent {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Optional error message produced by the driver itself (e.g. spawn failure
   * or timeout). The orchestrator translates this into status=failed/timeout. */
  errorMessage?: string;
}

export type SandboxChunkListener = (event: SandboxChunkEvent) => void;
export type SandboxExitListener = (event: SandboxExitEvent) => void;

export interface SandboxSubscription {
  unsubscribe(): void;
}

export interface SandboxDriver {
  readonly id: SandboxDriverId;
  available(): Promise<boolean>;
  runtimes(): SandboxRuntimeDescriptor[];
  start(spec: SandboxStartSpec): Promise<SandboxHandle>;
  cancel(handle: SandboxHandle): Promise<void>;
  subscribe(
    handle: SandboxHandle,
    onChunk: SandboxChunkListener,
    onExit: SandboxExitListener,
  ): SandboxSubscription;
}

const DEFAULT_PENDING_CHUNK_BYTES = 1024 * 1024;

/**
 * Per-handle event channel for drivers. Exit is latched and output emitted
 * before the first subscriber is buffered (bounded, newest kept), so a
 * subscriber that attaches after start() resolves still sees a spawn error or
 * an exit that fired on process.nextTick. A latched exit is replayed on a
 * microtask, after subscribe() has returned its subscription.
 */
export class SandboxEventLatch {
  private readonly chunkListeners = new Set<SandboxChunkListener>();
  private readonly exitListeners = new Set<SandboxExitListener>();
  private pending: SandboxChunkEvent[] = [];
  private pendingBytes = 0;
  private exitEvent: SandboxExitEvent | null = null;
  private everSubscribed = false;

  constructor(private readonly pendingByteLimit = DEFAULT_PENDING_CHUNK_BYTES) {}

  get exited(): boolean {
    return this.exitEvent !== null;
  }

  chunk(event: SandboxChunkEvent): void {
    if (!this.everSubscribed) {
      this.pending.push(event);
      this.pendingBytes += event.data.length;
      while (this.pendingBytes > this.pendingByteLimit && this.pending.length > 1) {
        const dropped = this.pending.shift();
        this.pendingBytes -= dropped?.data.length ?? 0;
      }
      return;
    }
    for (const listener of [...this.chunkListeners]) listener(event);
  }

  /** Records the exit once; later calls are ignored. */
  exit(event: SandboxExitEvent): void {
    if (this.exitEvent) return;
    this.exitEvent = event;
    const listeners = [...this.exitListeners];
    this.exitListeners.clear();
    for (const listener of listeners) listener(event);
  }

  subscribe(onChunk: SandboxChunkListener, onExit: SandboxExitListener): SandboxSubscription {
    this.everSubscribed = true;
    const pending = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    for (const event of pending) onChunk(event);
    this.chunkListeners.add(onChunk);
    let subscribed = true;
    const latched = this.exitEvent;
    if (latched) {
      queueMicrotask(() => {
        if (subscribed) onExit(latched);
      });
    } else {
      this.exitListeners.add(onExit);
    }
    return {
      unsubscribe: () => {
        subscribed = false;
        this.chunkListeners.delete(onChunk);
        this.exitListeners.delete(onExit);
      },
    };
  }
}
