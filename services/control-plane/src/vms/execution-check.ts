import path from "node:path";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WorkerRpcClient,
  type WorkerRpcClientOptions,
} from "@agent-in-box/agent-runtime";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { GuestClient, type GuestTarget } from "./guest.client";

export interface ExecutionCheckDeps {
  workerRpcFactory?: (options: WorkerRpcClientOptions) => Pick<WorkerRpcClient, "handshake">;
  guestClient?: Pick<GuestClient, "version" | "screenshot">;
  env?: NodeJS.ProcessEnv;
}

export interface ExecutionCheckResult {
  protocolVersion: string;
  engineVersion: string;
  desktopVerified: boolean;
}

/**
 * Carries whether repeating the check later can succeed on its own.
 * Version/auth mismatches fail fast instead of spinning until timeout.
 */
export class ExecutionCheckError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ExecutionCheckError";
  }
}

/**
 * Real execution capability self-check against a running, provisioned local VM.
 * It never trusts `provisioning.state === "ready"` or `powerState === "running"`
 * alone: Worker RPC must complete an authenticated, version-compatible
 * handshake, Guest Agent must negotiate a compatible protocol, and desktop VMs
 * must produce a real non-empty screenshot.
 */
export async function verifyVmExecutionCapability(
  view: VmInstanceView,
  deps: ExecutionCheckDeps = {},
  timeoutMs = 15_000,
): Promise<ExecutionCheckResult> {
  const budgetMs = Math.max(500, Math.floor(timeoutMs));
  if (view.vm.provisioning.state !== "ready") {
    throw new ExecutionCheckError(
      `Guest 自动初始化尚未完成（当前状态：${view.vm.provisioning.state}）`,
      "provisioning_not_ready",
      true,
    );
  }
  const runtime = view.runtime;
  const powerState = runtime?.powerState ?? view.vm.powerState;
  if (powerState !== "running") {
    throw new ExecutionCheckError(
      `虚拟机当前未处于运行状态（${powerState}）`,
      "vm_not_running",
      true,
    );
  }
  if (!runtime || !Number.isInteger(runtime.workerHostPort) || runtime.workerHostPort < 1) {
    throw new ExecutionCheckError(
      "尚未从运行服务获取到虚拟机 Worker RPC 回环端口",
      "worker_port_missing",
      true,
    );
  }

  const env = deps.env ?? process.env;
  const host = env.AGENT_IN_BOX_GUEST_LOOPBACK_HOST?.trim() || "127.0.0.2";
  const tokenFile =
    env.AGENT_IN_BOX_WORKER_TOKEN_FILE?.trim() ||
    path.join(view.vm.storageRoot, "worker-rpc.token");
  const factory =
    deps.workerRpcFactory ?? ((options: WorkerRpcClientOptions) => new WorkerRpcClient(options));
  let client: Pick<WorkerRpcClient, "handshake">;
  try {
    client = factory({
      baseUrl: `http://${host}:${runtime.workerHostPort}`,
      tokenFile,
      requestTimeoutMs: Math.min(15_000, budgetMs),
    });
  } catch (error) {
    throw new ExecutionCheckError(
      `Worker RPC 连接参数无效：${messageOf(error)}`,
      "worker_client_invalid",
      false,
    );
  }

  let handshake: Awaited<ReturnType<WorkerRpcClient["handshake"]>>;
  try {
    handshake = await client.handshake();
  } catch (error) {
    const status = statusOf(error);
    const retryable = retryableRpcError(error, status);
    throw new ExecutionCheckError(
      `Worker RPC 握手未通过：${messageOf(error)}`,
      "worker_handshake_failed",
      retryable,
    );
  }
  if (!handshake || typeof handshake.compatible !== "boolean") {
    throw new ExecutionCheckError("Worker RPC 握手响应格式无效", "worker_protocol_error", false);
  }
  if (!handshake.compatible) {
    throw new ExecutionCheckError(
      `Worker RPC 版本不兼容：${
        handshake.compatibilityError ?? `protocol=${handshake.protocolVersion}`
      }`,
      "worker_version_incompatible",
      false,
    );
  }

  const engines =
    handshake.engines && handshake.engines.length > 0
      ? handshake.engines
      : [
          {
            engineType: handshake.engineType,
            engineVersion: handshake.engineVersion,
            sessionVersion: handshake.sessionVersion,
          },
        ];
  const pi = engines.find((engine) => engine.engineType === "pi-rpc");
  if (!pi) {
    throw new ExecutionCheckError(
      "虚拟机内 Worker 未提供 pi-rpc 引擎",
      "worker_engine_missing",
      false,
    );
  }
  if (pi.engineVersion !== PI_ENGINE_VERSION || pi.sessionVersion !== PI_SESSION_FORMAT_VERSION) {
    throw new ExecutionCheckError(
      `Worker 版本不兼容：要求 Pi ${PI_ENGINE_VERSION} / Session ${PI_SESSION_FORMAT_VERSION}，Guest 为 ${pi.engineVersion} / ${pi.sessionVersion}`,
      "worker_version_incompatible",
      false,
    );
  }

  if (!Number.isInteger(runtime.guestHostPort) || runtime.guestHostPort < 1) {
    throw new ExecutionCheckError(
      "尚未从运行服务获取到虚拟机 Guest Agent 回环端口",
      "guest_port_missing",
      true,
    );
  }
  const guest =
    deps.guestClient ?? new GuestClient({ timeoutMs: Math.max(1_000, Math.min(15_000, budgetMs)) });
  const target: GuestTarget = {
    hostPort: runtime.guestHostPort,
    storageRoot: view.vm.storageRoot,
  };
  let version: Awaited<ReturnType<GuestClient["version"]>>;
  try {
    version = await guest.version(target);
  } catch (error) {
    throw new ExecutionCheckError(
      `Guest Agent 连接自检失败：${messageOf(error)}`,
      "guest_agent_unreachable",
      true,
    );
  }
  if (!version || !version.compatible) {
    throw new ExecutionCheckError(
      `Guest Agent 协议版本不兼容：${version?.compatibilityError ?? "未知版本差异"}`,
      "guest_protocol_incompatible",
      false,
    );
  }

  const desktopVerified = view.vm.edition !== "server";
  if (desktopVerified) {
    try {
      await guest.screenshot(target);
    } catch (error) {
      throw new ExecutionCheckError(
        `桌面截图自检未通过（请确认桌面会话已完成登录）：${messageOf(error)}`,
        "desktop_capture_failed",
        true,
      );
    }
  }

  return {
    protocolVersion: handshake.protocolVersion,
    engineVersion: handshake.engineVersion,
    desktopVerified,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusOf(error: unknown): number | null {
  if (typeof error === "object" && error !== null && "status" in error) {
    const value = (error as { status?: unknown }).status;
    if (typeof value === "number") return value;
  }
  return null;
}

function retryableRpcError(error: unknown, status: number | null): boolean {
  if (status === 401 || status === 403 || status === 409) return false;
  if (typeof error === "object" && error !== null && "retryable" in error) {
    const value = (error as { retryable?: unknown }).retryable;
    if (typeof value === "boolean") return value;
  }
  return true;
}
