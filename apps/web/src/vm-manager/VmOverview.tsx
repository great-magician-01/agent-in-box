import { lazy, Suspense } from "react";
import type { ResourceReport, VmInstanceView } from "@agent-in-box/protocol";
import { GUEST_HEALTH_LABELS, TASK_STATUS_LABELS, formatBytes, formatDate } from "../format";
import {
  diskPercentFor,
  guestHealthFor,
  powerLabelFor,
  taskStatusPillClass,
} from "../vm-manager.policy";
import { WORKER_STATUS_LABELS } from "./types";

// Kept in its own chunk so the VM detail bundle stays inside its budget.
const VmMemoryReserveSection = lazy(() =>
  import("./VmMemoryReserveSection").then((module) => ({
    default: module.VmMemoryReserveSection,
  })),
);

// Lazy chunk keeps retry controls out of the VmManager.js budgeted chunk.
const VmProvisioningRetry = lazy(() =>
  import("./VmProvisioningRetry").then((module) => ({
    default: module.VmProvisioningRetry,
  })),
);

export function VmOverview({
  view,
  supervisorAvailable,
  resources,
  onMemoryReserveSaved,
}: {
  view: VmInstanceView;
  supervisorAvailable: boolean;
  resources: ResourceReport | null;
  onMemoryReserveSaved?: ((next: VmInstanceView) => void) | undefined;
}): React.JSX.Element {
  if (view.vm.targetKind === "ssh") {
    return (
      <SshTargetOverview
        view={view}
        supervisorAvailable={supervisorAvailable}
        onMemoryReserveSaved={onMemoryReserveSaved}
      />
    );
  }
  const runtime = view.runtime;
  const health = guestHealthFor(view, supervisorAvailable);
  const diskPercent = diskPercentFor(view);
  const blocked = resources?.blockedAutoStarts.find((item) => item.vmId === view.vm.id);
  const schedulingText =
    view.scheduling.autoStartPolicy === "when_needed"
      ? view.scheduling.canAutoStart
        ? "有等待任务时会按软内存预算自动启动。"
        : view.scheduling.blockedReason
          ? `当前不会自动启动：${view.scheduling.blockedReason}`
          : "没有等待启动的任务。"
      : "仅手动启动；等待任务不会自动拉起虚拟机。";
  const idleSuspendText = view.scheduling.idleSuspendEnabled
    ? `空闲休眠：${
        view.scheduling.idleSuspendEligibleAt
          ? `最早 ${new Date(view.scheduling.idleSuspendEligibleAt).toLocaleString("zh-CN")}`
          : "已配置"
      }${
        view.scheduling.idleSuspendBlockers.length > 0
          ? `；当前阻塞：${view.scheduling.idleSuspendBlockers.join("、")}`
          : ""
      }。`
    : "空闲不休眠。";

  return (
    <div className="vm-stack">
      <section className="vm-section" aria-labelledby="vm-overview-facts">
        <h3 className="vm-section-title" id="vm-overview-facts">
          运行信息
        </h3>
        {diskPercent !== null && (
          <div className="vm-disk">
            <div className="vm-disk-head">
              <span>磁盘占用</span>
              <span className="num">
                {formatBytes(view.diskUsageBytes)} / {formatBytes(view.vm.diskBytes)} ·{" "}
                {diskPercent}%
              </span>
            </div>
            <div
              className="bar-track"
              role="progressbar"
              aria-label={`${view.vm.name} 磁盘占用`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={diskPercent}
            >
              <span className="bar-fill" style={{ width: `${diskPercent}%` }} />
            </div>
          </div>
        )}
        <dl className="kv vm-facts">
          <dt>版本</dt>
          <dd>{view.vm.edition === "server" ? "服务器版（无桌面）" : "桌面版"}</dd>
          <dt>电源状态</dt>
          <dd>{powerLabelFor(view, supervisorAvailable)}</dd>
          <dt>客户机健康</dt>
          <dd>{supervisorAvailable ? GUEST_HEALTH_LABELS[health] : "未知（服务未连接）"}</dd>
          <dt>初始化</dt>
          <dd>
            {view.vm.provisioning.state === "none"
              ? "未启用自动初始化"
              : view.vm.provisioning.state === "ready"
                ? view.vm.edition === "server"
                  ? "运行环境与 Agent 已就绪（无桌面）"
                  : "桌面、客户机 Agent 与 Worker 已就绪"
                : view.vm.provisioning.state === "failed"
                  ? "未完成（可在下方重试初始化）"
                  : (view.vm.provisioning.message ?? "初始化中")}
          </dd>
          <dt>绑定项目</dt>
          <dd>
            {view.boundProjects.length > 0 ? (
              <span className="vm-tags">
                {view.boundProjects.map((project) => (
                  <span className="vm-tag" key={project.id}>
                    {project.name}
                    {project.isPrimary ? " · 主" : ""}
                    {project.archivedAt ? " · 已归档" : ""}
                  </span>
                ))}
              </span>
            ) : (
              "未绑定项目"
            )}
          </dd>
          <dt>当前任务</dt>
          <dd>
            {view.currentTask
              ? `${view.currentTask.objective}（${TASK_STATUS_LABELS[view.currentTask.status]}）`
              : "无"}
          </dd>
          <dt>实际磁盘占用</dt>
          <dd>
            {formatBytes(view.diskUsageBytes)} / {formatBytes(view.vm.diskBytes)}
            {diskPercent !== null ? ` · ${diskPercent}%` : ""}
          </dd>
          <dt>存储根目录</dt>
          <dd>
            <code className="inline" title={view.vm.storageRoot}>
              {view.vm.storageRoot}
            </code>
          </dd>
          <dt>独立覆盖盘</dt>
          <dd>
            {runtime?.diskPath ? (
              <code className="inline" title={runtime.diskPath}>
                {runtime.diskPath}
              </code>
            ) : (
              "服务连接后显示"
            )}
          </dd>
          <dt>最后错误</dt>
          <dd className={runtime?.lastError ? "error-line" : undefined}>
            {supervisorAvailable
              ? runtime?.lastError || "无"
              : "虚拟机服务未连接，无法读取最新错误"}
          </dd>
        </dl>
        {view.vm.provisioning.state === "failed" && (
          <Suspense fallback={null}>
            <VmProvisioningRetry
              view={view}
              supervisorAvailable={supervisorAvailable}
              onUpdated={onMemoryReserveSaved}
            />
          </Suspense>
        )}
        {view.sharing.warning && (
          <div className="notice warn" role="status">
            {view.sharing.warning}
          </div>
        )}
      </section>

      <section className="vm-section" aria-labelledby="vm-overview-schedule">
        <h3 className="vm-section-title" id="vm-overview-schedule">
          调度与队列
        </h3>
        <p className="muted small">
          {schedulingText} {idleSuspendText}
        </p>
        {blocked && <p className="warning-line small">等待自动启动：{blocked.reason}</p>}
        {view.scheduling.warnings.map((warning) => (
          <p key={warning} className="warning-line small">
            {warning}
          </p>
        ))}
        <h4 className="vm-subhead">任务队列</h4>
        {view.queue.length > 0 ? (
          <>
            <ul className="vm-queue">
              {view.queue.slice(0, 8).map((item) => (
                <li key={item.taskId}>
                  <div className="vm-queue-main">
                    <strong>{item.projectName}</strong>
                    <p className="muted small">{item.objective}</p>
                  </div>
                  <div className="vm-queue-meta">
                    <span className={`pill ${taskStatusPillClass(item.status)}`}>
                      {TASK_STATUS_LABELS[item.status]}
                    </span>
                    {item.queuePosition !== null && (
                      <span className="pill">第 {item.queuePosition} 位</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {view.queue.length > 8 && (
              <p className="muted small">还有 {view.queue.length - 8} 个任务未显示。</p>
            )}
          </>
        ) : (
          <p className="muted small">当前没有排队或运行中的任务。</p>
        )}
        <h4 className="vm-subhead">活跃 Worker</h4>
        {view.activeWorkers.length > 0 ? (
          <ul className="vm-workers">
            {view.activeWorkers.map((worker) => (
              <li key={worker.workerId}>
                <div>
                  <strong>{worker.projectName}</strong>
                  <p className="muted small">
                    {WORKER_STATUS_LABELS[worker.status]}
                    {worker.currentTaskId ? " · 正在执行任务" : " · 空闲"}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">当前没有活跃 Worker。</p>
        )}
      </section>

      <Suspense fallback={null}>
        <VmMemoryReserveSection key={view.vm.id} view={view} onSaved={onMemoryReserveSaved} />
      </Suspense>
    </div>
  );
}

function SshTargetOverview({
  view,
  supervisorAvailable,
  onMemoryReserveSaved,
}: {
  view: VmInstanceView;
  supervisorAvailable: boolean;
  onMemoryReserveSaved?: ((next: VmInstanceView) => void) | undefined;
}): React.JSX.Element {
  const ssh = view.ssh;
  return (
    <div className="vm-stack">
      <section className="vm-section" aria-labelledby="ssh-overview-facts">
        <h3 className="vm-section-title" id="ssh-overview-facts">
          SSH 远程主机信息
        </h3>
        <dl className="kv vm-facts">
          <dt>目标类型</dt>
          <dd>
            <span className="pill accent">SSH 主机</span>
          </dd>
          <dt>连接状态</dt>
          <dd>{powerLabelFor(view, supervisorAvailable)}</dd>
          <dt>连接地址</dt>
          <dd>
            <code className="inline">
              {ssh ? `${ssh.username}@${ssh.host}:${ssh.port}` : view.vm.name}
            </code>
          </dd>
          <dt>连接档案</dt>
          <dd>{ssh?.profileName ?? "未绑定连接档案"}</dd>
          <dt>连接阶段</dt>
          <dd>{ssh?.connectionPhase ?? "—"}</dd>
          <dt>Worker RPC</dt>
          <dd>{ssh ? (ssh.workerRpcHealthy ? "已连接（健康）" : "未连接") : "—"}</dd>
          <dt>远端架构 / libc</dt>
          <dd>
            {ssh ? `${ssh.remoteArch ?? "未知架构"} / ${ssh.libc ?? "未知 libc"}` : "连接后显示"}
          </dd>
          <dt>远端 Shell</dt>
          <dd>{ssh?.shellPath ?? "—"}</dd>
          <dt>默认工作目录</dt>
          <dd>
            <code className="inline">{ssh?.defaultWorkspacePath ?? "远端默认目录"}</code>
          </dd>
          <dt>远端运行时目录</dt>
          <dd>
            <code className="inline">{ssh?.remoteRuntimeRoot ?? "尚未部署运行时"}</code>
          </dd>
          <dt>最近连接时间</dt>
          <dd>{ssh?.lastConnectedAt ? formatDate(ssh.lastConnectedAt) : "—"}</dd>
          <dt>绑定项目</dt>
          <dd>
            {view.boundProjects.length > 0 ? (
              <span className="vm-tags">
                {view.boundProjects.map((project) => (
                  <span className="vm-tag" key={project.id}>
                    {project.name}
                    {project.isPrimary ? " · 主" : ""}
                    {project.archivedAt ? " · 已归档" : ""}
                  </span>
                ))}
              </span>
            ) : (
              "未绑定项目"
            )}
          </dd>
          <dt>当前任务</dt>
          <dd>
            {view.currentTask
              ? `${view.currentTask.objective}（${TASK_STATUS_LABELS[view.currentTask.status]}）`
              : "无"}
          </dd>
          <dt>最后错误</dt>
          <dd className={ssh?.lastError ? "error-line" : undefined}>{ssh?.lastError ?? "无"}</dd>
        </dl>
        {view.sharing.warning && (
          <div className="notice warn" role="status">
            {view.sharing.warning}
          </div>
        )}
      </section>

      <section className="vm-section" aria-labelledby="ssh-overview-schedule">
        <h3 className="vm-section-title" id="ssh-overview-schedule">
          能力与队列
        </h3>
        <p className="muted small">
          SSH 主机通过出站 SSH 连接执行远端命令与文件操作；不占用本机虚拟机内存预算，也不支持桌面
          CUA、休眠、整机快照或本地镜像回滚。交互终端需手动接管。
        </p>
        <h4 className="vm-subhead">活跃 Worker</h4>
        {view.activeWorkers.length > 0 ? (
          <ul className="vm-workers">
            {view.activeWorkers.map((worker) => (
              <li key={worker.workerId}>
                <div>
                  <strong>{worker.projectName}</strong>
                  <p className="muted small">
                    {WORKER_STATUS_LABELS[worker.status]}
                    {worker.currentTaskId ? " · 正在执行任务" : " · 空闲"}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">当前没有活跃 Worker。</p>
        )}
      </section>

      <Suspense fallback={null}>
        <VmMemoryReserveSection key={view.vm.id} view={view} onSaved={onMemoryReserveSaved} />
      </Suspense>
    </div>
  );
}
