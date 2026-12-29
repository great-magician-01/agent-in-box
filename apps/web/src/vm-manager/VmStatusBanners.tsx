import type { ResourceReport, VmInstanceView } from "@agent-in-box/protocol";
import { AlertTriangle, CheckCircle2, Monitor, RefreshCw, Sparkles } from "lucide-react";
import { formatBytes } from "../format";
import { RESOURCE_PRESSURE_LABELS, type QuickStartState } from "./types";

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
          {formatBytes(resources.allocatedMemoryBytes)} /{" "}
          {formatBytes(resources.effectiveBudgetBytes)}
        </b>
      </span>
      <span className="rb-sep" aria-hidden="true" />
      <span className="rb-item">
        宿主可用 <b>{formatBytes(resources.freeMemoryBytes)}</b>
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
      <span className="muted xs">策略在「设置 → 资源策略」调整</span>
    </div>
  ) : null;
}

export function VmQuickStartBanner({
  quickStart,
  quickVm,
  quickConsoleAllowed,
  supervisorAvailable,
  triggerQuickCreate,
  showConsole,
}: {
  quickStart: QuickStartState;
  quickVm: VmInstanceView | null;
  quickConsoleAllowed: boolean;
  supervisorAvailable: boolean;
  triggerQuickCreate(): void;
  showConsole(view: VmInstanceView): void;
}): React.JSX.Element {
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
      ? "Linux 工作虚拟机已就绪"
      : quickStart.stage === "failed"
        ? "Linux 工作虚拟机准备失败"
        : "正在准备 Linux 工作虚拟机";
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
      {(quickVm || quickStart.stage === "failed") && (
        <div className="vm-quick-actions">
          {quickStart.stage === "failed" && (
            <button
              type="button"
              className="secondary sm"
              onClick={triggerQuickCreate}
              disabled={!supervisorAvailable}
            >
              <RefreshCw aria-hidden="true" />
              重试创建
            </button>
          )}
          {quickVm && (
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
}: {
  supervisorMessage: string | null;
  refreshAll(): Promise<void>;
  refreshing: boolean;
}): React.JSX.Element {
  return (
    <div className="callout warn vm-supervisor" role="alert">
      <span className="c-ic" aria-hidden="true">
        <AlertTriangle />
      </span>
      <div>
        <strong>虚拟机服务尚未连接</strong>
        <p>启动、停止和控制台暂时不可用。下方显示最后已知状态，现有磁盘与项目数据不会被删除。</p>
        {supervisorMessage && (
          <details className="vm-tech">
            <summary>技术详情</summary>
            <code>{supervisorMessage}</code>
          </details>
        )}
      </div>
      <button
        type="button"
        className="secondary sm"
        onClick={() => void refreshAll()}
        disabled={refreshing}
      >
        重新连接
      </button>
    </div>
  );
}
