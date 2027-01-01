/* eslint-disable react-hooks/set-state-in-effect -- approval and decision lists load asynchronously from server */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  isWorkspaceTraceActionType,
  type CuaApprovalRecord,
  type TaskDecisionRequestRecord,
} from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "../api";
import { apiErrorMessage } from "../errorMessage";
import { formatDate } from "../format";
import { usePolling } from "../usePolling";
import { ACTION_TYPE_LABELS } from "./taskBoardModel";
import { WorkspaceActionDetails } from "./WorkspaceActionDetails";

function DecisionItem({
  decision,
  busy,
  onResolve,
}: {
  decision: TaskDecisionRequestRecord;
  busy: boolean;
  onResolve(decisionId: string, approve: boolean, note?: string): void;
}): React.JSX.Element {
  const [note, setNote] = useState("");
  return (
    <div className="callout warn" data-testid={"decision-request-" + decision.id}>
      <strong>Worker 请求决策确认</strong>
      <p>{decision.what}</p>
      <dl className="kv">
        <dt>原因</dt>
        <dd>{decision.why || "—"}</dd>
        <dt>影响</dt>
        <dd>{decision.impact || "—"}</dd>
      </dl>
      <label className="field">
        <span className="xs muted">处理备注（可选，会随决定回传给 Worker）</span>
        <input
          type="text"
          maxLength={2000}
          value={note}
          placeholder="例如：允许本次操作 / 请改用其他方案"
          onChange={(event) => setNote(event.target.value)}
          disabled={busy}
        />
      </label>
      <div className="flex wrap">
        <button
          type="button"
          className="primary sm"
          disabled={busy}
          aria-label={"批准决策：" + decision.what.slice(0, 40)}
          onClick={() => onResolve(decision.id, true, note.trim() || undefined)}
        >
          批准决策
        </button>
        <button
          type="button"
          className="danger sm"
          disabled={busy}
          aria-label={"拒绝决策：" + decision.what.slice(0, 40)}
          onClick={() => onResolve(decision.id, false, note.trim() || undefined)}
        >
          拒绝决策
        </button>
        <span className="xs muted">请求于 {formatDate(decision.createdAt)}</span>
      </div>
    </div>
  );
}

export function PendingDecisionList({
  decisions,
  busy,
  onResolve,
}: {
  decisions: readonly TaskDecisionRequestRecord[];
  busy: boolean;
  onResolve?: ((decisionId: string, approve: boolean, note?: string) => void) | undefined;
}): React.JSX.Element | null {
  if (decisions.length === 0 || !onResolve) return null;
  return (
    <div className="stack" data-testid="pending-decision-list">
      {decisions.map((decision) => (
        <DecisionItem key={decision.id} decision={decision} busy={busy} onResolve={onResolve} />
      ))}
    </div>
  );
}

/**
 * Self-contained approval + decision entry for a Worker task conversation.
 * Surfaces CUA / workspace approvals and decision requests for the Worker's
 * current task so operators can approve without leaving the session view.
 */
export function WorkerTaskApprovalsPanel({
  taskId,
  revision = 0,
  onChanged,
}: {
  taskId: string | null;
  revision?: number;
  onChanged?(): void;
}): React.JSX.Element | null {
  const [approvals, setApprovals] = useState<CuaApprovalRecord[]>([]);
  const [decisions, setDecisions] = useState<TaskDecisionRequestRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRejectId, setConfirmRejectId] = useState<string | null>(null);
  const requestRef = useRef(0);
  const onChangedRef = useRef(onChanged);
  const [prevTaskId, setPrevTaskId] = useState(taskId);
  if (prevTaskId !== taskId) {
    // React-endorsed state reset during render when the target task switches.
    setPrevTaskId(taskId);
    setConfirmRejectId(null);
    setApprovals([]);
    setDecisions([]);
    setError(null);
  }

  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const load = useCallback(async (): Promise<void> => {
    const request = ++requestRef.current;
    if (!taskId) return;
    try {
      const [nextApprovals, nextDecisions] = await Promise.all([
        api.approvals(taskId),
        api.taskDecisions(taskId),
      ]);
      if (request !== requestRef.current) return;
      setApprovals(nextApprovals.filter((item) => item.status === "pending"));
      setDecisions(nextDecisions.filter((item) => item.status === "pending"));
      setError(null);
    } catch (cause) {
      if (request !== requestRef.current) return;
      setError(apiErrorMessage(cause, "加载审批请求失败"));
    }
  }, [taskId]);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load, revision]);

  usePolling(() => load(), {
    intervalMs: 5000,
    enabled: Boolean(taskId),
  });

  useEffect(() => {
    if (!taskId) return;
    return subscribeTaskEvents(() => void load(), undefined, {
      topics: ["task", "worker"],
    });
  }, [load, taskId]);

  async function resolveApproval(id: string, approve: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (approve) await api.approveApproval(id, "Worker 会话批准");
      else await api.rejectApproval(id, "Worker 会话拒绝");
      await load();
      onChangedRef.current?.();
    } catch (cause) {
      setError(apiErrorMessage(cause, "处理审批失败，请稍后重试"));
    } finally {
      setBusy(false);
      setConfirmRejectId(null);
    }
  }

  async function resolveDecision(
    decisionId: string,
    approve: boolean,
    note?: string,
  ): Promise<void> {
    if (!taskId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.resolveTaskDecision(taskId, decisionId, {
        approve,
        ...(note ? { note } : {}),
      });
      await load();
      onChangedRef.current?.();
    } catch (cause) {
      setError(apiErrorMessage(cause, "处理决策失败，请稍后重试"));
    } finally {
      setBusy(false);
    }
  }

  if (!taskId) return null;
  if (approvals.length === 0 && decisions.length === 0 && !error) return null;

  return (
    <section className="worker-pending-approvals card" aria-label="待处理审批">
      <div className="card-b stack">
        <div className="flex wrap" style={{ alignItems: "center" }}>
          <strong>待处理审批</strong>
          {approvals.length + decisions.length > 0 ? (
            <span className="pill warn">{approvals.length + decisions.length}</span>
          ) : null}
        </div>
        {error ? (
          <p className="error-line small" role="alert">
            {error}
          </p>
        ) : null}
        {approvals.map((approval) => (
          <div className="approve" key={approval.id} data-testid={"cua-approval-" + approval.id}>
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
                onClick={() => void resolveApproval(approval.id, true)}
              >
                批准操作
              </button>
              {confirmRejectId === approval.id ? (
                <>
                  <button
                    type="button"
                    className="danger sm"
                    disabled={busy}
                    onClick={() => void resolveApproval(approval.id, false)}
                  >
                    确认拒绝
                  </button>
                  <button
                    type="button"
                    className="ghost sm"
                    disabled={busy}
                    onClick={() => setConfirmRejectId(null)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="danger sm"
                  disabled={busy}
                  onClick={() => setConfirmRejectId(approval.id)}
                >
                  拒绝操作
                </button>
              )}
            </div>
            <span className="xs muted">有效期至 {formatDate(approval.expiresAt)}</span>
          </div>
        ))}
        <PendingDecisionList
          decisions={decisions}
          busy={busy}
          onResolve={(id, approve, note) => void resolveDecision(id, approve, note)}
        />
      </div>
    </section>
  );
}
