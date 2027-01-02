import { useState } from "react";
import type { ResourceReport, VmInstanceView } from "@agent-in-box/protocol";
import { AlertTriangle, CheckCircle2, Monitor, RefreshCw, Sparkles } from "lucide-react";
import { desktopBridge } from "../desktop";
import { errorMessage } from "../errorMessage";
import { formatBytes } from "../format";
import { RESOURCE_PRESSURE_LABELS, type QuickStartState } from "./types";

/** Zero bytes reads better as a plain 0 than "0 B" in the resource summary. */
function formatMemory(bytes: number): string {
  return bytes === 0 ? "0" : formatBytes(bytes);
}

export function VmResourceBar({
  resources,
  resourcesError,
  retryResources,
}: {
  resources: ResourceReport | null;
  resourcesError: string | null;
  retryResources(): Promise<void>;
}): React.JSX.Element | null {
  return resourcesError ? (
    <div className="vm-resbar" role="alert">
      <span className="vm-resbar-warn">
        <AlertTriangle aria-hidden="true" />
        暂时无法读取资源摘要，请确认本地服务正在运行后重试。
      </span>
      <span className="spacer" />
      <button type="button" className="secondary sm" onClick={() => void retryResources()}>
        重试
      </button>
    </div>
  ) : resources ? (
    <div className="vm-resbar" role="status" aria-label="资源调度摘要">
      <span className="rb-item">
        内存预算{" "}
        <b>
          {formatMemory(resources.allocatedMemoryBytes)} /{" "}
          {formatMemory(resources.effectiveBudgetBytes)}
        </b>
      </span>
      <span className="rb-sep" aria-hidden="true" />
      <span className="rb-item">
        宿主可用 <b>{formatMemory(resources.freeMemoryBytes)}</b>
      </span>
      <span className="rb-sep" aria-hidden="true" />
      <span className="rb-item">
        运行 <b>{resources.runningVmCount}</b> · 休眠 <b>{resources.suspendedVmCount}</b> · 排队{" "}
        <b>{resources.queuedTaskCount}</b>
      </span>
      <span className="rb-sep" aria-hidden="true" />
      <span className="rb-item">
        {resources.autoStartPolicy === "when_needed" ? "有任务时自动启动" : "仅手动启动"} ·{" "}
        {resources.idleSuspendEnabled
          ? `空闲 ${Math.round(resources.idleSuspendTimeoutMs / 60_000)} 分钟休眠`
          : "空闲不休眠"}
      </span>
      {resources.waitingResourceTaskCount > 0 && (
        <span className="rb-item">
          等待资源 <b>{resources.waitingResourceTaskCount}</b>
        </span>
      )}
      {resources.pressure !== "ok" && (
        <span className="vm-resbar-warn">
          <AlertTriangle aria-hidden="true" />
          宿主内存压力{RESOURCE_PRESSURE_LABELS[resources.pressure]}
          ；系统不会停止有任务的虚拟机，请调整预算或结束任务
        </span>
      )}
      <span className="spacer" />
      <span className="muted xs">
        策略在{" "}
        <a className="link" href="#/settings/runtime">
          设置 → 运行环境
        </a>{" "}
        调整
      </span>
    </div>
  ) : null;
}

export function VmQuickStartBanner({
  quickStart,
  quickVm,
  quickConsoleAllowed,
  supervisorAvailable,
  retryQuickStart,
  cancelQuickStart,
  quickCancelBusy = false,
  showConsole,
}: {
  quickStart: QuickStartState;
  quickVm: VmInstanceView | null;
  quickConsoleAllowed: boolean;
  supervisorAvailable: boolean;
  retryQuickStart(): void;
  cancelQuickStart(): void;
  quickCancelBusy?: boolean;
  showConsole(view: VmInstanceView): void;
}): React.JSX.Element {
  const quickActive = quickStart.stage !== "ready" && quickStart.stage !== "failed";
  const quickTone =
    quickStart.stage === "ready" ? "ok" : quickStart.stage === "failed" ? "bad" : "";
  const QuickIcon =
    quickStart.stage === "ready"
      ? CheckCircle2
      : quickStart.stage === "failed"
        ? AlertTriangle
        : Sparkles;
  const quickTitle =
    quickStart.stage === "ready"
      ? "Linux 工作环境已就绪"
      : quickStart.stage === "failed"
        ? "Linux 工作环境准备未完成"
        : "正在准备 Linux 工作环境";
  return (
    <div
      className={`callout vm-quick ${quickTone}`}
      role={quickStart.stage === "failed" ? "alert" : "status"}
    >
      <span className="c-ic" aria-hidden="true">
        <QuickIcon />
      </span>
      <div className="vm-quick-text">
        <strong>{quickTitle}</strong>
        <p>{quickStart.message}</p>
      </div>
      {(quickVm || quickStart.stage === "failed" || quickActive) && (
        <div className="vm-quick-actions">
          {quickActive && (
            <button
              type="button"
              className="secondary sm"
              onClick={cancelQuickStart}
              disabled={quickCancelBusy}
              aria-busy={quickCancelBusy}
            >
              {quickCancelBusy ? "正在取消…" : "取消准备"}
            </button>
          )}
          {quickStart.stage === "failed" && (
            <button
              type="button"
              className="secondary sm"
              onClick={retryQuickStart}
              disabled={!supervisorAvailable}
            >
              <RefreshCw aria-hidden="true" />
              {quickStart.vmId ? "重试初始化" : "重试创建"}
            </button>
          )}
          {quickVm && quickVm.vm.edition !== "server" && (
            <button
              type="button"
              className="secondary sm"
              onClick={() => showConsole(quickVm)}
              disabled={!quickConsoleAllowed}
              title={quickConsoleAllowed ? undefined : "虚拟机运行后才能打开控制台"}
            >
              <Monitor aria-hidden="true" />
              打开控制台
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function VmSupervisorBanner({
  supervisorMessage,
  refreshAll,
  refreshing,
  hasLocalVms = true,
}: {
  supervisorMessage: string | null;
  refreshAll(): Promise<void>;
  refreshing: boolean;
  hasLocalVms?: boolean;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reconnect(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const bridge = desktopBridge();
      if (bridge) {
        const status = await bridge.vm.status();
        if (status.qemu.state === "missing" || status.qemu.state === "invalid") {
          await refreshAll();
          setError(
            "QEMU 尚未安装或所选目录无效，重启运行组件无法生效；请先前往运行环境设置安装或选择 QEMU。",
          );
          return;
        }
        const next = await bridge.vm.restartSupervisor();
        await refreshAll();
        if (next.state !== "running") {
          setError(
            next.message ||
              next.lastError ||
              "运行组件重启后仍未进入运行状态，请前往运行环境设置排查。",
          );
        }
        return;
      }
      await refreshAll();
    } catch (cause) {
      setError(`重新连接未完成：${errorMessage(cause)}`);
      void refreshAll();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="callout warn vm-supervisor" role="alert">
      <span className="c-ic" aria-hidden="true">
        <AlertTriangle />
      </span>
      <div>
        <strong>
          {hasLocalVms
            ? "虚拟机运行服务尚未连接"
            : "本机虚拟机运行服务尚未连接（不影响 SSH 远程主机）"}
        </strong>
        <p>
          {hasLocalVms
            ? "启动、停止和控制台暂时不可用。下方显示最后已知状态，现有磁盘与项目数据不会被删除。可点击下方「重新连接」尝试重启本机运行组件。"
            : "下方 SSH 远程主机由独立通道连接，状态不受本机虚拟机服务影响；只有使用本机虚拟机时才需要处理本提示。"}
        </p>
        {error && (
          <p className="error-line small" role="status">
            {error}
          </p>
        )}
        {supervisorMessage && (
          <details className="vm-tech">
            <summary>技术详情</summary>
            <code>{supervisorMessage}</code>
          </details>
        )}
      </div>
      <div className="vm-quick-actions">
        <button
          type="button"
          className="secondary sm"
          onClick={() => void reconnect()}
          disabled={busy || refreshing}
        >
          {busy ? "正在连接…" : "重新连接"}
        </button>
        <button
          type="button"
          className="secondary sm"
          onClick={() => {
            window.location.hash = "#/settings/runtime";
          }}
        >
          运行环境设置
        </button>
      </div>
    </div>
  );
}
