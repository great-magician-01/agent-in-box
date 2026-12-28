/* eslint-disable react-hooks/set-state-in-effect -- worker snapshots refresh from server events */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConversationMessageRecord,
  ModelConfigurationView,
  ModelProviderView,
  ProjectDetail,
  WorkerStatus,
  WorkerView,
} from "@agent-in-box/protocol";
import { Archive, ArrowDown, Bot, MessageSquare, Send, Square } from "lucide-react";
import { api } from "./api";
import { formatDate, VM_POWER_STATE_LABELS } from "./format";
import { MarkdownContent } from "./MarkdownContent";
import { Select } from "./Select";
import { useConversationScroll } from "./useConversationScroll";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu, useToast } from "./ui";

interface WorkerPanelProps {
  project: ProjectDetail;
  revision: number;
  focusWorkerId?: string | null;
  onFocusApplied?(): void;
  focusConversationId?: string | null;
  focusComposer?: boolean;
  onFocusConversationApplied?(): void;
  onChanged(): void;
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

const MESSAGE_ROLE_LABELS: Record<ConversationMessageRecord["role"], string> = {
  user: "你",
  assistant: "Worker",
};

const MESSAGE_MODE_LABELS: Record<ConversationMessageRecord["mode"], string> = {
  prompt: "任务",
  steer: "插入当前回合",
  follow_up: "后续回合",
  event: "系统事件",
};

const ACTIVE_WORKER_STATUSES: WorkerStatus[] = ["starting", "running", "idle"];

function workerTone(status: WorkerStatus): string {
  if (status === "running") return "accent";
  if (status === "idle") return "ok";
  if (status === "failed") return "bad";
  if (status === "starting" || status === "restoring" || status === "archiving") return "warn";
  return "";
}

function pickConversationWorker(items: WorkerView[]): WorkerView | null {
  if (items.length === 0) return null;
  const active = items.filter((item) => ACTIVE_WORKER_STATUSES.includes(item.worker.status));
  const pool = active.length > 0 ? active : items;
  return (
    [...pool].sort((left, right) =>
      right.worker.createdAt.localeCompare(left.worker.createdAt),
    )[0] ?? null
  );
}

export function WorkerPanel({
  project,
  revision,
  focusWorkerId,
  onFocusApplied,
  focusConversationId = null,
  focusComposer = false,
  onFocusConversationApplied,
  onChanged,
}: WorkerPanelProps): React.JSX.Element {
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [workersProjectId, setWorkersProjectId] = useState<string | null>(null);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ConversationMessageRecord[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(true);
  const [selectedVmId, setSelectedVmId] = useState<string>(
    project.bindings.find((item) => item.binding.isPrimary)?.vm.id ??
      project.bindings[0]?.vm.id ??
      "",
  );
  const [busy, setBusy] = useState(false);
  const [loadingWorkers, setLoadingWorkers] = useState(true);
  const [workersError, setWorkersError] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [focusToken, setFocusToken] = useState(0);
  const [missingConversationId, setMissingConversationId] = useState<string | null>(null);
  const [missingStartError, setMissingStartError] = useState<string | null>(null);
  const [composerFocusToken, setComposerFocusToken] = useState(0);
  const [conversationScrollToken, setConversationScrollToken] = useState(0);
  const [providers, setProviders] = useState<ModelProviderView[]>([]);
  const [modelConfiguration, setModelConfiguration] = useState<ModelConfigurationView | null>(null);
  const [workerProvider, setWorkerProvider] = useState("");
  const [workerModel, setWorkerModel] = useState("");
  const [switchProvider, setSwitchProvider] = useState("");
  const [switchModel, setSwitchModel] = useState("");
  const [confirmKind, setConfirmKind] = useState<"abort" | "archive" | "switch" | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const pendingFocusRef = useRef<string | null>(null);
  const pendingFocusComposerRef = useRef(false);
  const onFocusConversationAppliedRef = useRef(onFocusConversationApplied);
  const toast = useToast();

  const projectId = project.project.id;

  useEffect(() => {
    onFocusConversationAppliedRef.current = onFocusConversationApplied;
  }, [onFocusConversationApplied]);

  useEffect(() => {
    let active = true;
    void api
      .modelConfiguration()
      .then((configuration) => {
        if (!active) return;
        setConfigError(null);
        setModelConfiguration(configuration);
        setProviders(configuration.providers);
        const fallback = configuration.providers.find((provider) => provider.enabled);
        const selection = configuration.selection.worker;
        setWorkerProvider((current) => current || selection?.providerId || fallback?.id || "");
        setWorkerModel((current) => current || selection?.model || fallback?.models[0]?.id || "");
      })
      .catch((cause: unknown) => {
        if (active) setConfigError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [revision, reloadToken]);

  useEffect(() => {
    setSelectedVmId((current) => {
      if (project.bindings.some((item) => item.vm.id === current)) return current;
      return (
        project.bindings.find((item) => item.binding.isPrimary)?.vm.id ??
        project.bindings[0]?.vm.id ??
        ""
      );
    });
  }, [project.bindings]);

  useEffect(() => {
    // Never show the previous project's Worker roster while the new one loads.
    setWorkers([]);
    setWorkersProjectId(null);
    setSelectedWorkerId(null);
    setMessages([]);
    setWorkersError(null);
    setMessagesError(null);
    setConfigError(null);
    setActionError(null);
    setConfirmError(null);
    setLoadingWorkers(true);
    setConfirmKind(null);
    setMissingConversationId(null);
    setMissingStartError(null);
    setComposerFocusToken(0);
    setConversationScrollToken(0);
    pendingFocusRef.current = null;
  }, [projectId]);

  useEffect(() => {
    let active = true;
    setLoadingWorkers(true);
    void api
      .workers(projectId)
      .then((items) => {
        if (!active) return;
        setWorkers(items);
        setWorkersProjectId(projectId);
        setWorkersError(null);
        setSelectedWorkerId((current) => {
          if (current && items.some((item) => item.worker.id === current)) return current;
          return items[0]?.worker.id ?? null;
        });
        const focusId = pendingFocusRef.current;
        if (!focusId) return;
        pendingFocusRef.current = null;
        const matches = items.filter((item) => item.worker.conversationId === focusId);
        const preferred = pickConversationWorker(matches);
        if (preferred) {
          setSelectedWorkerId(preferred.worker.id);
          setConversationScrollToken((value) => value + 1);
          setMissingConversationId(null);
          setMissingStartError(null);
          if (pendingFocusComposerRef.current) {
            setComposerFocusToken((value) => value + 1);
          }
        } else {
          setMissingConversationId(focusId);
        }
        document
          .getElementById("worker-panel")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
        onFocusConversationAppliedRef.current?.();
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setWorkersError(errorMessage(cause));
        if (pendingFocusRef.current) {
          pendingFocusRef.current = null;
          onFocusConversationAppliedRef.current?.();
        }
      })
      .finally(() => {
        if (active) setLoadingWorkers(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, revision, reloadToken, focusToken]);

  // A conversation focus request refetches the roster first so a Worker the
  // parent just created for that conversation is visible before we decide it
  // is missing.
  useEffect(() => {
    if (!focusConversationId) return;
    pendingFocusRef.current = focusConversationId;
    pendingFocusComposerRef.current = focusComposer;
    setFocusToken((value) => value + 1);
  }, [focusConversationId, focusComposer]);

  // The project view may set a focus request before the Worker list has
  // loaded. Apply it once the list settles, then let the parent clear it so a
  // later background refresh does not steal the operator's selection back.
  useEffect(() => {
    if (!focusWorkerId || workersProjectId !== projectId) return;
    if (loadingWorkers && workers.length === 0) return;
    if (workers.some((item) => item.worker.id === focusWorkerId)) {
      setSelectedWorkerId(focusWorkerId);
    }
    onFocusApplied?.();
  }, [focusWorkerId, workers, workersProjectId, projectId, loadingWorkers, onFocusApplied]);

  useEffect(() => {
    if (!selectedWorkerId) {
      setMessages([]);
      setMessagesError(null);
      setLoadingMessages(false);
      return;
    }
    let active = true;
    setLoadingMessages(true);
    void api
      .workerMessages(selectedWorkerId)
      .then((items) => {
        if (!active) return;
        setMessages(items);
        setMessagesError(null);
      })
      .catch((cause: unknown) => {
        if (active) setMessagesError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoadingMessages(false);
      });
    return () => {
      active = false;
    };
  }, [selectedWorkerId, revision, reloadToken]);

  // Switching Workers starts a separate conversation: stale history and a
  // draft meant for the previous Worker must not follow the selection.
  const previousWorkerId = useRef(selectedWorkerId);
  useEffect(() => {
    if (previousWorkerId.current === selectedWorkerId) return;
    previousWorkerId.current = selectedWorkerId;
    setMessages([]);
    setActionError(null);
    setMessagesError(null);
    setConfirmKind(null);
    setConfirmError(null);
  }, [selectedWorkerId]);

  const selected = workers.find((item) => item.worker.id === selectedWorkerId) ?? null;
  const running = selected?.worker.status === "running";
  const connected = selected?.runtime.connected === true;
  const enabledProviders = providers.filter((provider) => provider.enabled);
  const modelsFor = (providerId: string) =>
    enabledProviders.find((provider) => provider.id === providerId)?.models ?? [];
  const missingConversation = missingConversationId
    ? (project.conversations.find((conversation) => conversation.id === missingConversationId) ??
      null)
    : null;
  const selectedBinding = project.bindings.find((item) => item.vm.id === selectedVmId) ?? null;
  const selectedVmRunning = selectedBinding?.vm.powerState === "running";
  const panelLoadError = workersError ?? configError;

  useEffect(() => {
    if (!selected) return;
    const provider =
      selected.worker.providerId ??
      modelConfiguration?.selection.worker?.providerId ??
      enabledProviders[0]?.id ??
      "";
    setSwitchProvider(provider);
    setSwitchModel(
      selected.worker.modelId ??
        modelConfiguration?.selection.worker?.model ??
        modelsFor(provider)[0]?.id ??
        "",
    );
    // Only reset the switch draft when the selected Worker or its persisted
    // model changes, not on every provider-list revision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selected?.worker.id,
    selected?.worker.providerId,
    selected?.worker.modelId,
    modelConfiguration?.selection.worker?.providerId,
    modelConfiguration?.selection.worker?.model,
  ]);
  const canPrompt = connected && selected?.worker.status === "idle";
  const canResume =
    selected !== null && !connected && ["archived", "failed"].includes(selected.worker.status);

  const retryLoad = useCallback((): void => {
    setWorkersError(null);
    setMessagesError(null);
    setConfigError(null);
    setReloadToken((value) => value + 1);
  }, []);

  const run = useCallback(
    async (
      operation: () => Promise<unknown>,
      reportError?: (message: string | null) => void,
    ): Promise<boolean> => {
      setBusy(true);
      if (reportError) reportError(null);
      else setActionError(null);
      try {
        await operation();
        onChanged();
        return true;
      } catch (cause) {
        const message = errorMessage(cause);
        if (reportError) reportError(message);
        else setActionError(message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onChanged],
  );

  async function createWorker(): Promise<void> {
    await run(async () => {
      const created = await api.createWorker({
        projectId,
        vmId: selectedVmId,
        ...(workerProvider ? { providerId: workerProvider } : {}),
        ...(workerModel ? { model: workerModel } : {}),
      });
      setWorkers((current) => [
        ...current.filter((item) => item.worker.id !== created.worker.id),
        created,
      ]);
      setWorkersProjectId(projectId);
      setSelectedWorkerId(created.worker.id);
      setMissingConversationId(null);
      setMissingStartError(null);
      setReloadToken((value) => value + 1);
      toast.success("已启动 Worker");
    });
  }

  async function startWorkerForConversation(conversationId: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMissingStartError(null);
    setActionError(null);
    try {
      const created = await api.createWorker({ projectId, vmId: selectedVmId, conversationId });
      setWorkers((current) => [
        ...current.filter((item) => item.worker.id !== created.worker.id),
        created,
      ]);
      setWorkersProjectId(projectId);
      setSelectedWorkerId(created.worker.id);
      setMissingConversationId(null);
      setMissingStartError(null);
      setReloadToken((value) => value + 1);
      toast.success("已为会话启动 Worker");
      onChanged();
    } catch (cause) {
      setMissingStartError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function switchSelectedModel(): Promise<boolean> {
    if (!selected || !switchProvider || !switchModel) return false;
    const targetWorkerId = selected.worker.id;
    setBusy(true);
    setConfirmError(null);
    try {
      const created = await api.workerSwitchModel(targetWorkerId, {
        providerId: switchProvider,
        model: switchModel,
      });
      setWorkers((current) => [
        ...current.filter((item) => item.worker.id !== created.worker.id),
        created,
      ]);
      setWorkersProjectId(projectId);
      setSelectedWorkerId(created.worker.id);
      setReloadToken((value) => value + 1);
      toast.success("已切换到 " + switchProvider + " / " + switchModel, {
        description: "已创建新的 Worker 会话",
      });
      onChanged();
      return true;
    } catch (cause) {
      setConfirmError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function resumeWorker(
    workerId: string,
    mode: "auto" | "native" | "summary",
  ): Promise<void> {
    if (!workerId) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await api.workerResume(workerId, { mode });
      toast.success("已恢复 Worker 会话", {
        description:
          "恢复方式：" +
          (result.restoreMode === "native" ? "原生会话" : "归档摘要语义恢复") +
          (result.notice ? " — " + result.notice : ""),
      });
      onChanged();
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function submit(
    mode: "prompt" | "steer" | "follow_up",
    submittedText: string,
  ): Promise<boolean> {
    if (!selected || !submittedText.trim()) return false;
    const value = submittedText.trim();
    return run(async () => {
      if (mode === "prompt") await api.workerPrompt(selected.worker.id, { text: value });
      if (mode === "steer") await api.workerSteer(selected.worker.id, { text: value });
      if (mode === "follow_up") await api.workerFollowUp(selected.worker.id, { text: value });
    });
  }

  async function confirmAction(): Promise<void> {
    const kind = confirmKind;
    const workerId = selected?.worker.id;
    if (!kind || !workerId) {
      setConfirmKind(null);
      return;
    }
    let succeeded = false;
    if (kind === "switch") {
      succeeded = await switchSelectedModel();
    } else if (kind === "abort") {
      succeeded = await run(() => api.workerAbort(workerId, "用户停止当前执行"), setConfirmError);
    } else {
      succeeded = await run(() => api.workerArchive(workerId), setConfirmError);
    }
    if (succeeded) {
      setConfirmKind(null);
      setConfirmError(null);
    }
  }

  const confirmTitle =
    confirmKind === "switch"
      ? "切换模型并新建会话？"
      : confirmKind === "abort"
        ? "停止当前执行？"
        : "归档这个 Worker 会话？";
  const confirmDescription =
    confirmKind === "switch"
      ? "切换模型会归档当前 Worker 会话，并用新模型创建一个新的会话；历史消息仍保留在归档中。"
      : confirmKind === "abort"
        ? "正在进行的桌面操作会被立即停止，任务会收到停止原因。"
        : "会话会进入归档，可随时按原生或摘要方式恢复。";

  const lastMessage = messages.at(-1);
  const {
    scrollRef: messagesRef,
    showJump,
    onScroll,
    jumpToLatest,
  } = useConversationScroll(
    `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.content.length ?? 0}`,
    selected ? selected.worker.id + ":" + conversationScrollToken : null,
  );

  function requestConfirm(kind: "abort" | "archive" | "switch"): void {
    setConfirmError(null);
    setConfirmKind(kind);
  }

  return (
    <section id="worker-panel" className="card worker-panel" aria-labelledby="worker-panel-title">
      <div className="card-h">
        <Bot aria-hidden="true" />
        <h2 id="worker-panel-title">Worker 会话</h2>
        <span className="spacer" />
        <span className="muted small">凭据留在宿主机安全存储</span>
      </div>
      <div className="card-b stack">
        <p className="muted small">
          发送任务会创建并排入任务队列；Worker
          回合结束后任务进入阻塞，等待独立完成校验，不以模型自称完成作为成功标准。
        </p>

        {missingConversationId ? (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Bot />
            </span>
            <div>
              <strong>
                {missingConversation
                  ? "会话「" + missingConversation.title + "」还没有 Worker"
                  : "这个会话还没有 Worker"}
              </strong>
              <p>启动 Worker 后即可在这个会话里发送任务。</p>
              {!selectedVmRunning ? (
                <p className="muted small">
                  {selectedBinding
                    ? "当前所选虚拟机未运行，请先启动虚拟机后再启动 Worker。"
                    : "项目尚未绑定虚拟机，请先在「设置」标签绑定虚拟机。"}
                </p>
              ) : null}
              {missingStartError ? (
                <div className="error-line small" role="alert">
                  {missingStartError}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="secondary sm"
              disabled={busy || !selectedVmId || !selectedVmRunning}
              onClick={() => {
                if (missingConversationId) void startWorkerForConversation(missingConversationId);
              }}
            >
              启动 Worker
            </button>
          </div>
        ) : null}

        {panelLoadError ? (
          <ErrorState title="Worker 会话没有加载" message={panelLoadError} onRetry={retryLoad} />
        ) : null}
        {actionError ? <ErrorState message={actionError} /> : null}

        <p className="muted small">
          {providers.length === 0
            ? "尚未配置模型服务商。"
            : "已配置 " + providers.length + " 套模型服务商。"}{" "}
          <a className="link" href="#/settings/models">
            前往「模型与 API 配置」管理
          </a>
        </p>

        <div className="worker-create">
          <label className="field">
            <span>绑定虚拟机</span>
            <Select
              value={selectedVmId}
              onChange={(event) => setSelectedVmId(event.target.value)}
              disabled={busy || project.bindings.length === 0}
            >
              {project.bindings.length === 0 ? <option value="">暂无绑定虚拟机</option> : null}
              {project.bindings.map((binding) => (
                <option key={binding.vm.id} value={binding.vm.id}>
                  {binding.vm.name} · {VM_POWER_STATE_LABELS[binding.vm.powerState]}
                  {binding.vm.powerState !== "running" ? "（需先启动）" : ""}
                </option>
              ))}
            </Select>
          </label>
          <label className="field">
            <span>模型服务商</span>
            <Select
              value={workerProvider}
              onChange={(event) => {
                setWorkerProvider(event.target.value);
                setWorkerModel(modelsFor(event.target.value)[0]?.id ?? "");
              }}
              disabled={busy}
            >
              <option value="">默认</option>
              {enabledProviders.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.id}
                </option>
              ))}
            </Select>
          </label>
          <label className="field">
            <span>Worker 模型</span>
            <Select
              value={workerModel}
              onChange={(event) => setWorkerModel(event.target.value)}
              disabled={busy}
            >
              <option value="">默认</option>
              {modelsFor(workerProvider).map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name ?? model.id}
                </option>
              ))}
            </Select>
          </label>
          <div className="worker-create-submit">
            <button
              type="button"
              className="secondary"
              disabled={busy || !selectedVmId}
              onClick={() => void createWorker()}
            >
              启动 Worker
            </button>
          </div>
        </div>

        {panelLoadError && workers.length === 0 ? null : loadingWorkers && workers.length === 0 ? (
          <LoadingState label="正在读取 Worker 会话…" />
        ) : workers.length === 0 ? (
          <EmptyState
            icon={<Bot aria-hidden="true" />}
            title="还没有 Worker 会话"
            description="选择虚拟机与模型后启动 Worker，即可在项目中执行任务。"
          />
        ) : (
          <div className="worker-layout">
            <div className="worker-list" role="group" aria-label="Worker 列表">
              {workers.map((item, index) => (
                <button
                  key={item.worker.id}
                  type="button"
                  aria-pressed={item.worker.id === selectedWorkerId}
                  className={
                    item.worker.id === selectedWorkerId ? "worker-card selected" : "worker-card"
                  }
                  onClick={() => {
                    setMissingConversationId(null);
                    setMissingStartError(null);
                    setSelectedWorkerId(item.worker.id);
                  }}
                >
                  <span className="worker-card-head">
                    <strong>Worker {index + 1}</strong>
                    <span className={"pill " + workerTone(item.worker.status)}>
                      {WORKER_STATUS_LABELS[item.worker.status]}
                    </span>
                  </span>
                  <span className="muted xs">
                    {item.runtime.connected ? "已连接" : "未连接"} ·{" "}
                    {item.worker.engineVersion ? "引擎 " + item.worker.engineVersion : "版本未知"}
                  </span>
                  {item.worker.lastErrorMessage ? (
                    <span className="error-line xs">{item.worker.lastErrorMessage}</span>
                  ) : null}
                </button>
              ))}
            </div>

            <div className="worker-conversation">
              {selected ? (
                <div className="worker-meta">
                  <div className="flex wrap">
                    <span className={"pill " + workerTone(selected.worker.status)}>
                      {WORKER_STATUS_LABELS[selected.worker.status]}
                    </span>
                    <span className="muted small">
                      {selected.runtime.connected ? "运行时已连接" : "运行时未连接"}
                    </span>
                    <span className="muted small">
                      模型：{selected.worker.providerId ?? "默认"} /{" "}
                      {selected.worker.modelId ?? "默认"}
                    </span>
                    <span className="muted small">
                      归档：{selected.worker.agentSessionRef ? "已保存引用" : "无"}
                      {selected.runtime.restoreMode
                        ? " · 恢复方式：" +
                          (selected.runtime.restoreMode === "native" ? "原生" : "摘要")
                        : ""}
                    </span>
                  </div>
                  <div className="worker-switch-model">
                    <label className="field">
                      <span>切换服务商</span>
                      <Select
                        value={switchProvider}
                        onChange={(event) => {
                          setSwitchProvider(event.target.value);
                          setSwitchModel(modelsFor(event.target.value)[0]?.id ?? "");
                        }}
                        disabled={busy || selected.worker.status !== "idle"}
                      >
                        {enabledProviders.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.id}
                          </option>
                        ))}
                      </Select>
                    </label>
                    <label className="field">
                      <span>切换模型</span>
                      <Select
                        value={switchModel}
                        onChange={(event) => setSwitchModel(event.target.value)}
                        disabled={busy || selected.worker.status !== "idle"}
                      >
                        {modelsFor(switchProvider).map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.name ?? model.id}
                          </option>
                        ))}
                      </Select>
                    </label>
                    <button
                      type="button"
                      className="secondary sm"
                      disabled={
                        busy || selected.worker.status !== "idle" || !switchProvider || !switchModel
                      }
                      onClick={() => requestConfirm("switch")}
                    >
                      切换模型（归档并新建会话）
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="worker-message-wrap">
                <div
                  className="worker-messages"
                  ref={messagesRef}
                  onScroll={onScroll}
                  aria-live="polite"
                >
                  <div className="worker-messages-inner">
                    {messagesError ? (
                      <ErrorState
                        title="会话消息没有加载"
                        message={messagesError}
                        onRetry={retryLoad}
                      />
                    ) : loadingMessages && messages.length === 0 ? (
                      <LoadingState label="正在读取会话消息…" />
                    ) : messages.length === 0 ? (
                      <EmptyState
                        icon={<MessageSquare aria-hidden="true" />}
                        title="还没有消息"
                        description="发送任务后，Worker 的回合记录会显示在这里。"
                      />
                    ) : (
                      messages.map((message) => (
                        <article key={message.id} className={"chat-message " + message.role}>
                          <span className="chat-role">
                            {MESSAGE_ROLE_LABELS[message.role]} ·{" "}
                            {MESSAGE_MODE_LABELS[message.mode]} · {formatDate(message.createdAt)}
                          </span>
                          <MarkdownContent content={message.content} />
                        </article>
                      ))
                    )}
                  </div>
                </div>
                {showJump ? (
                  <button type="button" className="worker-jump" onClick={jumpToLatest}>
                    <ArrowDown aria-hidden="true" />
                    回到最新
                  </button>
                ) : null}
              </div>

              <WorkerTaskComposer
                key={projectId + ":" + (selected?.worker.id ?? "")}
                connected={connected}
                running={running}
                canPrompt={canPrompt}
                canResume={canResume}
                busy={busy}
                focusToken={composerFocusToken}
                onSubmit={submit}
                onResume={(mode) => void resumeWorker(selected?.worker.id ?? "", mode)}
                onConfirm={requestConfirm}
              />

              <p className="muted xs">
                停止当前执行会中止正在进行的桌面操作；取消整个任务请到任务看板。
              </p>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmKind !== null}
        title={confirmTitle}
        description={confirmDescription}
        confirmLabel={
          confirmKind === "switch"
            ? "切换并新建"
            : confirmKind === "abort"
              ? "停止执行"
              : "归档会话"
        }
        busyLabel={
          confirmKind === "switch"
            ? "正在切换…"
            : confirmKind === "abort"
              ? "正在停止…"
              : "正在归档…"
        }
        danger
        busy={busy}
        error={confirmError}
        onConfirm={() => void confirmAction()}
        onCancel={() => {
          setConfirmKind(null);
          setConfirmError(null);
        }}
      />
    </section>
  );
}

function WorkerTaskComposer({
  connected,
  running,
  canPrompt,
  canResume,
  busy,
  focusToken,
  onSubmit,
  onResume,
  onConfirm,
}: {
  connected: boolean;
  running: boolean;
  canPrompt: boolean;
  canResume: boolean;
  busy: boolean;
  focusToken: number;
  onSubmit(mode: "prompt" | "steer" | "follow_up", text: string): Promise<boolean>;
  onResume(mode: "auto" | "summary"): void;
  onConfirm(kind: "abort" | "archive"): void;
}): React.JSX.Element {
  // Draft text is local so typing does not rerender the message history.
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (focusToken > 0) textareaRef.current?.focus();
  }, [focusToken]);

  async function submit(mode: "prompt" | "steer" | "follow_up"): Promise<void> {
    const value = text.trim();
    if (!value || busy) return;
    if (await onSubmit(mode, value)) setText("");
  }

  return (
    <>
      <label className="field">
        <span>任务描述</span>
        <textarea
          ref={textareaRef}
          rows={3}
          value={text}
          maxLength={4000}
          onChange={(event) => setText(event.target.value)}
          placeholder="描述要在虚拟机桌面上完成的任务"
          disabled={busy || !connected}
        />
      </label>

      <div className="worker-composer">
        {running ? (
          <button
            type="button"
            className="danger sm"
            disabled={busy || !connected}
            onClick={() => onConfirm("abort")}
          >
            停止当前执行
          </button>
        ) : null}
        {canResume ? (
          <>
            <button
              type="button"
              className="secondary sm"
              disabled={busy}
              onClick={() => onResume("auto")}
            >
              恢复会话
            </button>
            <button
              type="button"
              className="ghost sm"
              disabled={busy}
              onClick={() => onResume("summary")}
            >
              按摘要恢复
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="secondary sm"
          disabled={busy || !running || !text.trim()}
          onClick={() => void submit("steer")}
        >
          插入当前回合
        </button>
        <button
          type="button"
          className="secondary sm"
          disabled={busy || !connected || !text.trim()}
          onClick={() => void submit("follow_up")}
        >
          加入后续回合
        </button>
        <span className="spacer" />
        <MoreMenu
          label="Worker 危险操作"
          items={[
            {
              id: "abort",
              label: "停止当前执行",
              description: "停止正在进行的桌面操作",
              icon: Square,
              danger: true,
              disabled: busy || !connected || !running,
              onSelect: () => onConfirm("abort"),
            },
            {
              id: "archive",
              label: "归档 Worker 会话",
              description: "保留归档，可随时恢复",
              icon: Archive,
              danger: true,
              disabled: busy || !connected || running,
              onSelect: () => onConfirm("archive"),
            },
          ]}
        />
        <button
          type="button"
          className="send-btn"
          aria-label={running ? "Worker 正在执行" : "发送任务"}
          title={running ? "Worker 正在执行" : "发送任务"}
          disabled={busy || !canPrompt || !text.trim()}
          onClick={() => void submit("prompt")}
        >
          <Send aria-hidden="true" />
        </button>
      </div>
    </>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
