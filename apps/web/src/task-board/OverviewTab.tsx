import { useState } from "react";
import { AlertTriangle, Clock } from "lucide-react";
import { isWorkspaceTraceActionType } from "@agent-in-box/protocol";
import type {
  CuaApprovalRecord,
  HumanVerificationRecord,
  TaskDecisionRequestRecord,
  TaskDetail,
  TaskTraceView,
  WorkerRecord,
} from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { LoadingState } from "../ui";
import { ApprovalCard, PendingDecisionList, type ApprovalConfirmation } from "./PendingApprovals";
import { PriorityEditor } from "./PriorityEditor";
import { TaskStatusPill } from "./TaskStatusPill";
import { type RunAction, screenshotUrl } from "./taskBoardModel";
import {
  findSuitableWorkers,
  isPreQueueTaskStatus,
  type TaskWorkerProvisioningView,
} from "./workerProvisioningModel";

function OverviewApprovalCard({
  approval,
  busy,
  onApprove,
  onReject,
  onShowScreenshots,
}: {
  approval: CuaApprovalRecord;
  busy: boolean;
  onApprove(approvalId: string): void;
  onReject(approvalId: string, summary: string): void;
  onShowScreenshots(): void;
}): React.JSX.Element {
  const [confirming, setConfirming] = useState<ApprovalConfirmation | null>(null);
  return (
    <ApprovalCard
      approval={approval}
      busy={busy}
      confirming={confirming}
      onConfirm={setConfirming}
      onCancel={() => setConfirming(null)}
      onResolve={(approve) => {
        setConfirming(null);
        if (approve) onApprove(approval.id);
        else onReject(approval.id, approval.contextSummary);
      }}
      extraAction={
        !isWorkspaceTraceActionType(approval.actionType) ? (
          <button type="button" className="ghost sm" onClick={onShowScreenshots}>
            查看截图
          </button>
        ) : null
      }
    />
  );
}

export function OverviewTab({
  detail,
  trace,
  traceLoading,
  projectName,
  vmName,
  workerName,
  hasWorker,
  busy,
  pendingApproval,
  pendingVerification,
  pendingDecisions = [],
  pendingError = null,
  pendingLoading = false,
  provisioning = null,
  workers,
  onProject,
  onOpenVmConsole,
  onOpenWorker,
  onOpenConversation,
  onSelectTask,
  onApprove,
  onReject,
  onResolveHuman,
  onResolveDecision,
  onRetryPending,
  onRetryProvisioning,
  onRetryTask,
  onRequeue,
  onShowScreenshots,
  onAction,
}: {
  detail: TaskDetail;
  trace: TaskTraceView | null;
  traceLoading: boolean;
  projectName: string;
  vmName: string;
  workerName: string;
  hasWorker: boolean;
  busy: boolean;
  pendingApproval: CuaApprovalRecord | null;
  pendingVerification: HumanVerificationRecord | null;
  pendingDecisions?: readonly TaskDecisionRequestRecord[];
  pendingError?: string | null;
  pendingLoading?: boolean;
  provisioning?: TaskWorkerProvisioningView | null;
  workers?: readonly WorkerRecord[];
  onProject(): void;
  onOpenVmConsole(): void;
  onOpenWorker(): void;
  onOpenConversation(): void;
  onSelectTask(taskId: string): void;
  onApprove(approvalId: string): void;
  onReject(approvalId: string, summary: string): void;
  onResolveHuman(verificationId: string): void;
  onResolveDecision?(decisionId: string, approve: boolean, note?: string): void;
  onRetryPending?(): void;
  onRetryProvisioning?(): void;
  onRetryTask?(): void;
  onRequeue?(): void;
  onShowScreenshots(): void;
  onAction: RunAction;
}): React.JSX.Element {
  const task = detail.task;
  const approval =
    pendingApproval ?? trace?.approvals.find((item) => item.status === "pending") ?? null;
  const verification =
    pendingVerification ??
    trace?.humanVerifications.find((item) => item.status === "pending") ??
    null;
  const execution = trace?.execution ?? null;
  const preQueue = isPreQueueTaskStatus(task.status) && !task.assignedWorkerId;
  const suitableWorkers = findSuitableWorkers(workers, task);
  const showMissingWorkerCard =
    preQueue && !provisioning && workers !== undefined && suitableWorkers.length === 0;

  return (
    <>
      {approval ? (
        <OverviewApprovalCard
          key={approval.id}
          approval={approval}
          busy={busy}
          onApprove={onApprove}
          onReject={onReject}
          onShowScreenshots={onShowScreenshots}
        />
      ) : null}

      <PendingDecisionList decisions={pendingDecisions} busy={busy} onResolve={onResolveDecision} />

      {preQueue && provisioning ? (
        <div
          className={
            provisioning.state === "failed"
              ? "callout bad"
              : provisioning.state === "waiting_vm" || provisioning.state === "waiting_dependencies"
                ? "callout warn"
                : provisioning.state === "ready"
                  ? "callout ok"
                  : "callout"
          }
          role={provisioning.state === "failed" ? "alert" : "status"}
          data-testid="worker-provisioning-banner"
        >
          <strong>{provisioning.stage}</strong>
          <p>
            {provisioning.state === "failed"
              ? (provisioning.error ?? provisioning.message)
              : provisioning.message}
          </p>
          {provisioning.state === "failed" ? (
            <p className="small muted">
              任务仍在原队列中，没有丢失或重复创建；排除原因后可原地重试准备 Worker。
            </p>
          ) : null}
          <div className="flex wrap">
            {provisioning.state !== "ready" && onRetryProvisioning ? (
              <button
                type="button"
                className={provisioning.state === "failed" ? "primary sm" : "secondary sm"}
                disabled={busy}
                onClick={onRetryProvisioning}
              >
                {provisioning.state === "failed" ? "重试准备 Worker" : "重新检查 / 重试 Worker"}
              </button>
            ) : null}
            {provisioning.state === "waiting_vm" &&
            (provisioning.reason === "manual_vm_start" ||
              provisioning.reason === "manual_ssh_connect" ||
              provisioning.reason === "vm_starting") ? (
              <p className="small">
                <a className="link" href="#/vms">
                  {provisioning.reason === "manual_ssh_connect"
                    ? "前往执行目标页手动连接"
                    : "前往虚拟机页手动启动"}
                </a>
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {showMissingWorkerCard ? (
        <div className="callout warn" data-testid="missing-worker-banner">
          <strong>目标上没有可用 Worker</strong>
          <p>
            任务仍在排队，但该项目与目标虚拟机上没有运行中的 Worker。点击准备会自动恢复或新建受管
            Worker，复用现有会话时不会重复创建。
          </p>
          {onRetryProvisioning ? (
            <button
              type="button"
              className="primary sm"
              disabled={busy}
              onClick={onRetryProvisioning}
            >
              自动准备 Worker
            </button>
          ) : null}
        </div>
      ) : null}

      {task.status === "waiting_approval" && !approval ? (
        pendingError ? (
          <div className="callout bad" role="alert">
            <span className="c-ic" aria-hidden="true">
              <AlertTriangle />
            </span>
            <div>
              <strong>审批请求没有加载完成</strong>
              <p>{pendingError}</p>
              {onRetryPending ? (
                <button type="button" className="secondary sm" onClick={onRetryPending}>
                  重试
                </button>
              ) : null}
            </div>
          </div>
        ) : pendingLoading ? (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Clock />
            </span>
            <div>
              <strong>等待审批</strong>
              <p>审批请求正在同步，稍后会自动刷新。</p>
            </div>
          </div>
        ) : traceLoading ? (
          <LoadingState label="正在读取审批请求…" />
        ) : (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Clock />
            </span>
            <div>
              <strong>等待审批</strong>
              <p>尚未收到待处理的审批请求，新请求到达后会自动显示。</p>
            </div>
          </div>
        )
      ) : null}

      {task.status === "waiting_human" ? (
        verification ? (
          <div className="approve">
            <strong>需要你完成人工步骤</strong>
            <p>{verification.reason}</p>
            <a
              href={screenshotUrl(task.id, verification.screenshotId)}
              target="_blank"
              rel="noreferrer"
              title="打开验证截图"
            >
              <img
                className="verify-shot"
                src={screenshotUrl(task.id, verification.screenshotId)}
                alt="等待人工处理的虚拟机截图"
              />
            </a>
            <p className="small muted">
              二维码请用手机扫描截图；需要输入验证码或操作桌面时，请先打开实时控制台并「人工接管」。
            </p>
            <div className="flex wrap">
              <button type="button" className="secondary sm" onClick={onOpenVmConsole}>
                打开实时控制台
              </button>
              <button
                type="button"
                className="primary sm"
                disabled={busy}
                onClick={() => onResolveHuman(verification.id)}
              >
                人工已处理，恢复任务
              </button>
            </div>
          </div>
        ) : pendingError ? (
          <div className="callout bad" role="alert">
            <span className="c-ic" aria-hidden="true">
              <AlertTriangle />
            </span>
            <div>
              <strong>人工处理请求没有加载完成</strong>
              <p>{pendingError}</p>
              {onRetryPending ? (
                <button type="button" className="secondary sm" onClick={onRetryPending}>
                  重试
                </button>
              ) : null}
            </div>
          </div>
        ) : traceLoading ? (
          <LoadingState label="正在读取人工处理请求…" />
        ) : (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Clock />
            </span>
            <div>
              <strong>等待人工处理</strong>
              <p>请求详情正在同步，可以先打开实时控制台完成人工步骤。</p>
            </div>
            <button type="button" className="secondary sm" onClick={onOpenVmConsole}>
              打开控制台
            </button>
          </div>
        )
      ) : null}

      {task.latestSummary ? <p className="tasks-summary">{task.latestSummary}</p> : null}

      {task.errorMessage && task.status !== "waiting_human" ? (
        <div className="callout bad">
          <span className="c-ic" aria-hidden="true">
            <AlertTriangle />
          </span>
          <div>
            <strong>
              {task.status === "failed"
                ? "任务执行失败"
                : task.status === "blocked"
                  ? "任务执行受阻"
                  : "任务没有完成"}
            </strong>
            <p>{task.errorMessage}</p>
            {task.status === "failed" && onRetryTask ? (
              <button type="button" className="primary sm" disabled={busy} onClick={onRetryTask}>
                重试任务（自动准备 Worker）
              </button>
            ) : null}
            {task.status === "blocked" && onRequeue ? (
              <button type="button" className="primary sm" disabled={busy} onClick={onRequeue}>
                重新排队（自动准备 Worker）
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <dl className="kv">
        <dt>目标</dt>
        <dd>{task.objective}</dd>
        <dt>项目</dt>
        <dd>
          <button type="button" className="link-button" onClick={onProject}>
            {projectName}
          </button>
        </dd>
        <dt>虚拟机</dt>
        <dd>
          {vmName} ·{" "}
          <button type="button" className="link-button" onClick={onOpenVmConsole}>
            打开实时控制台
          </button>
        </dd>
        <dt>Worker</dt>
        <dd>
          {hasWorker ? (
            <>
              {workerName} ·{" "}
              <button type="button" className="link-button" onClick={onOpenWorker}>
                打开 Worker 会话
              </button>
            </>
          ) : preQueue && provisioning ? (
            <>
              {provisioning.state === "failed"
                ? "Worker 准备失败"
                : provisioning.state === "ready"
                  ? "Worker 已就绪"
                  : provisioning.state === "preparing"
                    ? "正在准备 Worker"
                    : "待目标就绪后准备 Worker"}
              {provisioning.workerId ? (
                <>
                  {" · "}
                  <button type="button" className="link-button" onClick={onOpenWorker}>
                    查看该 Worker 会话
                  </button>
                </>
              ) : null}
            </>
          ) : preQueue && workers !== undefined ? (
            suitableWorkers.length > 0 ? (
              "等待现有 Worker 认领"
            ) : (
              "暂无可用 Worker"
            )
          ) : (
            "等待认领"
          )}
        </dd>
        <dt>来源会话</dt>
        <dd>
          <button type="button" className="link-button" onClick={onOpenConversation}>
            打开项目会话
          </button>
        </dd>
        <dt>创建 / 更新</dt>
        <dd>
          {formatDate(task.createdAt)} / {formatDate(task.updatedAt)}
        </dd>
        <dt>开始 / 结束</dt>
        <dd>
          {task.startedAt ? formatDate(task.startedAt) : "—"} /{" "}
          {task.completedAt ? formatDate(task.completedAt) : "—"}
        </dd>
        <dt>优先级</dt>
        <dd>
          <PriorityEditor
            key={task.id + ":" + task.priority}
            task={task}
            busy={busy}
            onAction={onAction}
          />
        </dd>
        <dt>尝试次数</dt>
        <dd>
          {task.attemptCount} 次
          {task.queuePosition ? " · 队列第 " + task.queuePosition + " 位" : ""}
        </dd>
        {execution ? (
          <>
            <dt>执行步数</dt>
            <dd>
              {execution.stepCount} 步 · {execution.actionCount} 个动作
            </dd>
          </>
        ) : null}
      </dl>

      {detail.dependencies.length > 0 ? (
        <section className="tasks-subsection">
          <h3>依赖任务</h3>
          <ul className="tasks-dep-list">
            {detail.dependencies.map((dependency) => (
              <li key={dependency.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => onSelectTask(dependency.id)}
                >
                  {dependency.objective}
                </button>
                <TaskStatusPill status={dependency.status} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {task.result !== null ? (
        <section className="tasks-subsection">
          <h3>任务结果</h3>
          <pre className="tasks-json">{JSON.stringify(task.result, null, 2) ?? "—"}</pre>
        </section>
      ) : null}
    </>
  );
}
