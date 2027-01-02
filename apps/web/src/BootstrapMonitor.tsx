/* eslint-disable react-hooks/set-state-in-effect -- bootstrap snapshots load from the persistent backend */
import { useCallback, useEffect, useRef, useState } from "react";
import type { BootstrapState, DesktopBridge, HostInspectionReport } from "@agent-in-box/protocol";
import { Check } from "lucide-react";
import { api } from "./api";
import { BOOTSTRAP_STATE_EVENT } from "./bootstrapEvents";
import { formatBytes } from "./format";
import { VmSetupGuidance } from "./VmSetupGuidance";

const STAGE_LABELS: Record<BootstrapState["stage"], string> = {
  not_started: "尚未开始",
  preferences_saved: "设置已保存",
  validating_model: "检查对话模型",
  checking_host: "检查电脑环境",
  preparing_runtime: "准备运行组件",
  preparing_image: "下载系统镜像",
  creating_default_vm: "创建默认工作环境",
  provisioning_guest: "初始化系统与 Agent",
  creating_default_workspace: "准备工作区",
  verifying_execution: "连接 Agent 自检",
  execution_ready: "已就绪",
};

const SETUP_STEPS = [
  { id: "host", label: "检查电脑环境", stages: ["checking_host"] },
  { id: "runtime", label: "准备运行组件", stages: ["preparing_runtime"] },
  { id: "image", label: "下载系统镜像", stages: ["preparing_image"] },
  {
    id: "vm",
    label: "创建、初始化并自检",
    stages: [
      "creating_default_vm",
      "provisioning_guest",
      "creating_default_workspace",
      "verifying_execution",
    ],
  },
] as const;

export function BootstrapMonitor({
  bridge,
  showNotStarted = true,
}: {
  bridge: DesktopBridge | null;
  showNotStarted?: boolean;
}) {
  const [state, setState] = useState<BootstrapState | null>(null);
  const [host, setHost] = useState<HostInspectionReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const runtimeAttempted = useRef(false);
  const refreshInFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    try {
      setState(await api.bootstrap());
    } catch {
      // The global connection/error surface already handles a disconnected API.
    } finally {
      refreshInFlight.current = false;
    }
  }, []);

  const start = useCallback(async () => {
    setBusy(true);
    setLocalError(null);
    runtimeAttempted.current = false;
    try {
      setState(await api.startBootstrap());
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, []);

  // The VM page can start the bootstrap while this banner is mounted idle;
  // it announces the new state so the banner appears without a remount.
  useEffect(() => {
    function onBootstrapState(event: Event): void {
      const detail = (event as CustomEvent<BootstrapState>).detail;
      if (detail) setState(detail);
      else void refresh();
    }
    window.addEventListener(BOOTSTRAP_STATE_EVENT, onBootstrapState);
    return () => window.removeEventListener(BOOTSTRAP_STATE_EVENT, onBootstrapState);
  }, [refresh]);

  useEffect(() => {
    const autostart = window.localStorage.getItem("agent-in-box:bootstrap-autostart") === "1";
    if (autostart) {
      window.localStorage.removeItem("agent-in-box:bootstrap-autostart");
      void start();
    } else {
      void refresh();
    }
  }, [refresh, start]);

  useEffect(() => {
    const active = state?.status === "running" || state?.status === "waiting_user_action";
    if (!active) return;
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [refresh, state?.status]);

  useEffect(() => {
    if (state?.requiredAction !== "enable_virtualization") return;
    let active = true;
    void api
      .hostInspection(undefined, { fresh: true })
      .then((report) => {
        if (active) setHost(report);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [state?.requiredAction, state?.updatedAt]);

  useEffect(() => {
    if (
      !bridge ||
      state?.requiredAction !== "install_runtime" ||
      state.status !== "waiting_user_action" ||
      // Missing guest runtime assets are fixed by packaging/restarting desktop,
      // not by re-downloading QEMU; do not loop installQemu for them.
      state.error?.code === "guest_runtime_unavailable" ||
      runtimeAttempted.current
    ) {
      return;
    }
    runtimeAttempted.current = true;
    setBusy(true);
    setLocalError(null);
    void (async () => {
      const status = await bridge.vm.status();
      if (status.qemu.state === "missing" || status.qemu.state === "invalid") {
        await bridge.vm.installQemu();
      } else {
        await bridge.vm.restartSupervisor();
      }
      return api.retryBootstrap();
    })()
      .then(setState)
      .catch((error: unknown) => {
        setLocalError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setBusy(false));
  }, [bridge, state]);

  if (
    !state ||
    state.status === "execution_ready" ||
    (state.status === "not_started" && !showNotStarted)
  ) {
    return null;
  }

  const legacyModelPrompt = state.requiredAction === "configure_model";
  const needsVirtualization = state.requiredAction === "enable_virtualization";
  const needsRuntime = state.requiredAction === "install_runtime";
  const canRetry =
    state.status === "retryable_failed" ||
    state.status === "blocked" ||
    state.status === "cancelled" ||
    state.status === "waiting_user_action";
  const downloaded =
    typeof state.progress.downloadedBytes === "number" ? state.progress.downloadedBytes : null;
  const total =
    typeof state.progress.totalBytes === "number" && state.progress.totalBytes > 0
      ? state.progress.totalBytes
      : null;
  const downloadPercent =
    downloaded !== null && total !== null
      ? Math.min(100, Math.max(0, Math.round((downloaded / total) * 100)))
      : null;
  const progressText =
    state.stage === "preparing_image" && downloaded !== null && total !== null
      ? `已下载 ${formatBytes(downloaded)} / ${formatBytes(total)} · ${downloadPercent}%`
      : typeof state.progress.message === "string" && state.progress.message
        ? state.progress.message
        : null;
  // On the session view the welcome checklist owns the page's single primary
  // action, so the banner stays a status surface with secondary actions.
  const actionClass = showNotStarted ? "secondary" : "primary";
  const message = localError ?? state.error?.message;
  const currentStep = needsVirtualization
    ? 0
    : needsRuntime
      ? 1
      : Math.max(
          0,
          SETUP_STEPS.findIndex((step) => (step.stages as readonly string[]).includes(state.stage)),
        );
  const title = needsVirtualization
    ? "电脑还需要完成一项系统设置"
    : needsRuntime
      ? busy
        ? "正在自动修复运行组件"
        : "运行组件尚未准备好"
      : state.status === "not_started"
        ? "一键准备本地工作环境"
        : state.status === "cancelled"
          ? "虚拟机准备已暂停"
          : state.status === "retryable_failed" || state.status === "blocked"
            ? "虚拟机准备暂时停在了这一步"
            : "正在准备虚拟机，你可以先聊天";
  const description = needsVirtualization
    ? "这不是下载失败。按下面的引导完成系统设置或释放资源后，即可从这里继续，已完成的步骤不会重做。"
    : needsRuntime
      ? busy
        ? "应用正在自动安装或重启运行组件，请保持网络连接。"
        : bridge
          ? "可以点击重试自动处理；也可以在运行环境设置里手动安装或选择已有的组件。"
          : "浏览器模式不能自动安装运行组件，请在桌面应用中打开以自动准备。"
      : state.status === "not_started"
        ? "自动完成运行组件准备、镜像下载、默认虚拟机创建、初始化与连接自检。不需要先配置模型。"
        : state.conversationReady
          ? "对话不受影响；已完成的步骤和下载进度会保留，重试不会重复创建虚拟机。"
          : "执行环境正在独立于模型准备；对话模型可以稍后随时配置。";

  return (
    <section className={`bootstrap-banner setup-guide ${state.status}`} aria-live="polite">
      <div className="bootstrap-heading">
        <span className="bootstrap-vm-icon" aria-hidden="true">
          VM
        </span>
        <div className="bootstrap-title">
          <span className="setup-kicker">虚拟机执行环境</span>
          <strong>{title}</strong>
          <p>{description}</p>
        </div>
        <span className={`setup-status ${state.status}`}>
          {busy
            ? "自动处理中"
            : state.status === "running"
              ? "后台准备中"
              : STAGE_LABELS[state.stage]}
        </span>
      </div>

      <ol className="bootstrap-steps" aria-label="虚拟机自动准备进度">
        {SETUP_STEPS.map((step, index) => {
          const done = index < currentStep || state.executionReady;
          const active = index === currentStep && !done;
          return (
            <li
              key={step.id}
              className={`${done ? "done" : ""}${active ? " active" : ""}${
                active && (state.status === "blocked" || state.status === "retryable_failed")
                  ? " needs-action"
                  : ""
              }`}
              aria-current={active ? "step" : undefined}
            >
              <span className="bootstrap-step-index" aria-hidden="true">
                {done ? <Check /> : index + 1}
              </span>
              <span>{step.label}</span>
            </li>
          );
        })}
      </ol>

      {state.status === "running" && (
        <div className="bootstrap-progress">
          <div
            className="progress-track"
            role="progressbar"
            aria-label="当前虚拟机准备进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={downloadPercent ?? undefined}
          >
            <span
              className={downloadPercent === null ? "indeterminate" : undefined}
              style={downloadPercent !== null ? { width: `${downloadPercent}%` } : undefined}
            />
          </div>
          <span className="muted small">
            {progressText ?? `${STAGE_LABELS[state.stage]}… 你可以继续使用应用。`}
          </span>
        </div>
      )}

      {!state.conversationReady && state.status !== "not_started" && (
        <p className="muted small">
          对话模型尚未就绪，不影响这里的虚拟机准备。{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              window.location.hash = "#/settings/models";
            }}
          >
            去配置模型
          </button>
        </p>
      )}

      {needsVirtualization && (
        <VmSetupGuidance host={host} issueSummary={localError ?? state.error?.message ?? null} />
      )}
      {message && (!needsVirtualization || localError) && (
        <div className="bootstrap-error" role="alert">
          <strong>{localError ? "自动处理没有完成" : "停在了这一步"}</strong>
          <span>{message}</span>
        </div>
      )}

      <div className="bootstrap-footer">
        <div className="bootstrap-actions">
          {state.status === "not_started" && (
            <button
              type="button"
              className={actionClass}
              onClick={() => void start()}
              disabled={busy}
            >
              {busy ? "正在启动…" : "一键准备默认工作环境"}
            </button>
          )}
          {canRetry && (
            <button
              type="button"
              className={legacyModelPrompt ? "secondary" : actionClass}
              onClick={() => void start()}
              disabled={busy}
            >
              {busy
                ? "正在处理…"
                : legacyModelPrompt
                  ? "先准备执行环境"
                  : needsVirtualization
                    ? "我已处理，重新检查"
                    : "从此步骤继续"}
            </button>
          )}
          {legacyModelPrompt && (
            <button
              type="button"
              className={actionClass}
              onClick={() => {
                window.location.hash = "#/settings/models";
              }}
            >
              去设置模型
            </button>
          )}
          {needsVirtualization && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                window.location.hash = "#/settings/runtime";
              }}
            >
              查看完整环境检查
            </button>
          )}
          {(needsRuntime || state.status === "retryable_failed") && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                window.location.hash = "#/settings/runtime";
              }}
            >
              管理运行组件
            </button>
          )}
          {state.status === "running" && (
            <button
              type="button"
              className="link-button"
              disabled={busy}
              onClick={() => void api.cancelBootstrap().then(setState)}
            >
              暂停后台准备
            </button>
          )}
        </div>
        {(state.error || state.progress.message) && (
          <details className="bootstrap-diagnostics">
            <summary>技术详情</summary>
            <dl>
              <div>
                <dt>当前阶段</dt>
                <dd>{state.stage}</dd>
              </div>
              {state.error?.code && (
                <div>
                  <dt>错误代码</dt>
                  <dd>
                    <code>{state.error.code}</code>
                  </dd>
                </div>
              )}
              {state.error?.message && (
                <div>
                  <dt>错误信息</dt>
                  <dd>{state.error.message}</dd>
                </div>
              )}
              {state.progress.message && (
                <div>
                  <dt>进度信息</dt>
                  <dd>{state.progress.message}</dd>
                </div>
              )}
            </dl>
          </details>
        )}
      </div>
    </section>
  );
}
