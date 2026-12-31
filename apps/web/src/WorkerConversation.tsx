/* eslint-disable react-hooks/set-state-in-effect -- worker snapshots refresh from server events */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, MessageSquare, PlugZap, Send, Square } from "lucide-react";
import type { ConversationMessageRecord, WorkerView } from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "./api";
import { errorMessage } from "./errorMessage";
import { MarkdownContent } from "./MarkdownContent";
import { useConversationScroll } from "./useConversationScroll";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  MoreMenu,
  type MoreMenuItem,
} from "./ui";

interface WorkerConversationProps {
  workerId: string | null;
  revision: number;
  compact?: boolean;
  targetKind?: "vm" | "ssh" | null;
  onChanged?(): void;
}

export function WorkerConversation({
  workerId,
  revision,
  compact = false,
  targetKind: targetKindProp,
  onChanged,
}: WorkerConversationProps): React.JSX.Element {
  const [worker, setWorker] = useState<WorkerView | null>(null);
  const [fetchedTargetKind, setFetchedTargetKind] = useState<"vm" | "ssh" | null>(null);
  const [messages, setMessages] = useState<ConversationMessageRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [abortError, setAbortError] = useState<string | null>(null);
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
        setFetchedTargetKind(null);
      }
      return;
    }
    try {
      const nextWorker = await api.worker(targetWorkerId);
      const [nextMessages, targetView] = await Promise.all([
        api.workerMessages(targetWorkerId),
        targetKindProp !== undefined || typeof api.vm !== "function"
          ? Promise.resolve(null)
          : api.vm(nextWorker.worker.vmId).catch(() => null),
      ]);
      if (contextEpoch.current !== epoch || loadRequest.current !== request) return;
      setWorker(nextWorker);
      setMessages(nextMessages);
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
    setBusy(false);
    setError(null);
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
        () => undefined,
      ),
    [load],
  );

  async function submit(submittedText: string): Promise<boolean> {
    if (!workerId || !submittedText.trim() || !worker || busy) return false;
    const targetWorkerId = workerId;
    const epoch = contextEpoch.current;
    const operation = ++operationEpoch.current;
    const value = submittedText.trim();
    const status = worker.worker.status;
    const isCurrent = (): boolean =>
      contextEpoch.current === epoch && operationEpoch.current === operation;
    setBusy(true);
    setError(null);
    try {
      if (status === "running") {
        await api.workerSteer(targetWorkerId, { text: value });
      } else if (status === "idle") {
        await api.workerPrompt(targetWorkerId, { text: value });
      } else {
        await api.workerFollowUp(targetWorkerId, { text: value });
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

  const running = worker?.worker.status === "running";
  const effectiveTargetKind = targetKindProp !== undefined ? targetKindProp : fetchedTargetKind;
  const connected = worker?.runtime.connected === true;
  const loading = worker === null && error === null;
  const loadFailed = worker === null && error !== null;
  const lastMessage = messages.at(-1);
  const {
    scrollRef: conversationRef,
    showJump,
    onScroll,
    jumpToLatest,
  } = useConversationScroll(
    `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.content.length ?? 0}`,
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

  const composer = (
    <WorkerComposer
      key={workerId}
      connected={connected}
      running={running}
      compact={compact}
      busy={busy}
      abortItems={abortItems}
      onSubmit={submit}
    />
  );

  return (
    <div className={`conv worker-conversation${compact ? " compact" : ""}`}>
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
                  {running ? (
                    <p className="conv-status" role="status">
                      <span className="dot run" aria-hidden="true" />
                      正在执行任务
                    </p>
                  ) : null}
                  {!connected ? (
                    <div className="callout warn">
                      <span className="c-ic" aria-hidden="true">
                        <PlugZap />
                      </span>
                      <div>
                        <strong>执行环境尚未连接</strong>
                        <p>暂时无法发送消息，正在等待 Worker 接入。</p>
                      </div>
                    </div>
                  ) : null}
                  {messages.length === 0 ? (
                    connected ? (
                      <div className="chat-state">
                        <EmptyState
                          icon={<MessageSquare />}
                          title="准备开始"
                          description="在下方描述任务，Agent 会在项目绑定的虚拟机中执行。"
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
        {error && worker ? (
          <div className="notice chat-notice" role="alert">
            {error}
          </div>
        ) : null}
        <div className="composer-wrap">
          {composer}
          {!connected && worker ? (
            <p className="composer-note">执行环境连接后即可发送消息。</p>
          ) : null}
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

function WorkerComposer({
  connected,
  running,
  compact,
  busy,
  abortItems,
  onSubmit,
}: {
  connected: boolean;
  running: boolean;
  compact: boolean;
  busy: boolean;
  abortItems: MoreMenuItem[];
  onSubmit(text: string): Promise<boolean>;
}): React.JSX.Element {
  // The draft is local: typing no longer rerenders the message timeline.
  const [text, setText] = useState("");

  async function submit(): Promise<void> {
    const value = text.trim();
    if (!value || busy || !connected) return;
    if (await onSubmit(value)) setText("");
  }

  return (
    <div className={connected ? "composer" : "composer disabled"}>
      <textarea
        aria-label="消息"
        rows={compact ? 2 : 3}
        value={text}
        maxLength={4000}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
        placeholder={
          !connected
            ? "执行环境连接后即可发送消息"
            : running
              ? "补充要求，发送后立即指导当前任务"
              : "描述要在 VM 桌面完成的任务"
        }
        disabled={busy || !connected}
      />
      <div className="composer-bar">
        <span className="spacer" />
        <span className="composer-hint">Enter 发送 · Shift + Enter 换行</span>
        {running ? <MoreMenu items={abortItems} label="执行操作" /> : null}
        <button
          type="button"
          className="send"
          aria-label="发送"
          title="发送"
          disabled={busy || !connected || !text.trim()}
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
