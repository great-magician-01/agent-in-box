import { useState, type Dispatch, type SetStateAction } from "react";
import { MessageSquare, Monitor } from "lucide-react";
import type {
  ConversationRecord,
  ProjectBindingView,
  ProjectDetail,
  WorkerView,
} from "@agent-in-box/protocol";
import { executionTargetStatusLabel, formatDate } from "../format";
import { vmWorkerStartGate } from "../vm-provisioning-gate";
import { api } from "../api";
import { EmptyState } from "../ui";
import { Select } from "../Select";
import { WorkerPanel } from "../WorkerPanel";

function bindingOptionLabel(
  binding: ProjectBindingView,
  conflictTargetName?: string | null,
): string {
  if (conflictTargetName) {
    return `${binding.vm.name} · SSH 主机（会话已在「${conflictTargetName}」运行 Worker）`;
  }
  if (binding.vm.targetKind === "ssh") {
    const status =
      binding.vm.powerState === "running"
        ? "已连接"
        : binding.vm.powerState === "starting"
          ? "连接中（启动时自动连接并复用进度）"
          : binding.vm.powerState === "error"
            ? "连接异常（启动时自动重试连接）"
            : "未连接（启动时自动连接）";
    return `${binding.vm.name} · SSH 主机 · ${status}`;
  }
  const optionSuffix = vmWorkerStartGate(binding.vm).optionSuffix;
  return `${binding.vm.name} · ${executionTargetStatusLabel(binding.vm)}${optionSuffix}`;
}

/** One conversation row with its own execution target selection state. */
function ConversationSessionRow({
  conversation,
  hasWorker,
  starting,
  startingProgressMessage,
  archived,
  busy,
  conversationBusy,
  bindings,
  defaultVmId,
  workers,
  openConversation,
  startConversationWorker,
  onRetryVmProvisioning,
  retryingProvisioningVmId,
  onRefreshState,
}: {
  conversation: ConversationRecord;
  hasWorker: boolean;
  starting: boolean;
  startingProgressMessage?: string | null;
  archived: boolean;
  busy: boolean;
  conversationBusy: boolean;
  bindings: ProjectBindingView[];
  defaultVmId: string;
  workers: WorkerView[];
  openConversation(conversationId: string): void;
  startConversationWorker(conversation: ConversationRecord, vmId?: string): Promise<void>;
  onRetryVmProvisioning: (vmId: string) => Promise<boolean>;
  retryingProvisioningVmId?: string | null;
  onRefreshState: () => Promise<void>;
}): React.JSX.Element {
  const [chosenVmId, setChosenVmId] = useState(defaultVmId);
  const [rowRetrying, setRowRetrying] = useState(false);
  const selectedBinding =
    bindings.find((binding) => binding.vm.id === chosenVmId) ??
    bindings.find((binding) => binding.vm.id === defaultVmId) ??
    bindings[0] ??
    null;

  const conversationActiveWorkers = workers.filter(
    (w) => w.worker.conversationId === conversation.id && w.worker.archivedAt == null,
  );
  // Matches backend single-session-single-host guard: starting a NEW SSH worker
  // on another target fails if conversation already has a worker on another host.
  const conflictTargetFor = (binding: ProjectBindingView): string | null => {
    if (binding.vm.targetKind !== "ssh") return null;
    const other = conversationActiveWorkers.find((w) => w.worker.vmId !== binding.vm.id);
    if (!other) return null;
    return bindings.find((b) => b.vm.id === other.worker.vmId)?.vm.name ?? other.worker.vmId;
  };

  const effectiveVmId = selectedBinding?.vm.id ?? "";
  const selectedConflictName = selectedBinding ? conflictTargetFor(selectedBinding) : null;
  const isSsh = selectedBinding?.vm.targetKind === "ssh";
  const targetRunning = selectedBinding?.vm.powerState === "running";
  const targetPower = selectedBinding?.vm.powerState;
  const targetStartingOrStopping = targetPower === "starting" || targetPower === "stopping";
  const localGate = selectedBinding && !isSsh ? vmWorkerStartGate(selectedBinding.vm) : null;
  const provisioningBlocked =
    localGate?.kind === "provisioning_in_progress" || localGate?.kind === "provisioning_failed";
  // SSH targets auto-connect on Worker start; local VMs must be running AND finished (or legacy plain).
  const canStart =
    Boolean(selectedBinding && (isSsh || targetRunning) && !provisioningBlocked) &&
    !selectedConflictName;

  async function retryRowProvisioning(vmId: string): Promise<void> {
    setRowRetrying(true);
    try {
      await onRetryVmProvisioning(vmId);
    } finally {
      setRowRetrying(false);
    }
  }

  return (
    <li id={"conversation-" + conversation.id}>
      <MessageSquare className="mini-ic" aria-hidden="true" />
      <span className="m-main">
        <strong className="truncate">{conversation.title}</strong>
        <span>最近消息 {formatDate(conversation.lastMessageAt)}</span>
      </span>
      <span className="conversation-actions flex wrap" style={{ alignItems: "center", gap: 8 }}>
        {hasWorker ? (
          <button
            type="button"
            className="secondary sm"
            disabled={busy || conversationBusy}
            onClick={() => openConversation(conversation.id)}
          >
            打开对话
          </button>
        ) : bindings.length === 0 ? (
          <>
            <span className="muted xs">未绑定虚拟机</span>
            <button type="button" className="secondary sm" disabled>
              启动 Worker
            </button>
          </>
        ) : (
          <>
            <span className="conversation-target-select">
              <Select
                aria-label={`${conversation.title} 执行目标`}
                value={effectiveVmId}
                disabled={archived || busy || conversationBusy || starting}
                onChange={(event) => setChosenVmId(event.target.value)}
              >
                {bindings.map((binding) => {
                  const conflictName = conflictTargetFor(binding);
                  return (
                    <option
                      key={binding.vm.id}
                      value={binding.vm.id}
                      disabled={Boolean(conflictName)}
                    >
                      {bindingOptionLabel(binding, conflictName)}
                    </option>
                  );
                })}
              </Select>
            </span>
            {selectedConflictName ? (
              <span className="muted xs" role="note">
                会话已在「{selectedConflictName}」上有 Worker，单会话单主机；请选原目标或新建会话
              </span>
            ) : !canStart ? (
              <span
                className="muted xs"
                title={provisioningBlocked ? (localGate?.reason ?? undefined) : undefined}
              >
                {provisioningBlocked
                  ? (localGate?.shortHint ?? "初始化未完成")
                  : targetStartingOrStopping
                    ? "虚拟机状态切换中，请稍候"
                    : "虚拟机未运行"}
              </span>
            ) : null}
            {!selectedConflictName && isSsh && !targetRunning ? (
              <span className="muted xs">
                {targetPower === "error"
                  ? "SSH 主机 · 连接异常（启动时自动重试）"
                  : targetPower === "starting"
                    ? "SSH 主机 · 正在连接中（自动复用进度）"
                    : "SSH 主机 · 未连接（启动时自动连接）"}
              </span>
            ) : null}
            {starting && startingProgressMessage ? (
              <span className="muted xs" role="status">
                {startingProgressMessage}
              </span>
            ) : null}
            <button
              type="button"
              className="secondary sm"
              disabled={
                archived || busy || conversationBusy || starting || !selectedBinding || !canStart
              }
              onClick={() => void startConversationWorker(conversation, effectiveVmId)}
            >
              {starting
                ? "正在启动…"
                : isSsh && !targetRunning
                  ? "连接并启动 Worker"
                  : "启动 Worker"}
            </button>
            {provisioningBlocked &&
            !selectedConflictName &&
            selectedBinding &&
            localGate?.kind === "provisioning_failed" ? (
              <button
                type="button"
                className="secondary sm"
                disabled={rowRetrying || retryingProvisioningVmId === selectedBinding.vm.id}
                onClick={() => void retryRowProvisioning(selectedBinding.vm.id)}
              >
                {rowRetrying || retryingProvisioningVmId === selectedBinding.vm.id
                  ? "正在重新初始化…"
                  : "重试初始化"}
              </button>
            ) : null}
            {provisioningBlocked && !selectedConflictName ? (
              <button type="button" className="ghost sm" onClick={() => void onRefreshState()}>
                刷新状态
              </button>
            ) : null}
          </>
        )}
      </span>
    </li>
  );
}

export function SessionsPanel({
  detail,
  archived,
  busy,
  sessionCount,
  sessionActionError,
  conversationBusy,
  startingConversationId,
  startingProgressMessage = null,
  openConversationDialog,
  openConversation,
  startConversationWorker,
  conversationHasWorker,
  primaryBinding,
  workers,
  workersProjectId,
  loadingWorkers,
  workersError,
  setWorkers,
  reloadWorkers,
  revision,
  focusWorkerId,
  onWorkerFocusApplied,
  focusRequest,
  handleFocusConversationApplied,
  onChanged,
  onRetryVmProvisioning,
  retryingProvisioningVmId = null,
}: {
  detail: ProjectDetail;
  archived: boolean;
  busy: boolean;
  sessionCount: number;
  sessionActionError: string | null;
  conversationBusy: boolean;
  startingConversationId: string | null;
  startingProgressMessage?: string | null;
  openConversationDialog(): void;
  openConversation(conversationId: string): void;
  startConversationWorker(conversation: ConversationRecord, vmId?: string): Promise<void>;
  conversationHasWorker(conversationId: string): boolean;
  primaryBinding: ProjectBindingView | null;
  /** Kept optional for compatibility; per-row SSH targets auto-connect. */
  primaryVmRunning?: boolean;
  workers: WorkerView[];
  workersProjectId: string | null;
  loadingWorkers: boolean;
  workersError: string | null;
  setWorkers: Dispatch<SetStateAction<WorkerView[]>>;
  reloadWorkers(): void;
  revision: number;
  focusWorkerId?: string | null;
  onWorkerFocusApplied(): void;
  focusRequest: { conversationId: string; focusComposer: boolean } | null;
  handleFocusConversationApplied(): void;
  onChanged(): Promise<void>;
  onRetryVmProvisioning?: (vmId: string) => Promise<boolean>;
  retryingProvisioningVmId?: string | null;
}): React.JSX.Element {
  const defaultVmId = primaryBinding?.vm.id ?? "";
  const retryProvisioning =
    onRetryVmProvisioning ??
    (async (vmId: string): Promise<boolean> => {
      try {
        await api.startVm(vmId, { timeoutMs: 60_000 });
        await onChanged();
        return true;
      } catch {
        return false;
      }
    });

  return (
    <>
      <section className="card">
        <div className="card-h">
          <MessageSquare aria-hidden="true" />
          <h2>项目会话</h2>
          <span className="spacer" />
          <span className="muted small">{sessionCount} 个会话</span>
        </div>
        <div className="card-b stack">
          {sessionActionError ? (
            <div className="notice" role="alert">
              {sessionActionError}
            </div>
          ) : null}
          {detail.conversations.length === 0 ? (
            <EmptyState
              icon={<MessageSquare aria-hidden="true" />}
              title="还没有会话"
              description="新建会话后，可以在会话里启动 Worker 并发送任务。"
              action={
                !archived ? (
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={conversationBusy}
                    onClick={openConversationDialog}
                  >
                    新建会话
                  </button>
                ) : undefined
              }
            />
          ) : (
            <ul className="mini-list">
              {detail.conversations.map((conversation) => (
                <ConversationSessionRow
                  key={conversation.id}
                  conversation={conversation}
                  hasWorker={conversationHasWorker(conversation.id)}
                  starting={startingConversationId === conversation.id}
                  startingProgressMessage={
                    startingConversationId === conversation.id ? startingProgressMessage : null
                  }
                  archived={archived}
                  busy={busy}
                  conversationBusy={conversationBusy}
                  bindings={detail.bindings}
                  defaultVmId={defaultVmId}
                  workers={workers}
                  openConversation={openConversation}
                  startConversationWorker={startConversationWorker}
                  onRetryVmProvisioning={retryProvisioning}
                  retryingProvisioningVmId={retryingProvisioningVmId}
                  onRefreshState={onChanged}
                />
              ))}
            </ul>
          )}
          {archived ? <p className="muted small">项目已归档，恢复后才能新建会话。</p> : null}
        </div>
      </section>

      {!archived ? (
        <WorkerPanel
          project={detail}
          revision={revision}
          workers={workers}
          workersProjectId={workersProjectId}
          loadingWorkers={loadingWorkers}
          workersError={workersError}
          setWorkers={setWorkers}
          onReloadWorkers={reloadWorkers}
          focusWorkerId={focusWorkerId ?? null}
          onFocusApplied={onWorkerFocusApplied}
          focusConversationId={focusRequest?.conversationId ?? null}
          focusComposer={focusRequest?.focusComposer ?? false}
          onFocusConversationApplied={handleFocusConversationApplied}
          onChanged={onChanged}
        />
      ) : (
        <section className="card">
          <div className="card-h">
            <Monitor aria-hidden="true" />
            <h2>Worker 会话</h2>
          </div>
          <div className="card-b">
            <EmptyState
              icon={<Monitor aria-hidden="true" />}
              title="项目已归档"
              description="恢复项目后，Worker 会话与执行记录会重新可用。"
            />
          </div>
        </section>
      )}
    </>
  );
}
