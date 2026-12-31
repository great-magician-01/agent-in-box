import { Check, Clock, X } from "lucide-react";
import { isWorkspaceTraceActionType } from "@agent-in-box/protocol";
import type { TaskTraceView } from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { pillClass } from "../statusTone";
import { EmptyState, LoadingState } from "../ui";
import { WorkspaceActionDetails } from "./WorkspaceActionDetails";
import {
  ACTION_STATUS_LABELS,
  ACTION_TYPE_LABELS,
  APPROVAL_STATUS_LABELS,
  APPROVAL_TONES,
  EXECUTION_OUTCOME_LABELS,
  HUMAN_VERIFICATION_STATUS_LABELS,
  actionTimelineState,
  formatFeedTime,
} from "./taskBoardModel";

export function TraceTab({
  trace,
  traceLoading,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  trace: TaskTraceView | null;
  traceLoading: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder(): void;
}): React.JSX.Element {
  if (!trace) {
    return traceLoading ? (
      <LoadingState label="正在读取执行轨迹…" />
    ) : (
      <EmptyState
        title="还没有执行轨迹"
        description="任务被 Worker 认领后，执行动作会记录在这里。"
      />
    );
  }

  const execution = trace.execution;

  return (
    <>
      {hasOlder ? (
        <div className="tasks-pager">
          <button
            type="button"
            className="secondary sm"
            disabled={loadingOlder}
            aria-busy={loadingOlder}
            onClick={onLoadOlder}
          >
            {loadingOlder ? "正在加载更早的记录…" : "加载更早"}
          </button>
          <span className="xs muted">更早的记录会显示在列表顶部</span>
        </div>
      ) : null}

      {execution ? (
        <dl className="kv">
          <dt>执行窗口</dt>
          <dd>
            {formatDate(execution.startedAt)} → {formatDate(execution.deadlineAt)}
          </dd>
          <dt>步数 / 动作</dt>
          <dd>
            {execution.stepCount} / {execution.actionCount}
          </dd>
          <dt>无进展 / 重复</dt>
          <dd>
            {execution.noProgressStreak} / {execution.duplicateStreak}
          </dd>
          <dt>完成验证</dt>
          <dd>
            {execution.completionAttempts} 次尝试 ·{" "}
            {execution.outcome ? EXECUTION_OUTCOME_LABELS[execution.outcome] : "进行中"}
          </dd>
        </dl>
      ) : null}

      <section className="tasks-subsection">
        <h3>执行动作</h3>
        {trace.actions.length > 0 ? (
          <ol className="tl">
            {trace.actions.map((action) => {
              const stateClass = actionTimelineState(action.status);
              return (
                <li key={action.id} className={stateClass}>
                  <span className="t-dot" aria-hidden="true">
                    {action.status === "executed" ? (
                      <Check />
                    ) : action.status === "pending_approval" ? (
                      <Clock />
                    ) : (
                      <X />
                    )}
                  </span>
                  <div className="t-body">
                    <strong>{ACTION_TYPE_LABELS[action.type] ?? action.type}</strong>
                    <span>
                      {ACTION_STATUS_LABELS[action.status]}
                      {action.errorMessage ? " · " + action.errorMessage : ""}
                      {isWorkspaceTraceActionType(action.type) && action.durationMs !== null
                        ? ` · ${action.durationMs} ms`
                        : ""}
                    </span>
                    {isWorkspaceTraceActionType(action.type) ? (
                      <WorkspaceActionDetails action={action.action} result={action.result} />
                    ) : null}
                  </div>
                  <span className="t-time">{formatFeedTime(action.createdAt)}</span>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="muted small">还没有执行动作。</p>
        )}
      </section>

      {trace.approvals.length > 0 ? (
        <section className="tasks-subsection">
          <h3>审批记录</h3>
          <ul className="tasks-history">
            {trace.approvals.map((approval) => (
              <li key={approval.id}>
                <div>
                  <strong>{ACTION_TYPE_LABELS[approval.actionType] ?? approval.actionType}</strong>
                  <span className="muted small">{approval.contextSummary}</span>
                  {isWorkspaceTraceActionType(approval.actionType) ? (
                    <WorkspaceActionDetails action={approval.action} />
                  ) : null}
                  <span className="xs muted">{formatDate(approval.requestedAt)}</span>
                </div>
                <span className={pillClass(APPROVAL_TONES[approval.status])}>
                  {APPROVAL_STATUS_LABELS[approval.status]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {trace.humanVerifications.length > 0 ? (
        <section className="tasks-subsection">
          <h3>人工处理记录</h3>
          <ul className="tasks-history">
            {trace.humanVerifications.map((verification) => (
              <li key={verification.id}>
                <div>
                  <strong>人工处理</strong>
                  <span className="muted small">{verification.reason}</span>
                  <span className="xs muted">{formatDate(verification.requestedAt)}</span>
                </div>
                <span className={verification.status === "pending" ? "pill warn" : "pill"}>
                  {HUMAN_VERIFICATION_STATUS_LABELS[verification.status]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
