import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { ControlPlaneState, ControlPlaneStatus, HealthResponse } from "@agent-in-box/protocol";
import type { LoggerLike } from "./logger";
import type { ServiceShutdownHandler } from "./service-shutdown";
import { terminateChild } from "./process-stop";
import { instanceProof, writeInstanceKeyFile } from "./instance-identity";

export interface ControlPlaneSupervisorOptions {
  entryPath: string;
  workingDirectory: string;
  port: number;
  host?: string;
  nodeCommand: string;
  nodeArgs?: string[];
  runAsNode?: boolean;
  env?: NodeJS.ProcessEnv;
  logger: LoggerLike;
  healthTimeoutMs?: number;
  startupTimeoutMs?: number;
  restartLimit?: number;
  restartWindowMs?: number;
  stopTimeoutMs?: number;
  /** How long an adopted instance may take to disappear after accepting shutdown. */
  shutdownConfirmMs?: number;
  spawnProcess?: typeof spawn;
  fetchHealth?: (url: string, timeoutMs: number) => Promise<HealthResponse | null>;
  now?: () => number;
  /**
   * Installation nonce persisted by the desktop shell. Deprecated: a public
   * static value can be replayed. Production passes instanceId/instanceKey.
   */
  instanceNonce?: string;
  /** Public instance identifier sent to the child via env. */
  instanceId?: string;
  /** Secret HMAC key; never sent to the child through argv or health. */
  instanceKey?: string;
  /** File the child reads the key from (0600, protected directory). */
  instanceKeyFile?: string;
  /**
   * Authenticated stop for an instance this shell did not spawn (for example a
   * previous shell run left it behind). Without it, stop() must fail instead of
   * pretending an adopted process is gone.
   */
  shutdown?: ServiceShutdownHandler;
}

interface SupervisorInternalState {
  state: ControlPlaneState;
  health: HealthResponse | null;
  message: string | null;
  lastExitCode: number | null;
}

type StatusListener = (status: ControlPlaneStatus) => void;

export async function fetchControlPlaneHealth(
  url: string,
  timeoutMs: number,
  challenge?: string,
): Promise<HealthResponse | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: "application/json",
        ...(challenge ? { "x-agent-in-box-challenge": challenge } : {}),
      },
    });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as Partial<HealthResponse>;
    if (
      body.status === "ok" &&
      body.service === "control-plane" &&
      typeof body.protocolVersion === "string"
    ) {
      return body as HealthResponse;
    }
    return null;
  } catch {
    return null;
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function newChallenge(): string {
  return randomBytes(24).toString("base64url");
}

export class ControlPlaneSupervisor {
  private readonly options: Required<
    Pick<
      ControlPlaneSupervisorOptions,
      | "port"
      | "host"
      | "healthTimeoutMs"
      | "startupTimeoutMs"
      | "restartLimit"
      | "restartWindowMs"
      | "stopTimeoutMs"
      | "shutdownConfirmMs"
    >
  > &
    ControlPlaneSupervisorOptions;

  private internal: SupervisorInternalState = {
    state: "stopped",
    health: null,
    message: null,
    lastExitCode: null,
  };
  private child: ChildProcess | null = null;
  private childExited = true;
  private childError: Error | null = null;
  private expectedStop = false;
  private suppressRestart = false;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartTimestamps: number[] = [];
  private recentErrorLines: string[] = [];
  private readonly listeners = new Set<StatusListener>();
  private readonly logger: LoggerLike;
  private readonly now: () => number;
  private readonly instanceNonce: string;
  private readonly instanceId: string;
  private readonly instanceKey: string;

  constructor(options: ControlPlaneSupervisorOptions) {
    this.options = {
      host: "127.0.0.1",
      healthTimeoutMs: 1500,
      startupTimeoutMs: 60_000,
      restartLimit: 3,
      restartWindowMs: 60_000,
      stopTimeoutMs: 5000,
      shutdownConfirmMs: 10_000,
      ...options,
    };
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.instanceNonce = options.instanceNonce ?? "";
    this.instanceId = options.instanceId ?? randomBytes(16).toString("hex");
    this.instanceKey = options.instanceKey ?? randomBytes(32).toString("base64url");
  }

  getStatus(): ControlPlaneStatus {
    return {
      state: this.internal.state,
      pid: this.child?.pid ?? null,
      port: this.options.port,
      health: this.internal.health,
      message: this.internal.message,
      lastExitCode: this.internal.lastExitCode,
      restarts: this.restartTimestamps.length,
    };
  }

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.stopPromise) {
      // Never spawn a new service while the previous generation is still
      // shutting down; the old cleanup would clear the new child handle.
      await this.stopPromise.catch(() => undefined);
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.internal.state === "running" || this.internal.state === "external") {
      return;
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async restart(): Promise<void> {
    this.restartTimestamps = [];
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    await this.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    this.clearRestartTimer();
    this.expectedStop = true;
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.doStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    const child = this.child;

    if (!child || this.childExited) {
      if (this.internal.state === "external") {
        await this.stopAdoptedInstance();
        return;
      }
      this.child = null;
      this.setState("stopped", { health: null, message: "本地控制平面已停止" });
      return;
    }

    this.setState("stopping", {
      message: "正在停止本地控制平面",
    });

    const exited = await terminateChild(child, {
      gracefulMs: this.options.stopTimeoutMs,
      forceMs: 2000,
      detachedGroup: !this.options.spawnProcess,
    });
    if (!exited) {
      // Do not clear the child or report "stopped": a later start/update would
      // race a process that still owns the database and ports.
      this.fail("本地控制平面未能在停止期限内退出，已保留失败状态；请检查进程后重试");
      throw new Error("本地控制平面未能在停止期限内退出");
    }

    this.child = null;
    this.childExited = true;
    this.internal.lastExitCode = child.exitCode;
    this.setState("stopped", { health: null, message: "本地控制平面已停止" });
  }

  /**
   * Stops an already-running instance of this installation through its
   * authenticated shutdown endpoint. The health check afterwards is what proves
   * the process actually exited; without it a failed shutdown would be shown as
   * "stopped".
   */
  private async stopAdoptedInstance(): Promise<void> {
    const shutdown = this.options.shutdown;
    if (!shutdown) {
      this.fail("控制平面由其他进程运行，当前未配置认证停止通道，无法安全停止");
      throw new Error("控制平面由其他进程运行，无法安全停止");
    }
    this.setState("stopping", { health: this.internal.health, message: "正在停止外部控制平面" });
    try {
      await shutdown({
        baseUrl: `http://${this.options.host}:${this.options.port}`,
        instanceNonce: this.instanceNonce,
        timeoutMs: this.options.stopTimeoutMs,
      });
    } catch (error) {
      this.fail(`外部控制平面停止失败：${this.errorMessage(error)}`);
      throw error;
    }
    const deadline = this.now() + this.options.stopTimeoutMs + this.options.shutdownConfirmMs;
    while (this.now() < deadline) {
      if (!(await this.checkHealth(newChallenge()))) {
        this.setState("stopped", { health: null, message: "本地控制平面已停止" });
        return;
      }
      await delay(200);
    }
    this.fail("外部控制平面接受了停止请求，但仍在本机端口上响应");
    throw new Error("外部控制平面仍在运行");
  }

  private async doStart(): Promise<void> {
    this.clearRestartTimer();
    this.expectedStop = false;
    this.suppressRestart = false;

    const adoptChallenge = newChallenge();
    const existing = await this.checkHealth(adoptChallenge);
    if (existing) {
      if (!this.isOurs(existing, adoptChallenge)) {
        this.setState("failed", {
          health: existing,
          message: "端口已被其他进程占用，已拒绝连接；请关闭该进程后重试",
        });
        this.logger.error("检测到未通过实例身份校验的控制平面", {
          port: this.options.port,
          protocolVersion: existing.protocolVersion,
        });
        return;
      }
      this.setState("external", {
        health: existing,
        message: "已连接正在运行的本地控制平面（本安装实例）",
      });
      return;
    }

    this.setState("starting", {
      health: null,
      message: "正在启动本地控制平面",
    });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.options.env,
      CONTROL_PLANE_HOST: this.options.host,
      CONTROL_PLANE_PORT: String(this.options.port),
      AGENT_IN_BOX_INSTANCE_ID: this.instanceId,
    };
    if (this.options.instanceKeyFile) {
      writeInstanceKeyFile(this.options.instanceKeyFile, this.instanceKey);
      env.AGENT_IN_BOX_INSTANCE_KEY_FILE = this.options.instanceKeyFile;
    }
    delete env.AGENT_IN_BOX_INSTANCE_NONCE;
    if (this.options.runAsNode) {
      env.ELECTRON_RUN_AS_NODE = "1";
    } else {
      delete env.ELECTRON_RUN_AS_NODE;
    }

    const startedAt = this.now();
    const spawnProcess = this.options.spawnProcess ?? spawn;
    const detached = !this.options.spawnProcess && process.platform !== "win32";
    let child: ChildProcess;
    try {
      child = spawnProcess(
        this.options.nodeCommand,
        [...(this.options.nodeArgs ?? []), this.options.entryPath],
        {
          cwd: this.options.workingDirectory,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          ...(detached ? { detached: true } : {}),
        },
      );
      this.child = child;
    } catch (error) {
      this.fail(`无法启动本地控制平面：${this.errorMessage(error)}`);
      throw error;
    }

    this.childExited = false;
    this.childError = null;
    this.recentErrorLines = [];
    this.logger.info("正在启动本地控制平面", {
      pid: child.pid,
      timeoutMs: this.options.startupTimeoutMs,
    });
    this.attachOutput(child, startedAt);

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.childExited = true;
      this.internal.lastExitCode = code;
      if (this.expectedStop) {
        this.setState("stopped", { health: null, message: "本地控制平面已停止" });
        return;
      }
      if (this.suppressRestart) {
        return;
      }
      const detail = this.recentErrorLines.slice(-3).join(" | ");
      this.logger.error("本地控制平面异常退出", { code, signal, detail });
      this.fail(
        `本地控制平面异常退出（code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}）${
          detail ? `：${detail}` : ""
        }`,
      );
      this.scheduleRestart();
    });

    this.child.once("error", (error) => {
      if (this.child !== child) return;
      // A spawn failure (for example ENOENT) is asynchronous: the ChildProcess
      // exists but no pid was ever assigned. Clear the handle so stop() and the
      // updater cannot treat a never-started process as running.
      this.childError = error;
      this.childExited = true;
      this.child = null;
      this.fail(`本地控制平面进程错误：${error.message}`);
    });

    const healthy = await this.waitForHealth();
    if (!healthy) {
      if (!this.expectedStop && this.internal.state === "starting") {
        const detail = this.recentErrorLines.slice(-3).join(" | ");
        const spawnError = this.lastSpawnError();
        const spawnDetail = spawnError ? `：${spawnError.message}` : "";
        this.fail(
          `本地控制平面未在 ${this.options.startupTimeoutMs / 1000} 秒内就绪${spawnDetail}${
            detail ? `：${detail}` : ""
          }`,
        );
        this.suppressRestart = true;
        if (!this.childExited && this.child) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      throw new Error(this.internal.message ?? "本地控制平面启动失败");
    }

    this.setState("running", {
      health: healthy,
      message: null,
    });
    this.logger.info("本地控制平面已就绪", {
      pid: child.pid ?? null,
      elapsedMs: this.now() - startedAt,
      port: this.options.port,
      protocolVersion: healthy.protocolVersion,
    });
  }

  private attachOutput(child: ChildProcess, startedAt: number): void {
    let firstOutput = true;
    const log = this.options.logger;
    const attach = (stream: NodeJS.ReadableStream | null, level: "info" | "warn"): void => {
      if (!stream) {
        return;
      }
      let buffer = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        if (firstOutput) {
          firstOutput = false;
          log.info("本地控制平面首次输出", { pid: child.pid, elapsedMs: this.now() - startedAt });
        }
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).trimEnd();
          buffer = buffer.slice(index + 1);
          if (line.trim() !== "") {
            if (level === "warn") {
              this.recentErrorLines.push(line.slice(0, 500));
              if (this.recentErrorLines.length > 20) {
                this.recentErrorLines.shift();
              }
              log.warn(`[control-plane] ${line}`);
            } else {
              log.info(`[control-plane] ${line}`);
            }
          }
          index = buffer.indexOf("\n");
        }
        if (buffer.length > 16_384) {
          buffer = buffer.slice(-4096);
        }
      });
    };
    attach(child.stdout, "info");
    attach(child.stderr, "warn");
  }

  private async waitForHealth(): Promise<HealthResponse | null> {
    const deadline = this.now() + this.options.startupTimeoutMs;
    while (this.now() < deadline) {
      if (this.childExited || this.childError) {
        return null;
      }
      const challenge = newChallenge();
      const health = await this.checkHealth(challenge);
      if (this.expectedStop || this.childExited || this.childError) return null;
      if (health && this.isOurs(health, challenge)) {
        return health;
      }
      await delay(250);
    }
    return null;
  }

  private isOurs(health: HealthResponse, challenge: string): boolean {
    if (
      this.instanceNonce &&
      typeof health.instanceNonce === "string" &&
      health.instanceNonce === this.instanceNonce
    ) {
      // Deprecated test-only compatibility. Production does not provide a
      // static nonce and must present a fresh HMAC proof.
      return true;
    }
    if (health.instanceId !== this.instanceId || typeof health.instanceProof !== "string") {
      return false;
    }
    return (
      health.instanceProof ===
      instanceProof({
        service: "control-plane",
        instanceId: this.instanceId,
        challenge,
        key: this.instanceKey,
      })
    );
  }

  private async checkHealth(challenge: string): Promise<HealthResponse | null> {
    const healthUrl = `http://${this.options.host}:${this.options.port}/api/v1/health`;
    const fetchHealth = this.options.fetchHealth ?? fetchControlPlaneHealth;
    return fetchHealth(healthUrl, this.options.healthTimeoutMs, challenge);
  }

  private scheduleRestart(): void {
    const now = this.now();
    this.restartTimestamps = this.restartTimestamps.filter(
      (timestamp) => now - timestamp < this.options.restartWindowMs,
    );
    this.restartTimestamps.push(now);

    if (this.restartTimestamps.length > this.options.restartLimit) {
      this.internal.message = "本地控制平面连续异常退出，已停止自动重启。请查看日志后手动重启。";
      this.emit();
      return;
    }

    const attempt = this.restartTimestamps.length;
    this.logger.warn("将在后台自动重启本地控制平面", { attempt });
    this.restartTimer = setTimeout(() => {
      void this.start().catch((error: unknown) => {
        this.logger.error("自动重启本地控制平面失败", { error: this.errorMessage(error) });
      });
    }, 500 * attempt);
    this.restartTimer.unref?.();
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private fail(message: string): void {
    this.setState("failed", { health: null, message });
  }

  private setState(
    state: ControlPlaneState,
    patch: Partial<Omit<SupervisorInternalState, "state">>,
  ): void {
    this.internal = { ...this.internal, ...patch, state };
    this.emit();
  }

  private emit(): void {
    const status = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (error) {
        this.logger.warn("控制平面状态监听器异常", { error: this.errorMessage(error) });
      }
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private lastSpawnError(): Error | null {
    return this.childError;
  }
}
