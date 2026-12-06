/* eslint-disable react-hooks/set-state-in-effect -- server snapshots refresh from event revisions */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ListChecks,
  MessageSquare,
  Send,
  Square,
} from "lucide-react";
import type {
  ModelConfigurationView,
  ModelProviderView,
  RouterMessageRecord,
  RouterToolCallRecord,
  RouterView,
} from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "./api";
import { MarkdownContent } from "./MarkdownContent";
import { Select } from "./Select";
import { useConversationScroll } from "./useConversationScroll";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  MoreMenu,
  type MoreMenuItem,
} from "./ui";

interface RouterPanelProps {
  revision: number;
  onChanged(): void;
  onOpenSettings?(): void;
}

const ROUTER_TOOL_LABELS: Record<string, string> = {
  list_projects: "查询项目",
  list_active_workers: "查询活跃 Worker",
  list_tasks: "查询任务",
  get_task: "查看任务详情",
  list_human_verifications: "查询待审批",
  get_board_summary: "查询看板摘要",
  get_worker_summary: "查询 Worker 摘要",
  find_related_worker: "查找相关 Worker",
  search_worker_archive: "搜索归档",
  create_task: "创建任务",
  assign_task: "分派任务",
  steer_task: "指导任务",
  follow_up_task: "追加要求",
  reprioritize_task: "调整优先级",
  cancel_task: "取消任务",
  retry_task: "重试任务",
  resume_worker: "恢复 Worker",
  archive_worker: "归档 Worker",
};

const SUGGESTIONS = ["整理下载目录", "批量重命名文件", "定时检查网站更新"];

export function RouterPanel({
  revision,
  onChanged,
  onOpenSettings,
}: RouterPanelProps): React.JSX.Element {
  const [view, setView] = useState<RouterView | null>(null);
  const [messages, setMessages] = useState<RouterMessageRecord[]>([]);
  const [toolCalls, setToolCalls] = useState<RouterToolCallRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelConfig, setModelConfig] = useState<ModelConfigurationView | null>(null);
  const [switchProvider, setSwitchProvider] = useState("");
  const [switchModel, setSwitchModel] = useState("");
  const [confirmAbort, setConfirmAbort] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [nextView, nextMessages, nextCalls, nextModels] = await Promise.all([
        api.router(),
        api.routerMessages(100),
        api.routerToolCalls(50),
        api.modelConfiguration().catch(() => null),
      ]);
      setView(nextView);
      setMessages(nextMessages);
      setToolCalls(nextCalls);
      setModelConfig(nextModels);
      setSwitchProvider(
        (current) =>
          current || nextView.selectedProviderId || nextModels?.selection.router?.providerId || "",
      );
      setSwitchModel(
        (current) =>
          current || nextView.selectedModelId || nextModels?.selection.router?.model || "",
      );
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, revision]);

  useEffect(
    () => subscribeTaskEvents(() => void load(), undefined, { topics: ["router"] }),
    [load],
  );

  async function send(submittedText: string): Promise<boolean> {
    const value = submittedText.trim();
    if (!value) return false;
    setBusy(true);
    setError(null);
    try {
      await api.routerSend(value);
      await load();
      jumpToLatest();
      onChanged();
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function abort(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.routerAbort();
      await load();
      onChanged();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function applyModel(providerId: string, model: string): Promise<void> {
    setSwitchProvider(providerId);
    setSwitchModel(model);
    setBusy(true);
    setError(null);
    try {
      await api.routerConfigure({ providerId, model });
      await load();
      onChanged();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const running = view?.status === "running";
  const enabledProviders = (modelConfig?.providers ?? []).filter((provider) => provider.enabled);
  const selectedModel = JSON.stringify([switchProvider, switchModel]);
  const timeline = useMemo(
    () =>
      [
        ...messages.map((message) => ({
          kind: "message" as const,
          id: `message-${message.id}`,
          createdAt: message.createdAt,
          message,
        })),
        ...toolCalls.map((call) => ({
          kind: "tool" as const,
          id: `tool-${call.id}`,
          createdAt: call.createdAt,
          call,
        })),
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [messages, toolCalls],
  );
  const lastMessage = messages.at(-1);
  const canSend = enabledProviders.length > 0;
  const modelReady =
    canSend || (view?.selectionLockedByEnv === true && view.selectedModelId !== null);
  // Only claim "not configured yet" when the router itself reports no selection.
  const setupRequired =
    view !== null &&
    !modelReady &&
    view.selectedProviderId === null &&
    view.selectedModelId === null;
  const loading = view === null && error === null;
  const loadFailed = view === null && error !== null;
  // The welcome checklist reads top-down, so it must not follow the latest message.
  const welcomeMode = setupRequired && timeline.length === 0;
  const {
    scrollRef: conversationRef,
    showJump,
    onScroll,
    jumpToLatest,
  } = useConversationScroll(
    `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.content.length ?? 0}:${toolCalls.length}`,
    view?.conversationId ?? null,
    !welcomeMode,
  );

  const composerNote = canSend
    ? null
    : setupRequired
      ? "连接模型后即可开始对话。只有执行桌面任务时才需要虚拟机。"
      : modelConfig === null
        ? "暂时读取不到模型配置，请稍后在设置里确认模型服务。"
        : "当前没有可用的模型服务，请先在设置里启用一个服务商。";

  const abortItems: MoreMenuItem[] = [
    {
      id: "abort",
      label: "停止当前执行",
      description: "已产生的消息和工具记录会保留",
      icon: Square,
      danger: true,
      disabled: busy,
      onSelect: () => setConfirmAbort(true),
    },
  ];

  const composer = (
    <RouterComposer
      canSend={canSend}
      running={running}
      busy={busy}
      providers={enabledProviders}
      selectionLocked={view?.selectionLockedByEnv === true}
      selectedModel={selectedModel}
      abortItems={abortItems}
      onModelChange={(providerId, model) => void applyModel(providerId, model)}
      onSubmit={send}
    />
  );

  const welcome = (
    <div className="welcome">
      <img className="w-logo" src="/logo.svg" alt="" width={48} height={48} />
      <h1>有什么需要完成的？</h1>
      <p>先完成下面 3 步，之后就可以直接在这里描述目标，Agent 会在虚拟机里替你动手。</p>
      <ol className="checklist">
        <li className={setupRequired ? "now" : undefined}>
          <span className="num" aria-hidden="true">
            1
          </span>
          <div>
            <strong>连接模型</strong>
            <p>选择服务商并填写 API Key，验证后即可对话。</p>
          </div>
          {onOpenSettings ? (
            <button type="button" className="btn primary" onClick={onOpenSettings}>
              配置模型
            </button>
          ) : (
            <a className="btn primary" href="#/settings/models">
              配置模型
            </a>
          )}
        </li>
        <li>
          <span className="num" aria-hidden="true">
            2
          </span>
          <div>
            <strong>准备虚拟机</strong>
            <p>自动安装组件、下载镜像并创建第一台 Linux VM，约 5–20 分钟。</p>
          </div>
          <a className="btn secondary" href="#/vms">
            一键准备
          </a>
        </li>
        <li>
          <span className="num" aria-hidden="true">
            3
          </span>
          <div>
            <strong>创建项目</strong>
            <p>项目用来隔离会话、文件和虚拟机工作目录。</p>
          </div>
          <a className="btn secondary" href="#/projects">
            新建项目
          </a>
        </li>
      </ol>
      <div className="suggest">
        <span>之后可以试试：</span>
        {SUGGESTIONS.map((item) => (
          <span className="chip" key={item}>
            {item}
          </span>
        ))}
      </div>
    </div>
  );

  return (
    <section className="conv router-panel" aria-label="主会话">
      <div className="chat">
        <div className="chat-body">
          <div className="chat-scroll" ref={conversationRef} onScroll={onScroll} data-scroll>
            <div className="chat-col">
              {loading ? (
                <div className="chat-state">
                  <LoadingState label="正在读取主会话…" />
                </div>
              ) : loadFailed ? (
                <div className="chat-state">
                  <ErrorState message={error ?? ""} onRetry={() => void load()} />
                </div>
              ) : setupRequired && timeline.length === 0 ? (
                welcome
              ) : timeline.length === 0 ? (
                <div className="chat-state">
                  <EmptyState
                    icon={<MessageSquare />}
                    title="还没有消息"
                    description={
                      canSend
                        ? "在下方描述你想完成的事，Router 会拆解任务并分派给 Worker。"
                        : "模型服务可用后，就可以在这里开始对话。"
                    }
                  />
                </div>
              ) : (
                <>
                  {running ? (
                    <p className="conv-status" role="status">
                      <span className="dot run" aria-hidden="true" />
                      正在执行任务
                    </p>
                  ) : null}
                  {timeline.map((item) => {
                    if (item.kind === "message") {
                      const fromRouter = item.message.role === "assistant";
                      return (
                        <article
                          key={item.id}
                          className={fromRouter ? "msg assistant" : "msg user"}
                          aria-label={fromRouter ? "Agent 的回答" : "你的消息"}
                        >
                          <span className="who">
                            {fromRouter ? "Router" : "你"} · {formatClock(item.message.createdAt)}
                          </span>
                          <div className="bubble">
                            <MarkdownContent content={item.message.content} />
                          </div>
                        </article>
                      );
                    }
                    const failed = item.call.status === "error";
                    const argsText = formatToolArguments(item.call.args);
                    const task = taskSummary(item.call);
                    return (
                      <div className="msg assistant" key={item.id}>
                        <span className="who">Router · {formatClock(item.call.createdAt)}</span>
                        <details className="toolcall">
                          <summary>
                            {failed ? (
                              <AlertTriangle className="tc-ic bad" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 className="tc-ic ok" aria-hidden="true" />
                            )}
                            <span className="tname">
                              {ROUTER_TOOL_LABELS[item.call.toolName] ?? "工具调用"}
                            </span>
                            <span className="tdesc">{failed ? "失败" : "已完成"}</span>
                            <span className="tdur">
                              {item.call.durationMs > 0
                                ? `${(item.call.durationMs / 1000).toFixed(1)} 秒`
                                : ""}
                            </span>
                          </summary>
                          {item.call.errorMessage ? (
                            <p className="tc-error">{item.call.errorMessage}</p>
                          ) : null}
                          {argsText ? <pre>{argsText}</pre> : null}
                        </details>
                        {task ? (
                          <div className="taskcard">
                            <div className="tc-head">
                              <ListChecks aria-hidden="true" />
                              <strong>{task.objective}</strong>
                              <span className="pill accent">{task.label}</span>
                            </div>
                            <div className="tc-meta">
                              <span>由 Router 创建</span>
                              <span>已交给项目执行</span>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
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
        {view?.lastError ? <div className="notice chat-notice">{view.lastError}</div> : null}
        {error && view !== null ? <div className="notice chat-notice">{error}</div> : null}
        <div className="composer-wrap">
          {composer}
          {composerNote ? <p className="composer-note">{composerNote}</p> : null}
        </div>
      </div>
      <ConfirmDialog
        open={confirmAbort}
        title="停止当前执行？"
        description="Router 会停在当前步骤，已产生的消息和工具调用记录会保留。"
        confirmLabel="停止执行"
        danger
        busy={busy}
        onConfirm={() => {
          setConfirmAbort(false);
          void abort();
        }}
        onCancel={() => setConfirmAbort(false)}
      />
    </section>
  );
}

function taskSummary(call: RouterToolCallRecord): { objective: string; label: string } | null {
  if (call.status !== "ok") return null;
  if (call.toolName !== "create_task" && call.toolName !== "assign_task") return null;
  const args: unknown = call.args;
  if (typeof args !== "object" || args === null) return null;
  const objective = (args as Record<string, unknown>)["objective"];
  if (typeof objective !== "string" || !objective.trim()) return null;
  return {
    objective: objective.trim(),
    label: call.toolName === "assign_task" ? "已分派" : "已提交",
  };
}

function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatToolArguments(args: unknown): string {
  if (args === null || args === undefined) return "";
  try {
    const text = JSON.stringify(args, null, 2);
    return text ?? "";
  } catch {
    return "";
  }
}

function RouterComposer({
  canSend,
  running,
  busy,
  providers,
  selectionLocked,
  selectedModel,
  abortItems,
  onModelChange,
  onSubmit,
}: {
  canSend: boolean;
  running: boolean;
  busy: boolean;
  providers: ModelProviderView[];
  selectionLocked: boolean;
  selectedModel: string;
  abortItems: MoreMenuItem[];
  onModelChange(providerId: string, model: string): void;
  onSubmit(text: string): Promise<boolean>;
}): React.JSX.Element {
  // Draft state lives here so a keystroke repaints the composer only, not the
  // whole message timeline (which can contain expensive markdown).
  const [text, setText] = useState("");

  async function submit(): Promise<void> {
    const value = text.trim();
    if (!value || busy || running || !canSend) return;
    if (await onSubmit(value)) setText("");
  }

  return (
    <div className={canSend ? "composer" : "composer disabled"}>
      <textarea
        aria-label="消息"
        rows={2}
        value={text}
        maxLength={20000}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
        placeholder={
          !canSend
            ? "连接模型后即可开始对话"
            : running
              ? "Router 正在执行，完成后可以继续描述"
              : "描述你想让 Agent 完成的事…"
        }
        disabled={busy || !canSend}
      />
      <div className="composer-bar">
        {providers.length > 0 && !selectionLocked ? (
          <Select
            aria-label="当前模型"
            className="composer-model"
            value={selectedModel}
            disabled={busy || running}
            onChange={(event) => {
              const [providerId, model] = JSON.parse(event.target.value) as [string, string];
              onModelChange(providerId, model);
            }}
          >
            {providers.flatMap((provider) =>
              provider.models.map((model) => (
                <option
                  key={`${provider.id}-${model.id}`}
                  value={JSON.stringify([provider.id, model.id])}
                >
                  {model.name ?? model.id}
                </option>
              )),
            )}
          </Select>
        ) : null}
        <span className="spacer" />
        <span className="composer-hint">Enter 发送 · Shift + Enter 换行</span>
        {running ? <MoreMenu items={abortItems} label="执行操作" /> : null}
        <button
          type="button"
          className="send"
          aria-label="发送"
          title="发送"
          disabled={busy || running || !text.trim() || !canSend}
          onClick={() => void submit()}
        >
          <Send aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
