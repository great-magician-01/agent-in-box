/* eslint-disable react-hooks/set-state-in-effect -- worker snapshots refresh from server events */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, MessageSquare, PlugZap, Send, Square } from "lucide-react";
import type {
  ConversationMessageRecord,
  TaskStatus,
  TaskStreamState,
  WorkerStatus,
  WorkerView,
} from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "./api";
import { clearComposerDraft, getComposerDraft, setComposerDraft } from "./composerDraft";
import { errorMessage } from "./errorMessage";
import { formatElapsed, LiveTurnActivity, useElapsedSeconds } from "./LiveTurnActivity";
import { MarkdownContent } from "./MarkdownContent";
import { useAssistantAnnouncement } from "./useAssistantAnnouncement";
import { useConversationScroll } from "./useConversationScroll";
import { workerLabelText } from "./workerLabel";
import { workerToolLabel } from "./workerToolLabels";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  MoreMenu,
  type MoreMenuItem,
} from "./ui";
import { WorkerTaskApprovalsPanel } from "./task-board/PendingApprovals";

interface WorkerConversationProps {
  workerId: string | null;
  revision: number;
  compact?: boolean;
  targetKind?: "vm" | "ssh" | null;
  /** Conversation title from the caller, so the heading matches the sidebar label. */
  conversationTitle?: string | null;
  onChanged?(): void;
}

const WORKER_STATUS_LABELS: Record<WorkerStatus, string> = {
  starting: "启动中",
  running: "执行中",
  idle: "空闲",
  archiving: "归档中",
  archived: "已归档",
  restoring: "恢复中",
  failed: "异常",
};

const TASK_STATUS_HINTS: Partial<Record<TaskStatus, string>> = {
  waiting_approval: "任务等待审批",
  waiting_human: "任务等待人工处理",
  disconnected: "目标失联",
};

export function WorkerConversation({
  workerId,
  revision,
  compact = false,
  targetKind: targetKindProp,
  conversationTitle,
  onChanged,
}: WorkerConversationProps): React.JSX.Element {
  const [worker, setWorker] = useState<WorkerView | null>(null);
  const [taskStatus, setTaskStatus] = useState<TaskStatus | null>(null);
  const [pendingDecisionCount, setPendingDecisionCount] = useState(0);
  const [fetchedTargetKind, setFetchedTargetKind] = useState<"vm" | "ssh" | null>(null);
  const [messages, setMessages] = useState<ConversationMessageRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [abortError, setAbortError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<TaskStreamState>("reconnecting");
  const [seenLive, setSeenLive] = useState(false);
  const contextEpoch = useRef(0);
  const loadRequest = useRef(0);
  const operationEpoch = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const request = ++loadRequest.current;
    const epoch = contextEpoch.current;
    const targetWorkerId = workerId;
    if (!targetWorkerId) {
      if (contextEpoch.current === epoch && loadRequest.current === request) {
        setWorker(null);
        setMessages([]);
        setTaskStatus(null);
        setPendingDecisionCount(0);
        setFetchedTargetKind(null);
      }
      return;
    }
    try {
      const nextWorker = await api.worker(targetWorkerId);
      const taskId = nextWorker.worker.currentTaskId;
      const [nextMessages, targetView, detail, decisions] = await Promise.all([
        api.workerMessages(targetWorkerId),
        targetKindProp !== undefined || typeof api.vm !== "function"
          ? Promise.resolve(null)
          : api.vm(nextWorker.worker.vmId).catch(() => null),
        taskId ? api.taskDetail(taskId).catch(() => null) : Promise.resolve(null),
        taskId ? api.taskDecisions(taskId).catch(() => []) : Promise.resolve([]),
      ]);
      if (contextEpoch.current !== epoch || loadRequest.current !== request) return;
      setWorker(nextWorker);
      setMessages(nextMessages);
      setTaskStatus(detail?.task.status ?? null);
      setPendingDecisionCount(decisions.filter((item) => item.status === "pending").length);
      setFetchedTargetKind(targetView ? (targetView.vm.targetKind === "ssh" ? "ssh" : "vm") : null);
      setError(null);
    } catch (cause) {
      if (contextEpoch.current !== epoch || loadRequest.current !== request) return;
      setError(errorMessage(cause));
    }
  }, [workerId, targetKindProp]);

  useEffect(() => {
    const epoch = ++contextEpoch.current;
    // Invalidate both loads and commands from the previously selected Worker.
    operationEpoch.current += 1;
    loadRequest.current += 1;
    setWorker(null);
    setFetchedTargetKind(null);
    setMessages([]);
    setTaskStatus(null);
    setPendingDecisionCount(0);
    setBusy(false);
    setError(null);
    setNotice(null);
    setConfirmAbort(false);
    setAbortError(null);
    return () => {
      if (contextEpoch.current !== epoch) return;
      contextEpoch.current += 1;
      operationEpoch.current += 1;
      loadRequest.current += 1;
    };
  }, [workerId]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  useEffect(
    () =>
      subscribeTaskEvents(
        () => void load(),
        (state) => {
          if (state === "live") setSeenLive(true);
          setStreamState(state);
        },
      ),
    [load],
  );

  const status = worker?.worker.status ?? null;
  const connected = worker?.runtime.connected === true;
  const offlineCapable = worker?.worker.capabilitySet.includes("offline") === true;
  const waitingOnUserAction = taskStatus === "waiting_approval" || taskStatus === "waiting_human";
  const canSend =
    Boolean(worker) &&
    connected &&
    (status === "idle" || (status === "running" && !waitingOnUserAction));

  async function submit(submittedText: string): Promise<boolean> {
    if (!workerId || !submittedText.trim() || !worker || busy || !canSend) return false;
    const targetWorkerId = workerId;
    const epoch = contextEpoch.current;
    const operation = ++operationEpoch.current;
    const value = submittedText.trim();
    const isCurrent = (): boolean =>
      contextEpoch.current === epoch && operationEpoch.current === operation;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (status === "idle") {
        await api.workerPrompt(targetWorkerId, { text: value });
      } else if (pendingDecisionCount > 0) {
        // Offline Workers paused for a decision have an idle session between
        // turns; followUp delivers the instruction and starts a fresh turn.
        await api.workerFollowUp(targetWorkerId, { text: value });
      } else if (status === "running") {
        try {
          await api.workerSteer(targetWorkerId, { text: value });
        } catch (cause) {
          // Only pre-RPC validation conflicts are safe to fall back on: steer
          // may already have reached Pi for transport errors.
          const message = cause instanceof Error ? cause.message : String(cause);
          if (/没有运行中的任务|不处于运行状态/.test(message)) {
            await api.workerFollowUp(targetWorkerId, { text: value });
          } else {
            throw cause;
          }
        }
      } else {
        return false;
      }
      if (!isCurrent()) return false;
      await load();
      if (!isCurrent()) return false;
      jumpToLatest();
      onChanged?.();
      return true;
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause));
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function resumeSession(): Promise<void> {
    if (!workerId || !worker || busy) return;
    const targetWorkerId = workerId;
    const epoch = contextEpoch.current;
    const operation = ++operationEpoch.current;
    const isCurrent = (): boolean =>
      contextEpoch.current === epoch && operationEpoch.current === operation;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.workerResume(targetWorkerId, { mode: "auto" });
      if (!isCurrent()) return;
      await load();
      if (!isCurrent()) return;
      setNotice(
        "Worker 会话已恢复（" +
          (result.restoreMode === "native" ? "原生会话" : "归档摘要") +
          "），现在可以继续发送消息。" +
          (result.notice ? " " + result.notice : ""),
      );
      onChanged?.();
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function abort(): Promise<boolean> {
    if (!workerId || busy) return false;
    const targetWorkerId = workerId;
    const epoch = contextEpoch.current;
    const operation = ++operationEpoch.current;
    const isCurrent = (): boolean =>
      contextEpoch.current === epoch && operationEpoch.current === operation;
    setBusy(true);
    setAbortError(null);
    try {
      await api.workerAbort(targetWorkerId);
      if (!isCurrent()) return false;
      await load();
      if (!isCurrent()) return false;
      onChanged?.();
      return true;
    } catch (cause) {
      if (isCurrent()) setAbortError(errorMessage(cause));
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function confirmAbortAction(): Promise<void> {
    if (await abort()) {
      setConfirmAbort(false);
      setAbortError(null);
    }
  }

  const running = status === "running";
  const activity = worker?.activity ?? null;
  const elapsed = useElapsedSeconds(activity?.startedAt ?? null);
  const announcement = useAssistantAnnouncement(messages, {
    label: "Worker",
    resetKey: workerId,
    loaded: worker !== null,
  });
  const showReconnect = streamState === "reconnecting" && seenLive && worker !== null;
  const heading = workerId
    ? workerLabelText({ workerId, conversationTitle: conversationTitle ?? null })
    : "会话";
  const effectiveTargetKind = targetKindProp !== undefined ? targetKindProp : fetchedTargetKind;
  const loading = worker === null && error === null;
  const loadFailed = worker === null && error !== null;
  const lastMessage = messages.at(-1);
  const {
    scrollRef: conversationRef,
    showJump,
    onScroll,
    jumpToLatest,
  } = useConversationScroll(
    `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.content.length ?? 0}:${activity?.turnId ?? ""}:${activity?.partialText.length ?? 0}`,
    workerId,
  );

  const abortItems: MoreMenuItem[] = [
    {
      id: "abort",
      label: "停止当前执行",
      description: "停止正在进行的桌面操作",
      icon: Square,
      danger: true,
      disabled: busy,
      onSelect: () => {
        setAbortError(null);
        setConfirmAbort(true);
      },
    },
  ];

  if (!workerId) {
    return (
      <div className="conv worker-conversation">
        <div className="chat">
          <div className="chat-scroll">
            <div className="chat-col">
              <div className="chat-state">
                <EmptyState
                  icon={<MessageSquare />}
                  title="还没有选择会话"
                  description="从左侧选择一个会话查看执行详情。"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const placeholder = !canSend
    ? status === "archived" || status === "failed"
      ? "恢复 Worker 后即可发送消息"
      : "Worker 就绪并连接后才能发送消息"
    : status === "idle"
      ? "描述任务目标，发送后会创建任务并由当前 Worker 执行"
      : pendingDecisionCount > 0
        ? "Worker 正在等待决定；可发送补充说明唤醒它继续，或在上方直接批准/拒绝"
        : "补充要求，发送后立即指导当前任务";

  const composerNote = !canSend
    ? status === "archived"
      ? "Worker 已归档；点击上方「恢复 Worker」恢复会话后再发送消息。"
      : status === "failed"
        ? offlineCapable
          ? "云端离线 Worker 不支持原地恢复；请前往项目会话页新建 Worker。"
          : "Worker 已异常退出；可点击上方「恢复 Worker」继续，或在任务看板重试任务。"
        : status === "starting" || status === "restoring"
          ? "Worker 正在准备会话上下文，就绪后即可发送消息。"
          : status === "archiving"
            ? "Worker 正在归档会话，请稍候。"
            : waitingOnUserAction
              ? "请先处理上方或任务看板中的待办请求，任务恢复后可继续指导。"
              : "Worker 会话未连接，暂时无法发送消息；可点击上方「刷新状态」重试。"
    : status === "idle"
      ? "发送会创建任务并立即尝试由当前 Worker 认领 · Enter 发送 · Shift + Enter 换行"
      : pendingDecisionCount > 0
        ? "Worker 暂停等待决策：发送文本将以 follow-up 方式恢复会话，或在上方处理审批卡片。"
        : "发送后插入指导当前任务（steer） · Enter 发送 · Shift + Enter 换行";

  return (
    <div className={`conv worker-conversation${compact ? " compact" : ""}`}>
      <h1 className="sr-only">{heading}</h1>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
      <div className="chat">
        <div className="chat-body">
          <div className="chat-scroll" ref={conversationRef} onScroll={onScroll} data-scroll>
            <div className="chat-col">
              {loading ? (
                <div className="chat-state">
                  <LoadingState label="正在读取会话…" />
                </div>
              ) : loadFailed ? (
                <div className="chat-state">
                  <ErrorState message={error ?? ""} onRetry={() => void load()} />
                </div>
              ) : (
                <>
                  {effectiveTargetKind === "ssh" ? (
                    <div className="flex wrap" style={{ marginBottom: 6 }}>
                      <span className="pill accent">SSH 远程主机</span>
                    </div>
                  ) : null}
                  <p className="conv-status" role="status" data-testid="worker-conversation-status">
                    <span
                      className={"dot " + (running ? "run" : connected ? "ok" : "warn")}
                      aria-hidden="true"
                    />
                    {"Worker 状态：" + (status ? WORKER_STATUS_LABELS[status] : "未知")}
                    {connected ? "（已连接）" : "（未连接）"}
                    {taskStatus && TASK_STATUS_HINTS[taskStatus]
                      ? " · " + TASK_STATUS_HINTS[taskStatus]
                      : ""}
                  </p>
                  {messages.length === 0 ? (
                    connected ? (
                      <div className="chat-state">
                        <EmptyState
                          icon={<MessageSquare />}
                          title="准备开始"
                          description="在下方描述任务，Agent 会在项目绑定的执行目标中运行，并在需要审批或决策时在此处提示。"
                        />
                      </div>
                    ) : null
                  ) : (
                    messages.map((message) => {
                      const fromWorker = message.role === "assistant";
                      return (
                        <article
                          key={message.id}
                          className={fromWorker ? "msg assistant" : "msg user"}
                          aria-label={fromWorker ? "Agent 的回答" : "你的消息"}
                        >
                          <span className="who">
                            {fromWorker ? "Agent" : "你"} · {formatClock(message.createdAt)}
                          </span>
                          <div className="bubble">
                            <MarkdownContent content={message.content} />
                          </div>
                        </article>
                      );
                    })
                  )}
                  {activity ? (
                    <>
                      <p className="conv-status" role="status" data-testid="worker-live-status">
                        <span className="dot run" aria-hidden="true" />
                        {`正在执行任务 · 已用时 ${formatElapsed(elapsed)}`}
                      </p>
                      <LiveTurnActivity
                        key={activity.turnId}
                        activity={activity}
                        speaker="Worker"
                        toolLabel={activity.lastTool ? workerToolLabel(activity.lastTool) : null}
                      />
                    </>
                  ) : null}
                </>
              )}
            </div>
          </div>
          {showJump ? (
            <button type="button" className="jump-latest" onClick={jumpToLatest}>
              <ArrowDown aria-hidden="true" />
              回到最新
            </button>
          ) : null}
        </div>

        {showReconnect ? (
          <div className="notice warn chat-notice conv-reconnect" role="status">
            <span>实时连接中断，数据可能过期</span>
            <button type="button" className="link-button" onClick={() => void load()}>
              刷新
            </button>
          </div>
        ) : null}

        <div className="composer-wrap">
          {worker ? (
            <div style={{ maxWidth: 780, margin: "0 auto 8px" }} className="stack">
              <WorkerSessionStateBar
                worker={worker}
                taskStatus={taskStatus}
                busy={busy}
                notice={notice}
                onResume={() => void resumeSession()}
                onRefresh={() => void load()}
              />
              <WorkerTaskApprovalsPanel
                taskId={worker.worker.currentTaskId}
                revision={revision}
                onChanged={() => {
                  void load();
                  onChanged?.();
                }}
              />
            </div>
          ) : null}
          {error && worker ? (
            <div className="notice chat-notice" role="alert">
              {error}
            </div>
          ) : null}
          <WorkerComposer
            key={workerId}
            draftKey={workerId}
            canSend={canSend}
            running={running}
            compact={compact}
            busy={busy}
            placeholder={placeholder}
            abortItems={abortItems}
            onStop={() => {
              setAbortError(null);
              setConfirmAbort(true);
            }}
            onSubmit={submit}
          />
          {composerNote ? <p className="composer-note">{composerNote}</p> : null}
        </div>
      </div>
      <ConfirmDialog
        open={confirmAbort}
        title="停止当前执行？"
        description="Worker 会停在当前任务，已产生的消息与产物会保留。"
        confirmLabel="停止执行"
        danger
        busy={busy}
        busyLabel="正在停止…"
        error={abortError}
        onConfirm={() => void confirmAbortAction()}
        onCancel={() => {
          setConfirmAbort(false);
          setAbortError(null);
        }}
      />
    </div>
  );
}

function WorkerSessionStateBar({
  worker,
  taskStatus,
  busy,
  notice,
  onResume,
  onRefresh,
}: {
  worker: WorkerView;
  taskStatus: TaskStatus | null;
  busy: boolean;
  notice: string | null;
  onResume(): void;
  onRefresh(): void;
}): React.JSX.Element {
  const { worker: record, runtime } = worker;
  const connected = runtime.connected;
  const offlineCapable = record.capabilitySet.includes("offline");
  const projectLink = "#/projects/" + encodeURIComponent(record.projectId);

  return (
    <>
      {notice ? (
        <p className="callout ok small" role="status">
          {notice}
        </p>
      ) : null}

      {record.status === "archived" ? (
        <div className="callout warn" role="status" data-testid="worker-resume-banner">
          <span className="c-ic" aria-hidden="true">
            <PlugZap />
          </span>
          <div>
            <strong>Worker 已归档</strong>
            <p>归档会话已保留，恢复后即可继续发送任务；不会重复创建会话。</p>
            <div className="flex wrap">
              <button type="button" className="primary sm" disabled={busy} onClick={onResume}>
                {busy ? "正在恢复…" : "恢复 Worker"}
              </button>
              <a className="link" href={projectLink}>
                前往项目会话页
              </a>
            </div>
          </div>
        </div>
      ) : record.status === "failed" ? (
        <div className="callout bad" role="alert" data-testid="worker-resume-banner">
          <span className="c-ic" aria-hidden="true">
            <PlugZap />
          </span>
          <div>
            <strong>Worker 会话异常</strong>
            <p>{record.lastErrorMessage ?? "Worker 会话未能正常结束，可以恢复会话或重试任务。"}</p>
            <div className="flex wrap">
              {!offlineCapable ? (
                <button type="button" className="primary sm" disabled={busy} onClick={onResume}>
                  {busy ? "正在恢复…" : "恢复 Worker"}
                </button>
              ) : (
                <span className="xs muted">离线会话不支持原地恢复，请在项目页新建 Worker。</span>
              )}
              <a className="link" href={projectLink}>
                前往项目会话页
              </a>
            </div>
          </div>
        </div>
      ) : !connected ? (
        record.status === "starting" ||
        record.status === "restoring" ||
        record.status === "archiving" ? (
          <div className="callout warn" role="status">
            <strong>{WORKER_STATUS_LABELS[record.status]}…</strong>
            <p>Worker 正在准备或收尾，完成后即可发送消息。</p>
          </div>
        ) : (
          <div className="callout warn" role="status" data-testid="worker-detached-banner">
            <span className="c-ic" aria-hidden="true">
              <PlugZap />
            </span>
            <div>
              <strong>Worker 会话未连接</strong>
              <p>
                当前会话未接入控制平面（例如控制平面重启或目标断开），不会自动接入；可在项目页重新启动
                Worker。
              </p>
              <div className="flex wrap">
                <button type="button" className="secondary sm" disabled={busy} onClick={onRefresh}>
                  刷新状态
                </button>
                <a className="link" href={projectLink}>
                  前往项目会话页启动 Worker
                </a>
              </div>
            </div>
          </div>
        )
      ) : record.status === "starting" || record.status === "restoring" ? (
        <div className="callout" role="status">
          <strong>{WORKER_STATUS_LABELS[record.status]}…</strong>
          <p>正在准备执行环境，就绪后即可发送消息或自动认领队列任务。</p>
        </div>
      ) : null}

      {taskStatus === "waiting_approval" || taskStatus === "waiting_human" ? (
        <div className="callout warn" role="status" data-testid="worker-task-approval-hint">
          <strong>{taskStatus === "waiting_approval" ? "任务等待审批" : "任务等待人工处理"}</strong>
          <p>
            {taskStatus === "waiting_approval"
              ? "处理上方「待处理审批」后 Worker 会继续执行。"
              : "请在虚拟机控制台完成人工步骤并确认后，Worker 会恢复执行。"}
          </p>
          {record.currentTaskId ? (
            <a className="link" href={"#/tasks/" + encodeURIComponent(record.currentTaskId)}>
              打开任务看板处理
            </a>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function WorkerComposer({
  draftKey,
  canSend,
  running,
  compact,
  busy,
  placeholder,
  abortItems,
  onStop,
  onSubmit,
}: {
  draftKey: string;
  canSend: boolean;
  running: boolean;
  compact: boolean;
  busy: boolean;
  placeholder: string;
  abortItems: MoreMenuItem[];
  onStop(): void;
  onSubmit(text: string): Promise<boolean>;
}): React.JSX.Element {
  // The draft is local: typing no longer rerenders the message timeline. The
  // draft store keeps it across switching to another Worker and back.
  const [text, setText] = useState(() => getComposerDraft(draftKey));

  function updateText(value: string): void {
    setText(value);
    setComposerDraft(draftKey, value);
  }

  async function submit(): Promise<void> {
    const value = text.trim();
    if (!value || busy || !canSend) return;
    if (await onSubmit(value)) {
      setText("");
      clearComposerDraft(draftKey);
    }
  }

  return (
    <div className={canSend ? "composer" : "composer disabled"}>
      <textarea
        aria-label="消息"
        rows={compact ? 2 : 3}
        value={text}
        maxLength={4000}
        onChange={(event) => updateText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
        placeholder={placeholder}
        disabled={busy || !canSend}
      />
      <div className="composer-bar">
        <span className="spacer" />
        <span className="composer-hint">Enter 发送 · Shift + Enter 换行</span>
        {running ? (
          <button
            type="button"
            className="danger sm composer-stop"
            disabled={busy}
            onClick={onStop}
          >
            <Square aria-hidden="true" />
            停止
          </button>
        ) : null}
        {running ? <MoreMenu items={abortItems} label="执行操作" /> : null}
        <button
          type="button"
          className="send"
          aria-label="发送"
          title="发送"
          disabled={busy || !canSend || !text.trim()}
          onClick={() => void submit()}
        >
          <Send aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}
