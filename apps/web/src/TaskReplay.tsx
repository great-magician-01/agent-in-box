/* eslint-disable react-hooks/set-state-in-effect -- replay loads as a read-only server snapshot */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Check,
  Clock,
  FileText,
  Image as ImageIcon,
  MessageSquare,
  Monitor,
} from "lucide-react";
import {
  isWorkspaceTraceActionType,
  type CuaActionStatus,
  type CuaApprovalStatus,
  type CuaScreenshotKind,
  type ReplayApprovalRecord,
  type ReplaySensitiveScan,
  type ReplayTimelineEntry,
  type TaskReplayView,
  type TraceActionType,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { formatBytes, formatDate } from "./format";
import { EmptyState, ErrorState, LoadingState } from "./ui";
import { useModalFocus } from "./useModalFocus";
import { WorkspaceActionDetails } from "./task-board/WorkspaceActionDetails";

const ACTION_TYPE_LABELS: Record<TraceActionType, string> = {
  screenshot: "截图",
  click: "点击",
  move: "移动",
  scroll: "滚动",
  type_text: "输入文本",
  keypress: "按键",
  drag: "拖拽",
  wait: "等待",
  bash: "远程命令",
  write: "写入远程文件",
  edit: "编辑远程文件",
  push_file: "上传远程文件",
};

const ACTION_STATUS_LABELS: Record<CuaActionStatus, string> = {
  pending_approval: "等待审批",
  executed: "已执行",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
  failed: "失败",
  blocked: "已阻塞",
};

const APPROVAL_STATUS_LABELS: Record<CuaApprovalStatus, string> = {
  pending: "等待审批",
  approved: "已批准",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
};

const SCREENSHOT_KIND_LABELS: Record<CuaScreenshotKind, string> = {
  observation: "观察",
  before: "操作前",
  after: "操作后",
  completion: "完成证据",
};

const MESSAGE_MODE_LABELS: Record<string, string> = {
  prompt: "任务提示",
  steer: "引导",
  follow_up: "追问",
  event: "事件",
};

const KIND_LABELS: Record<ReplayTimelineEntry["kind"], string> = {
  screenshot: "截图",
  action: "动作",
  approval: "审批",
  message: "Worker 消息",
  artifact: "产物",
};

const SEVERITY_LABELS: Record<string, string> = { high: "高", medium: "中", low: "低" };

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function screenshotUrl(taskId: string, screenshotId: string): string {
  return (
    "/api/v1/tasks/" +
    encodeURIComponent(taskId) +
    "/screenshots/" +
    encodeURIComponent(screenshotId)
  );
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function ReplayFrame({
  taskId,
  screenshotId,
  label,
  dimensions,
  emptyText,
}: {
  taskId: string;
  screenshotId: string | null;
  label: string;
  dimensions?: string | undefined;
  emptyText: string;
}): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  return (
    <figure className="replay-frame">
      <figcaption>
        <span>{label}</span>
        {dimensions ? <span className="replay-frame-dims">{dimensions}</span> : null}
      </figcaption>
      {!screenshotId ? (
        <div className="replay-placeholder">{emptyText}</div>
      ) : failed ? (
        <div className="replay-placeholder">截图文件缺失或无法读取</div>
      ) : (
        <a
          href={screenshotUrl(taskId, screenshotId)}
          target="_blank"
          rel="noreferrer"
          title="在新窗口查看原图"
        >
          <img
            src={screenshotUrl(taskId, screenshotId)}
            alt={label}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        </a>
      )}
    </figure>
  );
}

function JsonBlock({ title, value }: { title: string; value: unknown }): React.JSX.Element {
  return (
    <div className="replay-json-col">
      <h4>{title}</h4>
      <pre className="replay-json">{JSON.stringify(value ?? null, null, 2)}</pre>
    </div>
  );
}

function ApprovalCard({ approval }: { approval: ReplayApprovalRecord }): React.JSX.Element {
  return (
    <section className="replay-approval-card" aria-label="审批证据">
      <h4>审批证据 · {APPROVAL_STATUS_LABELS[approval.status] ?? approval.status}</h4>
      <dl className="kv replay-kv">
        <dt>审批 ID</dt>
        <dd>
          <code>{approval.id}</code>
        </dd>
        <dt>上下文摘要</dt>
        <dd>{approval.contextSummary}</dd>
        <dt>请求 / 过期</dt>
        <dd>
          {formatDate(approval.requestedAt)} → {formatDate(approval.expiresAt)}
        </dd>
        <dt>处理时间</dt>
        <dd>{approval.resolvedAt ? formatDate(approval.resolvedAt) : "尚未处理"}</dd>
        <dt>处理人</dt>
        <dd>{approval.resolvedBy ?? "—"}</dd>
        <dt>处理备注</dt>
        <dd>{approval.resolutionNote ?? "—"}</dd>
      </dl>
      <JsonBlock title="审批时保存的动作参数" value={approval.action} />
    </section>
  );
}

function timelineTitle(entry: ReplayTimelineEntry, replay: TaskReplayView): string {
  switch (entry.kind) {
    case "screenshot":
      return SCREENSHOT_KIND_LABELS[entry.screenshotKind] + "截图";
    case "action":
      return (
        (ACTION_TYPE_LABELS[entry.actionType] ?? entry.actionType) +
        " · " +
        (ACTION_STATUS_LABELS[entry.status] ?? entry.status)
      );
    case "approval":
      return (
        "审批 · " +
        (ACTION_TYPE_LABELS[entry.actionType] ?? entry.actionType) +
        " · " +
        (APPROVAL_STATUS_LABELS[entry.status] ?? entry.status)
      );
    case "message":
      return (
        "Worker 消息 · " +
        (entry.role === "assistant" ? "助手" : "用户") +
        " · " +
        (MESSAGE_MODE_LABELS[entry.mode] ?? entry.mode)
      );
    case "artifact": {
      const artifact = replay.artifacts.find((item) => item.id === entry.artifactId);
      return "产物 · " + (artifact?.name ?? entry.artifactId);
    }
  }
}

function kindIcon(entry: ReplayTimelineEntry): React.JSX.Element {
  switch (entry.kind) {
    case "screenshot":
      return <ImageIcon aria-hidden="true" />;
    case "action":
      return <Monitor aria-hidden="true" />;
    case "approval":
      return entry.status === "pending" ? (
        <Clock aria-hidden="true" />
      ) : (
        <Check aria-hidden="true" />
      );
    case "message":
      return <MessageSquare aria-hidden="true" />;
    case "artifact":
      return <FileText aria-hidden="true" />;
  }
}

export function TaskReplay({ taskId }: { taskId: string }): React.JSX.Element {
  const [replay, setReplay] = useState<TaskReplayView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [stepIndex, setStepIndex] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [scan, setScan] = useState<ReplaySensitiveScan | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState<"redacted" | "raw" | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const scanRequest = useRef(0);
  const busyRef = useRef(false);
  const dialogId = useId();
  const titleId = dialogId + "-title";
  const timelineRef = useRef<HTMLOListElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setReplay(null);
    setLoading(true);
    setLoadError(null);
    setStepIndex(0);
    api
      .taskReplay(taskId, { signal: controller.signal })
      .then((next) => {
        if (controller.signal.aborted) return;
        setReplay(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(errorMessage(cause, "加载回放失败，请稍后重试。"));
        setLoading(false);
      });
    return () => controller.abort();
  }, [taskId, reloadToken]);

  useEffect(() => {
    busyRef.current = exportBusy !== null;
  }, [exportBusy]);

  const maps = useMemo(() => {
    if (!replay) return null;
    return {
      actions: new Map(replay.actions.map((item) => [item.id, item])),
      approvals: new Map(replay.approvals.map((item) => [item.id, item])),
      screenshots: new Map(replay.screenshots.map((item) => [item.id, item])),
      messages: new Map(replay.messages.map((item) => [item.id, item])),
      artifacts: new Map(replay.artifacts.map((item) => [item.id, item])),
    };
  }, [replay]);

  const steps = replay?.timeline ?? [];
  const safeStepIndex = steps.length === 0 ? 0 : Math.min(stepIndex, steps.length - 1);
  const currentEntry = steps[safeStepIndex] ?? null;

  const goToStep = useCallback(
    (next: number) => {
      setStepIndex(Math.max(0, Math.min(steps.length - 1, next)));
    },
    [steps.length],
  );

  useEffect(() => {
    if (!replay || exportOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      // Only step when focus is inside this replay or on the document body, so
      // arrow keys in other panels are never hijacked while this tab is mounted.
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && !rootRef.current?.contains(active)) return;
      const length = replay.timeline.length;
      if (length === 0) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setStepIndex((current) => Math.max(0, Math.min(length - 1, current - 1)));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setStepIndex((current) => Math.min(length - 1, current + 1));
      } else if (event.key === "Home") {
        event.preventDefault();
        setStepIndex(0);
      } else if (event.key === "End") {
        event.preventDefault();
        setStepIndex(length - 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [replay, exportOpen]);

  useEffect(() => {
    if (!currentEntry || !timelineRef.current) return;
    const list = timelineRef.current;
    const active = list.querySelector<HTMLElement>('[aria-current="step"]');
    if (!active) return;
    const itemRect = active.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    // Scroll only the timeline list, never the outer detail panel or page away
    // from the before/after viewer the user is stepping through.
    if (itemRect.height === 0 || listRect.height === 0) return;
    if (itemRect.top < listRect.top) list.scrollTop += itemRect.top - listRect.top;
    else if (itemRect.bottom > listRect.bottom) {
      list.scrollTop += itemRect.bottom - listRect.bottom;
    }
  }, [currentEntry]);

  const closeExportDialog = useCallback(() => {
    if (busyRef.current) return;
    scanRequest.current += 1;
    setExportOpen(false);
  }, []);
  const dialogRef = useModalFocus<HTMLDivElement>(exportOpen, closeExportDialog);

  function openExportDialog(): void {
    const request = ++scanRequest.current;
    setExportNotice(null);
    setExportError(null);
    setAcknowledged(false);
    setScan(null);
    setScanError(null);
    setScanLoading(true);
    setExportOpen(true);
    api
      .taskReplayExportPreflight(taskId)
      .then((result) => {
        if (request !== scanRequest.current) return;
        setScan(result);
        setScanLoading(false);
      })
      .catch((cause: unknown) => {
        if (request !== scanRequest.current) return;
        setScanError(errorMessage(cause, "敏感信息检查失败，请稍后重试。"));
        setScanLoading(false);
      });
  }

  async function runExport(mode: "redacted" | "raw"): Promise<void> {
    if (!scan || exportBusy !== null) return;
    if (mode === "raw" && (scan.summary.total === 0 || !acknowledged)) return;
    setExportBusy(mode);
    setExportError(null);
    try {
      const result = await api.exportTaskReplay(
        taskId,
        mode === "raw" ? { mode: "raw", acknowledgeFindings: true } : { mode: "redacted" },
      );
      triggerDownload(result.blob, result.filename);
      scanRequest.current += 1;
      setExportOpen(false);
      setExportNotice(
        "已下载离线回放包 " +
          result.filename +
          "（replay.html / replay.json / artifact-manifest.json）。",
      );
    } catch (cause) {
      setExportError(errorMessage(cause, "导出失败，请稍后重试。"));
    } finally {
      if (busyRef.current) busyRef.current = false;
      setExportBusy(null);
    }
  }

  if (loading) {
    return <LoadingState label="正在读取只读回放…" />;
  }
  if (loadError) {
    return (
      <ErrorState
        message={loadError}
        onRetry={() => setReloadToken((value) => value + 1)}
        retryLabel="重新加载"
      />
    );
  }
  if (!replay || !maps) {
    return (
      <EmptyState
        title="还没有可回放的记录"
        description="任务产生截图、动作、审批、Worker 消息或产物后，会按时间顺序出现在这里。"
      />
    );
  }

  const currentApproval =
    currentEntry?.kind === "approval" ? maps.approvals.get(currentEntry.approvalId) : undefined;
  const currentAction =
    currentEntry?.kind === "action" ? maps.actions.get(currentEntry.actionId) : undefined;
  const currentScreenshot =
    currentEntry?.kind === "screenshot"
      ? maps.screenshots.get(currentEntry.screenshotId)
      : undefined;
  const currentMessage =
    currentEntry?.kind === "message" ? maps.messages.get(currentEntry.messageId) : undefined;
  const currentArtifact =
    currentEntry?.kind === "artifact" ? maps.artifacts.get(currentEntry.artifactId) : undefined;
  const linkedApproval = currentAction?.approvalId
    ? maps.approvals.get(currentAction.approvalId)
    : undefined;
  const approvalAction = currentApproval ? maps.actions.get(currentApproval.actionId) : undefined;
  const scanFindings = scan?.findings ?? [];
  const hasFindings = scan !== null && scan.summary.total > 0;
  // The task page uses CSS container containment and the detail pane is a masked
  // scroll area, either of which can become the containing block of a fixed
  // dialog. Portal to the task page root (same level as TaskBoard dialogs).
  const portalTarget =
    typeof document === "undefined"
      ? null
      : (document.querySelector(".tasks-page") ?? document.body);

  return (
    <div className="replay" ref={rootRef}>
      <div className="replay-head">
        <div className="replay-readonly">
          <Monitor aria-hidden="true" />
          <span>
            <strong>只读回放</strong> · 仅展示已记录证据，不会重新执行旧动作
          </span>
        </div>
        <button type="button" className="secondary sm" onClick={openExportDialog}>
          导出离线包
        </button>
      </div>

      {exportNotice ? (
        <p className="replay-notice" role="status">
          {exportNotice}
        </p>
      ) : null}

      <section className="replay-evidence" aria-label="回放证据摘要">
        <dl className="kv replay-kv">
          <dt>模型</dt>
          <dd>
            {replay.model.observed.length > 0 ? (
              <span className="replay-chip-list">
                {replay.model.observed.map((item) => (
                  <span key={item.providerId + "/" + item.model} className="replay-chip">
                    <code>{item.providerId}</code> / <code>{item.model}</code> · {item.requestCount}{" "}
                    次
                  </span>
                ))}
              </span>
            ) : (
              <span className="muted">
                未记录模型请求（Worker 配置：{replay.model.configured.providerId ?? "—"} /{" "}
                {replay.model.configured.model ?? "—"}）
              </span>
            )}
          </dd>
          <dt>插件版本</dt>
          <dd>
            {replay.plugins.extensions.length > 0 ? (
              <span className="replay-chip-list">
                {replay.plugins.extensions.map((ext) => (
                  <span key={ext.pluginId} className="replay-chip">
                    <code>{ext.pluginId}</code>@{ext.version} ·{" "}
                    <code title={ext.packageSha256}>{ext.packageSha256.slice(0, 12)}…</code>
                  </span>
                ))}
              </span>
            ) : (
              <span className="muted">
                {replay.plugins.status === "missing"
                  ? "Worker 引用的插件快照已不存在"
                  : "未记录插件版本"}
              </span>
            )}
          </dd>
          <dt>证据数量</dt>
          <dd>
            截图 {replay.screenshots.length} · 动作 {replay.actions.length} · 审批{" "}
            {replay.approvals.length} · Worker 消息 {replay.messages.length} · 产物{" "}
            {replay.artifacts.length}
          </dd>
        </dl>
        {replay.truncated ? (
          <p className="replay-warning" role="alert">
            <AlertTriangle aria-hidden="true" /> 证据记录达到读取上限，回放和导出可能不完整。
          </p>
        ) : null}
      </section>

      {steps.length === 0 ? (
        <EmptyState
          title="还没有可回放的步骤"
          description="任务产生截图、动作、审批、Worker 消息或产物后，会按时间顺序出现在这里。"
        />
      ) : (
        <>
          <div className="replay-controls" role="group" aria-label="逐步回放控制">
            <button
              type="button"
              className="secondary sm"
              disabled={safeStepIndex <= 0}
              onClick={() => goToStep(safeStepIndex - 1)}
            >
              上一步
            </button>
            <span className="replay-counter" aria-live="polite">
              第 {safeStepIndex + 1} / {steps.length} 步
            </span>
            <button
              type="button"
              className="secondary sm"
              disabled={safeStepIndex >= steps.length - 1}
              onClick={() => goToStep(safeStepIndex + 1)}
            >
              下一步
            </button>
            <span className="muted xs">← → 键切换</span>
          </div>

          {currentEntry ? (
            <section className="replay-viewer" aria-label="当前步骤">
              <div className="replay-step-head">
                <span className={"replay-kind replay-kind-" + currentEntry.kind}>
                  {KIND_LABELS[currentEntry.kind]}
                </span>
                <strong>{timelineTitle(currentEntry, replay)}</strong>
                <time title={currentEntry.at}>{formatDate(currentEntry.at)}</time>
              </div>

              {currentEntry.kind === "action" ? (
                currentAction ? (
                  <>
                    {!isWorkspaceTraceActionType(currentAction.type) &&
                    (currentAction.display?.width ?? 0) > 0 ? (
                      <div className="replay-frames">
                        <ReplayFrame
                          key={"before:" + (currentAction.beforeScreenshotId ?? "none")}
                          taskId={taskId}
                          screenshotId={currentAction.beforeScreenshotId}
                          label="操作前"
                          dimensions={
                            currentAction.beforeScreenshotId
                              ? (() => {
                                  const shot = maps.screenshots.get(
                                    currentAction.beforeScreenshotId,
                                  );
                                  return shot ? shot.width + "×" + shot.height : undefined;
                                })()
                              : undefined
                          }
                          emptyText="未记录操作前截图"
                        />
                        <ReplayFrame
                          key={"after:" + (currentAction.afterScreenshotId ?? "none")}
                          taskId={taskId}
                          screenshotId={currentAction.afterScreenshotId}
                          label="操作后"
                          dimensions={
                            currentAction.afterScreenshotId
                              ? (() => {
                                  const shot = maps.screenshots.get(
                                    currentAction.afterScreenshotId,
                                  );
                                  return shot ? shot.width + "×" + shot.height : undefined;
                                })()
                              : undefined
                          }
                          emptyText="未记录操作后截图"
                        />
                      </div>
                    ) : null}
                    <dl className="kv replay-kv">
                      <dt>动作 ID</dt>
                      <dd>
                        <code>{currentAction.id}</code>
                      </dd>
                      <dt>状态</dt>
                      <dd>
                        {ACTION_STATUS_LABELS[currentAction.status] ?? currentAction.status}
                        {currentAction.errorMessage ? " · " + currentAction.errorMessage : ""}
                      </dd>
                      <dt>创建 / 执行</dt>
                      <dd>
                        {formatDate(currentAction.createdAt)} →{" "}
                        {currentAction.executedAt ? formatDate(currentAction.executedAt) : "未执行"}
                      </dd>
                      <dt>耗时</dt>
                      <dd>
                        {currentAction.durationMs === null ? "—" : currentAction.durationMs + " ms"}
                      </dd>
                      {!isWorkspaceTraceActionType(currentAction.type) ? (
                        <>
                          <dt>来源截图</dt>
                          <dd>{currentAction.sourceScreenshotId ?? "—"}</dd>
                        </>
                      ) : null}
                      <dt>审批</dt>
                      <dd>{currentAction.approvalId ?? "—"}</dd>
                    </dl>
                    {isWorkspaceTraceActionType(currentAction.type) ? (
                      <WorkspaceActionDetails
                        action={currentAction.action}
                        result={currentAction.result}
                      />
                    ) : null}
                    <div className="replay-json-grid">
                      <JsonBlock title="动作参数" value={currentAction.action} />
                      <JsonBlock title="执行结果" value={currentAction.result} />
                    </div>
                    {linkedApproval ? <ApprovalCard approval={linkedApproval} /> : null}
                  </>
                ) : (
                  <div className="replay-placeholder">动作记录缺失：{currentEntry.actionId}</div>
                )
              ) : null}

              {currentEntry.kind === "screenshot" ? (
                currentScreenshot ? (
                  <>
                    <div className="replay-frames single">
                      <ReplayFrame
                        key={"shot:" + currentScreenshot.id}
                        taskId={taskId}
                        screenshotId={currentScreenshot.id}
                        label={SCREENSHOT_KIND_LABELS[currentScreenshot.kind] + "截图"}
                        dimensions={currentScreenshot.width + "×" + currentScreenshot.height}
                        emptyText="截图不存在"
                      />
                    </div>
                    <dl className="kv replay-kv">
                      <dt>截图 ID</dt>
                      <dd>
                        <code>{currentScreenshot.id}</code>
                      </dd>
                      <dt>采集时间</dt>
                      <dd>{formatDate(currentScreenshot.capturedAt)}</dd>
                      <dt>尺寸</dt>
                      <dd>
                        {currentScreenshot.width}×{currentScreenshot.height}
                        {currentScreenshot.scaleFactor
                          ? " · 缩放 " + currentScreenshot.scaleFactor
                          : ""}
                      </dd>
                      <dt>大小</dt>
                      <dd>{formatBytes(currentScreenshot.sizeBytes)}</dd>
                      <dt>SHA-256</dt>
                      <dd>
                        <code className="replay-hash">{currentScreenshot.sha256}</code>
                      </dd>
                    </dl>
                  </>
                ) : (
                  <div className="replay-placeholder">
                    截图记录缺失：{currentEntry.screenshotId}
                  </div>
                )
              ) : null}

              {currentEntry.kind === "approval" ? (
                currentApproval ? (
                  <>
                    {approvalAction ? (
                      <div className="replay-frames">
                        <ReplayFrame
                          key={"approval-before:" + (approvalAction.beforeScreenshotId ?? "none")}
                          taskId={taskId}
                          screenshotId={approvalAction.beforeScreenshotId}
                          label="关联动作 · 操作前"
                          emptyText="未记录操作前截图"
                        />
                        <ReplayFrame
                          key={"approval-after:" + (approvalAction.afterScreenshotId ?? "none")}
                          taskId={taskId}
                          screenshotId={approvalAction.afterScreenshotId}
                          label="关联动作 · 操作后"
                          emptyText="未记录操作后截图"
                        />
                      </div>
                    ) : null}
                    <ApprovalCard approval={currentApproval} />
                  </>
                ) : (
                  <div className="replay-placeholder">审批记录缺失：{currentEntry.approvalId}</div>
                )
              ) : null}

              {currentEntry.kind === "message" ? (
                currentMessage ? (
                  <>
                    <dl className="kv replay-kv">
                      <dt>角色</dt>
                      <dd>{currentMessage.role === "assistant" ? "助手（Worker）" : "用户"}</dd>
                      <dt>模式</dt>
                      <dd>{MESSAGE_MODE_LABELS[currentMessage.mode] ?? currentMessage.mode}</dd>
                      <dt>时间</dt>
                      <dd>{formatDate(currentMessage.createdAt)}</dd>
                      <dt>消息 ID</dt>
                      <dd>
                        <code>{currentMessage.id}</code>
                      </dd>
                    </dl>
                    <pre className="replay-message">{currentMessage.content}</pre>
                  </>
                ) : (
                  <div className="replay-placeholder">消息记录缺失：{currentEntry.messageId}</div>
                )
              ) : null}

              {currentEntry.kind === "artifact" ? (
                currentArtifact ? (
                  <dl className="kv replay-kv">
                    <dt>名称</dt>
                    <dd>{currentArtifact.name}</dd>
                    <dt>相对路径</dt>
                    <dd>
                      <code>{currentArtifact.relativePath}</code>
                    </dd>
                    <dt>类型</dt>
                    <dd>{currentArtifact.mediaType}</dd>
                    <dt>大小</dt>
                    <dd>{formatBytes(currentArtifact.sizeBytes)}</dd>
                    <dt>SHA-256</dt>
                    <dd>
                      <code className="replay-hash">{currentArtifact.sha256}</code>
                    </dd>
                    <dt>记录时间</dt>
                    <dd>{formatDate(currentArtifact.createdAt)}</dd>
                    <dt>校验时间</dt>
                    <dd>
                      {currentArtifact.verifiedAt
                        ? formatDate(currentArtifact.verifiedAt)
                        : "尚未校验"}
                    </dd>
                  </dl>
                ) : (
                  <div className="replay-placeholder">产物记录缺失：{currentEntry.artifactId}</div>
                )
              ) : null}
            </section>
          ) : null}

          <ol className="replay-timeline" ref={timelineRef} aria-label="回放时间轴">
            {steps.map((entry, index) => {
              const active = index === safeStepIndex;
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    className={"replay-step" + (active ? " active" : "")}
                    aria-current={active ? "step" : undefined}
                    onClick={() => goToStep(index)}
                  >
                    <span className="replay-step-num">{index + 1}</span>
                    <span className={"replay-step-icon replay-kind-" + entry.kind}>
                      {kindIcon(entry)}
                    </span>
                    <span className="replay-step-title">{timelineTitle(entry, replay)}</span>
                    <time title={entry.at}>{formatDate(entry.at)}</time>
                  </button>
                </li>
              );
            })}
          </ol>
        </>
      )}

      {exportOpen && portalTarget
        ? createPortal(
            <div
              className="dlg-backdrop"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) closeExportDialog();
              }}
            >
              <div
                className="dlg replay-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-busy={exportBusy !== null || undefined}
                tabIndex={-1}
                ref={dialogRef}
              >
                <div className="dlg-head">
                  <h2 id={titleId}>导出离线回放</h2>
                  <p>
                    导出前检查敏感信息。归档包包含 replay.html、replay.json 和
                    artifact-manifest.json， 不写入本机绝对路径。
                  </p>
                </div>
                <div className="dlg-body">
                  {scanLoading ? <LoadingState label="正在检查敏感信息…" /> : null}
                  {!scanLoading && scanError ? (
                    <ErrorState
                      message={scanError}
                      onRetry={openExportDialog}
                      retryLabel="重新检查"
                    />
                  ) : null}
                  {!scanLoading && !scanError && scan ? (
                    <>
                      <div
                        className={scan.summary.total === 0 ? "replay-scan-ok" : "replay-scan-warn"}
                        role="status"
                      >
                        {scan.summary.total === 0 ? (
                          <p>
                            <Check aria-hidden="true" />{" "}
                            未发现潜在敏感信息（文本字段已检查，截图和产物文件仅校验哈希）。
                          </p>
                        ) : (
                          <p>
                            <AlertTriangle aria-hidden="true" /> 发现 {scan.summary.total}{" "}
                            处潜在敏感信息 （高 {scan.summary.high} / 中 {scan.summary.medium} / 低{" "}
                            {scan.summary.low}）。推荐脱敏后导出。
                          </p>
                        )}
                        <p className="muted xs">{scan.note}</p>
                      </div>

                      {scanFindings.length > 0 ? (
                        <div className="replay-findings" aria-label="敏感信息检查结果">
                          <p className="xs muted">
                            检查发现（导出预览已遮盖原始内容；导出 JSON 中记录扫描摘要与脱敏替换）
                          </p>
                          <ul>
                            {scanFindings.map((finding) => (
                              <li key={finding.id} className="replay-finding">
                                <span
                                  className={"replay-severity replay-severity-" + finding.severity}
                                >
                                  {SEVERITY_LABELS[finding.severity] ?? finding.severity}
                                </span>
                                <span className="replay-finding-label">{finding.label}</span>
                                <code className="replay-finding-path">{finding.path}</code>
                                <code className="replay-finding-preview">{finding.preview}</code>
                              </li>
                            ))}
                          </ul>
                          {scan.truncated ? (
                            <p className="xs muted">
                              仅展示前 {scanFindings.length} 处发现，共 {scan.summary.total} 处。
                            </p>
                          ) : null}
                        </div>
                      ) : null}

                      {hasFindings ? (
                        <label className="toggle replay-ack">
                          <input
                            type="checkbox"
                            checked={acknowledged}
                            disabled={exportBusy !== null}
                            onChange={(event) => setAcknowledged(event.target.checked)}
                          />
                          <span>
                            我已知晓上述风险，仍要按原样导出（不脱敏，可能包含凭据、联系方式或本机路径）。
                          </span>
                        </label>
                      ) : null}

                      {exportError ? (
                        <p className="error-line small" role="alert">
                          {exportError}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                </div>
                <div className="dlg-foot">
                  <button
                    type="button"
                    className="secondary"
                    onClick={closeExportDialog}
                    disabled={exportBusy !== null}
                    data-dialog-close
                  >
                    取消
                  </button>
                  {!scanLoading && scan && !scanError ? (
                    <>
                      {hasFindings ? (
                        <button
                          type="button"
                          className="danger-solid"
                          disabled={exportBusy !== null || !acknowledged}
                          onClick={() => void runExport("raw")}
                        >
                          {exportBusy === "raw" ? "正在生成…" : "原样导出"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="primary"
                        disabled={exportBusy !== null}
                        onClick={() => void runExport("redacted")}
                      >
                        {exportBusy === "redacted"
                          ? "正在生成…"
                          : hasFindings
                            ? "脱敏并导出（推荐）"
                            : "导出离线包"}
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            </div>,
            portalTarget,
          )
        : null}
    </div>
  );
}

export default TaskReplay;
