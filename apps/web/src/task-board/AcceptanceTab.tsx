/* eslint-disable react-hooks/set-state-in-effect -- task acceptance snapshot loads from server */
import { Fragment, useEffect, useId, useState } from "react";
import type {
  AcceptanceCriterionStatus,
  AcceptanceMethod,
  TaskAcceptanceCompletion,
  TaskAcceptanceCriterionRecord,
  TaskDecisionRequestRecord,
  TaskDecisionRequestStatus,
  TaskHandoffContent,
  TaskHandoffRecord,
  TaskRecord,
  TaskReviewer,
  TaskReviewRecord,
  TaskReviewVerdict,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { apiErrorMessage } from "../errorMessage";
import { formatBytes, formatDate } from "../format";
import { pillClass } from "../statusTone";
import { EmptyState, ErrorState, LoadingState } from "../ui";

const METHOD_LABELS: Record<AcceptanceMethod, string> = {
  file: "文件",
  process: "进程",
  command: "命令",
  screenshot: "截图",
  human: "人工",
  review: "评审",
};

const STATUS_LABELS: Record<AcceptanceCriterionStatus, string> = {
  pending: "待验证",
  passed: "已通过",
  failed: "未通过",
  waived: "已豁免",
};

const STATUS_TONES: Record<AcceptanceCriterionStatus, string> = {
  pending: "",
  passed: "ok",
  failed: "bad",
  waived: "warn",
};

const VERDICT_LABELS: Record<TaskReviewVerdict, string> = {
  accepted: "已接受",
  rejected: "已拒绝",
  needs_human: "需人工介入",
};

const VERDICT_TONES: Record<TaskReviewVerdict, string> = {
  accepted: "ok",
  rejected: "bad",
  needs_human: "warn",
};

const REVIEWER_LABELS: Record<TaskReviewer, string> = {
  router: "Router",
  human: "人工",
};

const DECISION_STATUS_LABELS: Record<TaskDecisionRequestStatus, string> = {
  pending: "待处理",
  approved: "已批准",
  rejected: "已拒绝",
};

const DECISION_STATUS_TONES: Record<TaskDecisionRequestStatus, string> = {
  pending: "warn",
  approved: "ok",
  rejected: "bad",
};

const DECISION_RESOLVER_LABELS: Record<"router" | "human", string> = {
  router: "Router",
  human: "人工",
};

const EVIDENCE_TYPE_LABELS: Record<string, string> = {
  file: "文件",
  process: "进程",
  screenshot: "截图",
};

type CompletionEvidenceItem = TaskAcceptanceCompletion["result"]["evidence"][number] & {
  name?: string;
};

/** File evidence shows its path; process evidence falls back to its name or PIDs. */
function describeEvidenceTarget(item: CompletionEvidenceItem): string {
  if (item.path) return item.path;
  if (item.name?.trim()) return item.name;
  if (item.pids && item.pids.length > 0) return `PID ${item.pids.join(", ")}`;
  return "—";
}

const HANDOFF_FIELDS: ReadonlyArray<{ key: keyof TaskHandoffContent; label: string }> = [
  { key: "done", label: "已完成" },
  { key: "left", label: "遗留" },
  { key: "where", label: "当前位置" },
  { key: "gotchas", label: "注意事项" },
  { key: "next", label: "下一步" },
];

/** Gaps are recorded as free-form JSON; show strings directly and readable object fields. */
function describeGap(gap: unknown, index: number): string {
  if (typeof gap === "string") return gap;
  if (gap !== null && typeof gap === "object") {
    const record = gap as Record<string, unknown>;
    for (const key of ["statement", "description", "message", "text", "summary"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  try {
    const serialized = JSON.stringify(gap);
    if (typeof serialized === "string" && serialized.length > 0) return serialized;
  } catch {
    // Fall through to the positional label for unserializable evidence values.
  }
  return `差距 ${index + 1}`;
}

interface AcceptanceSnapshot {
  criteria: TaskAcceptanceCriterionRecord[];
  completion: TaskAcceptanceCompletion | null;
  taskStatus: TaskRecord["status"] | null;
  reviews: TaskReviewRecord[];
  handoff: TaskHandoffRecord | null;
  decisions: TaskDecisionRequestRecord[];
}

export function AcceptanceTab({
  taskId,
  revision = 0,
}: {
  taskId: string;
  revision?: number;
}): React.JSX.Element {
  const notesId = useId();
  const [snapshot, setSnapshot] = useState<AcceptanceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [reviewNotes, setReviewNotes] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [criterionBusyId, setCriterionBusyId] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewSuccess, setReviewSuccess] = useState<string | null>(null);
  const [confirmReject, setConfirmReject] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      api.taskAcceptance(taskId),
      api.taskReviews(taskId),
      api.taskHandoff(taskId),
      api.taskDecisions(taskId),
    ])
      .then(([acceptance, reviews, handoff, decisions]) => {
        if (!active) return;
        setSnapshot({
          criteria: acceptance.criteria,
          completion: acceptance.completion,
          taskStatus: acceptance.taskStatus ?? null,
          reviews,
          handoff,
          decisions,
        });
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(apiErrorMessage(cause, "加载任务验收信息失败，请稍后重试。"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [taskId, revision, reloadNonce]);

  const retry = (): void => setReloadNonce((value) => value + 1);

  const resolveDecision = (decisionId: string, approve: boolean): void => {
    setResolvingId(decisionId);
    setDecisionError(null);
    api
      .resolveTaskDecision(taskId, decisionId, { approve })
      .then(() => {
        setReloadNonce((value) => value + 1);
      })
      .catch((cause: unknown) => {
        setDecisionError(apiErrorMessage(cause, "提交决策处理结果失败，请稍后重试。"));
      })
      .finally(() => {
        setResolvingId(null);
      });
  };

  const recordCriterion = (
    criterion: TaskAcceptanceCriterionRecord,
    status: "passed" | "waived",
  ): void => {
    setCriterionBusyId(criterion.id);
    setReviewError(null);
    setReviewSuccess(null);
    api
      .recordTaskAcceptanceResults(taskId, [
        {
          id: criterion.id,
          status,
          evidence: [status === "passed" ? "人工在验收页确认通过" : "人工在验收页确认豁免"],
        },
      ])
      .then(() => {
        setReloadNonce((value) => value + 1);
      })
      .catch((cause: unknown) => {
        setReviewError(apiErrorMessage(cause, "更新验收标准结果失败，请稍后重试。"));
      })
      .finally(() => {
        setCriterionBusyId(null);
      });
  };

  const submitHumanReview = (verdict: "accepted" | "rejected"): void => {
    if (reviewBusy) return;
    setReviewBusy(true);
    setReviewError(null);
    setReviewSuccess(null);
    const trimmedNotes = reviewNotes.trim();
    api
      .submitTaskReview(taskId, {
        verdict,
        ...(trimmedNotes ? { notes: trimmedNotes } : {}),
        ...(verdict === "rejected" && trimmedNotes ? { reworkInstruction: trimmedNotes } : {}),
      })
      .then((settlement) => {
        setReviewNotes("");
        setReviewSuccess(
          settlement.review.verdict === "accepted"
            ? "已人工验收通过，任务已完成。"
            : `已拒绝验收并安排返工（当前状态：${settlement.task.status}）。`,
        );
        setReloadNonce((value) => value + 1);
      })
      .catch((cause: unknown) => {
        setReviewError(apiErrorMessage(cause, "提交人工验收结论失败，请稍后重试。"));
      })
      .finally(() => {
        setReviewBusy(false);
        setConfirmReject(false);
      });
  };

  if (snapshot === null) {
    return loading ? (
      <LoadingState label="正在读取任务验收信息…" />
    ) : (
      <ErrorState
        title="任务验收信息没有加载完成"
        message={error ?? "加载任务验收信息失败，请稍后重试。"}
        onRetry={retry}
      />
    );
  }

  const criteria = snapshot.criteria;
  const completion = snapshot.completion;
  const latestReview = snapshot.reviews[0] ?? null;
  const handoff = snapshot.handoff;
  const decisions = [
    ...snapshot.decisions.filter((decision) => decision.status === "pending"),
    ...snapshot.decisions.filter((decision) => decision.status !== "pending"),
  ];
  const canHumanReview = snapshot.taskStatus === "awaiting_acceptance";
  const needsHumanDecision = canHumanReview && latestReview?.verdict === "needs_human";
  const completionUnreachable = Boolean(
    completion && (completion.result as { unreachable?: boolean } | null)?.unreachable === true,
  );

  return (
    <div className="acceptance-tab">
      {error ? <ErrorState title="部分验收信息刷新未完成" message={error} onRetry={retry} /> : null}
      {reviewSuccess ? (
        <p className="acceptance-notes" role="status">
          {reviewSuccess}
        </p>
      ) : null}

      {completion ? (
        <section className="tasks-subsection" aria-label="完成证据">
          <h3>
            {completion.result.offline ? "完成证据（离线 Worker 提交）" : "完成证据（在线提交）"}
          </h3>
          <div className="acceptance-review">
            <div className="acceptance-item-meta">
              <span className={pillClass(completion.result.verified ? "ok" : "bad")}>
                {completion.result.verified ? "已核验" : "未核验"}
              </span>
              <span className="pill">Worker：{completion.result.workerId}</span>
              <span className="xs muted">核验于 {formatDate(completion.result.verifiedAt)}</span>
            </div>
            {completionUnreachable ? (
              <p className="acceptance-notes">
                完成证据暂不可达，宿主正在退避重试核验；证据恢复前不能验收通过、拒绝或返工，任务保持待验收。
              </p>
            ) : null}
            <p className="acceptance-notes">{completion.summary.trim() || "—"}</p>
            {completion.result.detail?.trim() ? (
              <p className="acceptance-notes">{completion.result.detail}</p>
            ) : null}
            <div>
              <strong className="acceptance-label">证据</strong>
              {completion.result.evidence.length === 0 ? (
                <p className="muted small">没有上报证据。</p>
              ) : (
                <ul className="acceptance-list">
                  {completion.result.evidence.map((item, index) => (
                    <li className="acceptance-item" key={index}>
                      <div className="acceptance-item-head">
                        <span className="pill">{EVIDENCE_TYPE_LABELS[item.type] ?? item.type}</span>
                        <strong>{describeEvidenceTarget(item)}</strong>
                      </div>
                      <div className="acceptance-item-meta">
                        <span className={pillClass(item.verified ? "ok" : "bad")}>
                          {item.verified ? "通过" : "未通过"}
                        </span>
                        {item.sha256 ? (
                          <span className="xs muted">SHA-256：{item.sha256.slice(0, 12)}</span>
                        ) : null}
                        {typeof item.sizeBytes === "number" ? (
                          <span className="xs muted">大小：{formatBytes(item.sizeBytes)}</span>
                        ) : null}
                      </div>
                      {item.detail.trim() ? <p className="xs muted">{item.detail}</p> : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {completion.result.artifacts.length > 0 ? (
              <div>
                <strong className="acceptance-label">产物</strong>
                <ul className="acceptance-list">
                  {completion.result.artifacts.map((artifact, index) => (
                    <li className="acceptance-item" key={index}>
                      <div className="acceptance-item-head">
                        <strong>{artifact.name?.trim() || artifact.path}</strong>
                        <span className="pill">{formatBytes(artifact.sizeBytes)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="tasks-subsection" aria-label="验收标准">
        <h3>验收标准</h3>
        {criteria.length === 0 ? (
          <EmptyState title="暂无验收标准" description="该任务还没有登记验收标准。" />
        ) : (
          <ol className="acceptance-list">
            {criteria.map((criterion) => (
              <li className="acceptance-item" key={criterion.id}>
                <div className="acceptance-item-head">
                  <span className="pill">{criterion.ordinal}</span>
                  <strong>{criterion.statement}</strong>
                </div>
                <div className="acceptance-item-meta">
                  <span className="pill">方式：{METHOD_LABELS[criterion.method]}</span>
                  <span className={pillClass(STATUS_TONES[criterion.status])}>
                    {STATUS_LABELS[criterion.status]}
                  </span>
                  {criterion.required ? (
                    <span className="pill accent">必需</span>
                  ) : (
                    <span className="pill">可选</span>
                  )}
                  {criterion.verifiedAt ? (
                    <span className="xs muted">验证于 {formatDate(criterion.verifiedAt)}</span>
                  ) : null}
                </div>
                {canHumanReview ? (
                  <div className="acceptance-item-meta">
                    {criterion.status !== "passed" ? (
                      <button
                        type="button"
                        aria-label={`人工通过：${criterion.statement}`}
                        disabled={reviewBusy || criterionBusyId === criterion.id}
                        onClick={() => recordCriterion(criterion, "passed")}
                      >
                        人工通过
                      </button>
                    ) : null}
                    {criterion.status !== "waived" && criterion.method !== "human" ? (
                      <button
                        type="button"
                        aria-label={`人工豁免：${criterion.statement}`}
                        disabled={reviewBusy || criterionBusyId === criterion.id}
                        onClick={() => recordCriterion(criterion, "waived")}
                      >
                        豁免
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      {canHumanReview ? (
        <section className="tasks-subsection" aria-label="人工验收">
          <h3>人工验收</h3>
          <div className="acceptance-review">
            <div className="acceptance-item-meta">
              <span className={pillClass(needsHumanDecision ? "warn" : "")}>
                {needsHumanDecision ? "需本人裁决" : "待验收"}
              </span>
              <span className="xs muted">任务当前处于待验收状态</span>
            </div>
            <p className="acceptance-notes">
              {needsHumanDecision
                ? "Router 已将本次验收升级给本人拍板。请核对上方证据与验收标准，给出验收通过或拒绝返工结论；也可先逐条处理上面的标准结果。"
                : "Worker 提交完成不代表任务完成。本人可直接给出验收结论，或等待 Router 审查。"}
            </p>
            {completionUnreachable ? (
              <p className="acceptance-notes">
                证据暂不可达期间不可验收通过或拒绝返工；如必须调整，可取消任务或等待证据恢复。
              </p>
            ) : null}
            {reviewError ? <ErrorState title="人工验收未完成" message={reviewError} /> : null}
            <label className="acceptance-label" htmlFor={notesId}>
              验收备注 / 返工说明
            </label>
            <textarea
              id={notesId}
              rows={3}
              maxLength={2000}
              placeholder="填写验收依据；拒绝返工时写明具体修改要求（留空则按差距自动返工）"
              value={reviewNotes}
              disabled={reviewBusy}
              onChange={(event) => setReviewNotes(event.target.value)}
            />
            <div className="acceptance-item-meta">
              <button
                type="button"
                disabled={reviewBusy || completionUnreachable}
                onClick={() => submitHumanReview("accepted")}
              >
                {reviewBusy ? "提交中…" : "验收通过"}
              </button>
              {confirmReject ? (
                <>
                  <button
                    type="button"
                    className="danger sm"
                    disabled={reviewBusy || completionUnreachable}
                    onClick={() => submitHumanReview("rejected")}
                  >
                    确认拒绝并返工
                  </button>
                  <button
                    type="button"
                    className="ghost sm"
                    disabled={reviewBusy}
                    onClick={() => setConfirmReject(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={reviewBusy || completionUnreachable}
                  onClick={() => setConfirmReject(true)}
                >
                  拒绝并返工
                </button>
              )}
            </div>
          </div>
        </section>
      ) : null}

      <section className="tasks-subsection" aria-label="决策请求">
        <h3>决策请求</h3>
        {decisionError ? <ErrorState title="决策处理未完成" message={decisionError} /> : null}
        {decisions.length === 0 ? (
          <EmptyState
            title="暂无决策请求"
            description="Worker 请求高风险决策后会显示在这里，可在此批准或拒绝。"
          />
        ) : (
          <ul className="acceptance-list">
            {decisions.map((decision) => (
              <li className="acceptance-item" key={decision.id}>
                <div className="acceptance-item-head">
                  <strong>{decision.requestId}</strong>
                  <span className={pillClass(DECISION_STATUS_TONES[decision.status])}>
                    {DECISION_STATUS_LABELS[decision.status]}
                  </span>
                </div>
                <dl className="kv">
                  <dt>请求内容</dt>
                  <dd>{decision.what}</dd>
                  <dt>原因</dt>
                  <dd>{decision.why}</dd>
                  <dt>影响</dt>
                  <dd>{decision.impact}</dd>
                </dl>
                {decision.status === "pending" ? (
                  <div className="acceptance-item-meta">
                    <button
                      type="button"
                      disabled={resolvingId === decision.id}
                      onClick={() => resolveDecision(decision.id, true)}
                    >
                      批准
                    </button>
                    <button
                      type="button"
                      disabled={resolvingId === decision.id}
                      onClick={() => resolveDecision(decision.id, false)}
                    >
                      拒绝
                    </button>
                  </div>
                ) : (
                  <p className="xs muted">
                    {decision.resolvedBy
                      ? `处理方：${DECISION_RESOLVER_LABELS[decision.resolvedBy]} · `
                      : ""}
                    {decision.resolvedAt ? `处理于 ${formatDate(decision.resolvedAt)}` : "已处理"}
                    {decision.resolutionNote ? ` · 备注：${decision.resolutionNote}` : ""}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="tasks-subsection" aria-label="最近评审">
        <h3>最近评审</h3>
        {latestReview === null ? (
          <EmptyState
            title="暂无评审记录"
            description="评审完成后，最近一次的结论与差距会显示在这里。"
          />
        ) : (
          <div className="acceptance-review">
            <div className="acceptance-item-meta">
              <span className={pillClass(VERDICT_TONES[latestReview.verdict])}>
                {VERDICT_LABELS[latestReview.verdict]}
              </span>
              <span className="pill">{REVIEWER_LABELS[latestReview.reviewer]}</span>
              <span className="xs muted">{formatDate(latestReview.createdAt)}</span>
            </div>
            {latestReview.notes ? <p className="acceptance-notes">{latestReview.notes}</p> : null}
            {latestReview.gaps.length > 0 ? (
              <div>
                <strong className="acceptance-label">未满足的差距</strong>
                <ul className="acceptance-gaps">
                  {latestReview.gaps.map((gap, index) => (
                    <li key={index}>{describeGap(gap, index)}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="muted small">本次评审没有记录差距。</p>
            )}
          </div>
        )}
      </section>

      <section className="tasks-subsection" aria-label="最近交接">
        <h3>最近交接</h3>
        {handoff === null ? (
          <EmptyState
            title="暂无交接记录"
            description="Worker 交接任务时会记录已完成、遗留和下一步。"
          />
        ) : (
          <div className="acceptance-handoff">
            <dl className="kv">
              {HANDOFF_FIELDS.map((field) => (
                <Fragment key={field.key}>
                  <dt>{field.label}</dt>
                  <dd>{handoff.content[field.key].trim() || "—"}</dd>
                </Fragment>
              ))}
            </dl>
            <p className="xs muted">
              {handoff.workerId ? `交接 Worker：${handoff.workerId} · ` : ""}
              记录于 {formatDate(handoff.createdAt)}
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
