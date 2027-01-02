import type {
  SshHostKeyChallengeDetails,
  SshPrecheckCheck,
  SshTargetInfo,
  SshProfileTestResult,
} from "@agent-in-box/protocol";
import { api, isApiTimeoutError } from "./api";
import { apiErrorMessage } from "./errorMessage";

/** Error shape carrying `.details.reason === "ssh_host_key_untrusted"` for TOFU hook. */
export class SshHostKeyChallengeError extends Error {
  readonly details: SshHostKeyChallengeDetails;
  constructor(details: SshHostKeyChallengeDetails) {
    super("需要确认 SSH 主机指纹后才能继续连接");
    this.name = "SshHostKeyChallengeError";
    this.details = details;
  }
}

export class SshPrecheckFailedError extends Error {
  readonly checks: SshPrecheckCheck[];
  constructor(message: string, checks: SshPrecheckCheck[] = []) {
    super(message);
    this.name = "SshPrecheckFailedError";
    this.checks = checks;
  }
}

export class SshFlowCancelledError extends Error {
  constructor(message = "已取消远程连接与准备操作") {
    super(message);
    this.name = "SshFlowCancelledError";
  }
}

export function isSshFlowCancelled(error: unknown): boolean {
  return error instanceof SshFlowCancelledError;
}

export interface SshConnectPollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (info: SshTargetInfo) => void;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SshFlowCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new SshFlowCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Starts a background deployment on the target and polls lightweight status
 * until connected. Never holds one long HTTP request for the whole 83MB upload.
 * Throws SshHostKeyChallengeError if a background attempt hits TOFU so the
 * caller's runProtected loop can ask the user and retry cleanly.
 */
export async function connectSshTargetWithProgress(
  targetId: string,
  options: SshConnectPollOptions = {},
): Promise<SshTargetInfo> {
  const intervalMs = options.intervalMs ?? 1_500;
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  const deadline = Date.now() + timeoutMs;

  const applyInfo = (info: SshTargetInfo): void => {
    options.onProgress?.(info);
    if (info.hostKeyChallenge) {
      throw new SshHostKeyChallengeError(info.hostKeyChallenge);
    }
  };

  if (typeof api.connectSshTarget === "function" && typeof api.getSshTarget === "function") {
    let info = await api.connectSshTarget(targetId, { background: true });
    applyInfo(info);
    while (info.connectionPhase !== "connected") {
      if (options.signal?.aborted) throw new SshFlowCancelledError();
      if (Date.now() >= deadline) {
        throw new Error(
          "远程运行环境部署等待超时：后台任务可能仍在执行，请稍后刷新目标状态查看，或点击重试继续（会复用已上传内容）",
        );
      }
      if (info.connectionPhase === "error") {
        throw new Error(info.lastError || "远程主机连接失败，请查看错误信息后重试");
      }
      if (info.connectionPhase === "disconnected" && info.desiredState === "disconnected") {
        throw new Error(info.lastError || info.progressMessage || "远程主机连接已取消或断开");
      }
      info = await api.getSshTarget(targetId);
      applyInfo(info);
      if (info.connectionPhase !== "connected") {
        await delay(intervalMs, options.signal);
      }
    }
    return info;
  }

  // Fallback for partial api mocks / older control planes: direct startVm with long timeout.
  const view = await api.startVm(targetId, { timeoutMs });
  if (view.vm.powerState === "error") {
    throw new Error(view.vm.provisioning.message || "目标连接失败");
  }
  if (typeof api.getSshTarget === "function") {
    return api.getSshTarget(targetId);
  }
  throw new Error("连接已提交，但当前接口不支持读取目标连接详情");
}

export interface SshPrepareFlowStep {
  id: "host_key" | "login" | "platform" | "workspace" | "deploy" | "agent" | "project";
  label: string;
  detail?: string | null;
}

export interface SshConnectAndPrepareInput {
  profileId: string;
  /** Workspace path for project binding (defaults to target default workspace). */
  workspacePath?: string;
  /** Optional target default workspace applied ONLY when target is newly created. */
  newTargetWorkspacePath?: string;
  projectId?: string;
  isPrimary?: boolean;
}

export interface SshConnectAndPrepareResult {
  targetId: string;
  createdTarget: boolean;
  targetInfo: SshTargetInfo | null;
  bindingId: string | null;
  boundToProject: boolean;
  workspacePath: string;
  testResult: SshProfileTestResult;
  steps: SshPrepareFlowStep[];
}

export interface SshConnectAndPrepareHooks {
  trust: {
    runProtected: <T>(
      action: () => Promise<T>,
      handlers?: {
        onSuccess?: (value: T) => void | Promise<void>;
        onError?: (message: string, cause: unknown) => void;
        onCancel?: () => void;
      },
    ) => Promise<T | undefined>;
  };
  onProgress?: (info: { stage: string; message: string; percent: number }) => void;
  onTargetInfo?: (info: SshTargetInfo) => void;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

/**
 * One-click "连接并准备" pipeline:
 * test + TOFU + platform/SFTP/forwarding precheck -> ensure target -> background deploy
 * with live progress (and TOFU retry) -> verify workspace -> optional project binding.
 */
export async function runSshConnectAndPrepare(
  input: SshConnectAndPrepareInput,
  hooks: SshConnectAndPrepareHooks,
): Promise<SshConnectAndPrepareResult> {
  let failedMessage: string | null = null;
  let cancelled = false;
  const onProtectedError = (message: string, cause?: unknown): void => {
    // Preserve structured precheck failure detail from our own thrown errors.
    if (cause instanceof SshPrecheckFailedError) failedMessage = cause.message;
    else failedMessage = message || apiErrorMessage(cause);
  };

  hooks.onProgress?.({
    stage: "precheck",
    message: "正在验证主机指纹、登录与系统部署预检…",
    percent: 5,
  });
  const testResult = await hooks.trust.runProtected(() => api.testSshProfile(input.profileId), {
    onError: onProtectedError,
    onCancel: () => {
      cancelled = true;
    },
  });
  if (cancelled) throw new SshFlowCancelledError();
  if (failedMessage) throw new Error(failedMessage);
  if (!testResult) throw new Error("连接测试未完成，请重试");
  if (!testResult.supported) {
    throw new SshPrecheckFailedError(
      testResult.warning || "远程主机未满足运行要求，请查看预检失败项",
      testResult.checks ?? [],
    );
  }

  hooks.onProgress?.({ stage: "target", message: "正在准备执行目标…", percent: 15 });
  const ensured = await api.ensureSshTarget(input.profileId);
  const targetId = ensured.targetId;
  if (
    ensured.created &&
    input.newTargetWorkspacePath !== undefined &&
    input.newTargetWorkspacePath.trim() !== "" &&
    typeof api.updateSshTarget === "function"
  ) {
    await api.updateSshTarget(targetId, {
      defaultWorkspacePath: input.newTargetWorkspacePath.trim(),
    });
  }

  failedMessage = null;
  cancelled = false;
  hooks.onProgress?.({
    stage: "deploy",
    message: "正在连接并部署远程运行组件（首次上传约需数分钟，无需重复点击）…",
    percent: 20,
  });
  const info = await hooks.trust.runProtected(
    () =>
      connectSshTargetWithProgress(targetId, {
        ...(hooks.pollIntervalMs !== undefined ? { intervalMs: hooks.pollIntervalMs } : {}),
        ...(hooks.signal ? { signal: hooks.signal } : {}),
        onProgress: (current) => {
          hooks.onTargetInfo?.(current);
          hooks.onProgress?.({
            stage: "deploy",
            message: current.progressMessage || "正在连接并部署远程运行组件…",
            percent: current.progressPercent ?? 40,
          });
        },
      }),
    {
      onError: onProtectedError,
      onCancel: () => {
        cancelled = true;
      },
    },
  );
  if (cancelled) throw new SshFlowCancelledError("已取消自动连接；已创建的目标与档案已保留");
  if (failedMessage) throw new Error(failedMessage);
  if (!info) throw new Error("目标连接未完成，请重试");

  const explicitProjectPath = input.workspacePath?.trim() ?? "";
  const targetBasePath = (info.defaultWorkspacePath || testResult.homeDir || "").trim();
  const wsInput = explicitProjectPath || targetBasePath;
  let workspacePath = wsInput;
  if (wsInput && typeof api.checkSshTargetWorkspace === "function") {
    hooks.onProgress?.({
      stage: "workspace",
      message: `正在检查远端工作目录（${wsInput}）…`,
      percent: 96,
    });
    const ws = await api.checkSshTargetWorkspace(targetId, { path: wsInput, create: true });
    workspacePath = ws.path;
  }

  let bindingId: string | null = null;
  let boundToProject = false;
  if (input.projectId) {
    hooks.onProgress?.({
      stage: "bind",
      message: "正在将远程电脑加入项目…",
      percent: 98,
    });
    let alreadyBound = false;
    if (typeof api.project === "function") {
      const detail = await api.project(input.projectId).catch(() => null);
      const existing = detail?.bindings.find((b) => b.vm.id === targetId);
      if (existing) {
        alreadyBound = true;
        bindingId = existing.binding.id;
        workspacePath = existing.binding.guestWorkspacePath || workspacePath;
      }
    }
    if (!alreadyBound) {
      try {
        // Omit guestWorkspacePath when no explicit project path was supplied so
        // the server creates a project-isolated subfolder under target default.
        const updated = await api.bindProjectVm(input.projectId, {
          vmId: targetId,
          ...(explicitProjectPath ? { guestWorkspacePath: workspacePath } : {}),
          ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
        });
        const createdBinding = updated.bindings.find((b) => b.vm.id === targetId);
        bindingId = createdBinding?.binding.id ?? null;
        if (createdBinding?.binding.guestWorkspacePath) {
          workspacePath = createdBinding.binding.guestWorkspacePath;
        }
        boundToProject = true;
      } catch (cause) {
        const msg = apiErrorMessage(cause, "");
        if (msg.includes("已绑定")) {
          alreadyBound = true;
        } else {
          throw cause;
        }
      }
    }
    if (alreadyBound) {
      boundToProject = true;
      if (bindingId === null && typeof api.project === "function") {
        const detail = await api.project(input.projectId).catch(() => null);
        const match = detail?.bindings.find((b) => b.vm.id === targetId);
        bindingId = match?.binding.id ?? null;
        if (match?.binding.guestWorkspacePath) {
          workspacePath = match.binding.guestWorkspacePath;
        }
      }
    }
  }

  const steps: SshPrepareFlowStep[] = [
    {
      id: "host_key",
      label: "服务器身份已确认",
      detail: testResult.hostKeyFingerprint,
    },
    {
      id: "login",
      label: "登录成功",
      detail: `延迟 ${testResult.latencyMs} ms`,
    },
    {
      id: "platform",
      label: "系统环境兼容",
      detail: `${testResult.os}/${testResult.arch} · ${testResult.libc}`,
    },
    {
      id: "workspace",
      label: "工作目录可用",
      detail: workspacePath || null,
    },
    {
      id: "deploy",
      label: "远程运行组件已部署",
      detail: info.installedBundleSha256 ? "已校验运行时版本" : null,
    },
    {
      id: "agent",
      label: "Agent 已连接",
      detail: null,
    },
  ];
  if (input.projectId) {
    steps.push({
      id: "project",
      label: boundToProject ? "已加入当前项目" : "项目绑定未完成",
      detail: null,
    });
  }

  hooks.onProgress?.({
    stage: "done",
    message: "远程电脑可以使用了",
    percent: 100,
  });
  return {
    targetId,
    createdTarget: ensured.created,
    targetInfo: info,
    bindingId,
    boundToProject,
    workspacePath,
    testResult,
    steps,
  };
}

export { isApiTimeoutError };
