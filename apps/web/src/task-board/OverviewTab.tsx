import { AlertTriangle, Clock } from "lucide-react";
import { isWorkspaceTraceActionType } from "@agent-in-box/protocol";
import type {
  CuaApprovalRecord,
  HumanVerificationRecord,
  TaskDetail,
  TaskTraceView,
} from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { LoadingState } from "../ui";
import { PriorityEditor } from "./PriorityEditor";
import { TaskStatusPill } from "./TaskStatusPill";
import { WorkspaceActionDetails } from "./WorkspaceActionDetails";
import { ACTION_TYPE_LABELS, type RunAction, screenshotUrl } from "./taskBoardModel";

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
  onProject,
  onOpenVmConsole,
  onOpenWorker,
  onOpenConversation,
  onSelectTask,
  onApprove,
  onReject,
  onResolveHuman,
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
  onProject(): void;
  onOpenVmConsole(): void;
  onOpenWorker(): void;
  onOpenConversation(): void;
  onSelectTask(taskId: string): void;
  onApprove(approvalId: string): void;
  onReject(approvalId: string, summary: string): void;
  onResolveHuman(verificationId: string): void;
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

  return (
    <>
      {approval ? (
        <div className="approve">
          <strong>Worker 请求执行敏感操作</strong>
          <p>{approval.contextSummary}</p>
          {isWorkspaceTraceActionType(approval.actionType) ? (
            <WorkspaceActionDetails action={approval.action} />
          ) : null}
          <div className="flex wrap">
            <span className="pill warn">
              {ACTION_TYPE_LABELS[approval.actionType] ?? approval.actionType}
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="primary sm"
              disabled={busy}
              onClick={() => onApprove(approval.id)}
            >
              批准
            </button>
            <button
              type="button"
              className="danger sm"
              disabled={busy}
              onClick={() => onReject(approval.id, approval.contextSummary)}
            >
              拒绝
            </button>
            {!isWorkspaceTraceActionType(approval.actionType) ? (
              <button type="button" className="ghost sm" onClick={onShowScreenshots}>
                查看截图
              </button>
            ) : null}
          </div>
          <span className="xs muted">有效期至 {formatDate(approval.expiresAt)}</span>
        </div>
      ) : null}

      {task.status === "waiting_approval" && !approval ? (
        traceLoading ? (
          <LoadingState label="正在读取审批请求…" />
        ) : (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Clock />
            </span>
            <div>
              <strong>等待审批</strong>
              <p>审批请求正在同步，稍后会自动刷新。</p>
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
            <strong>任务没有完成</strong>
            <p>{task.errorMessage}</p>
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
