import { useState, type Dispatch, type SetStateAction } from "react";
import { MessageSquare, Monitor } from "lucide-react";
import type {
  ConversationRecord,
  ProjectBindingView,
  ProjectDetail,
  WorkerView,
} from "@agent-in-box/protocol";
import { executionTargetStatusLabel, formatDate } from "../format";
import { EmptyState } from "../ui";
import { Select } from "../Select";
import { WorkerPanel } from "../WorkerPanel";

function bindingOptionLabel(binding: ProjectBindingView): string {
  if (binding.vm.targetKind === "ssh") {
    return `${binding.vm.name} · SSH 主机 · ${
      binding.vm.powerState === "running" ? "已连接" : "未连接（启动时自动连接）"
    }`;
  }
  return `${binding.vm.name} · ${executionTargetStatusLabel(binding.vm)}`;
}

/** One conversation row with its own execution target selection state. */
function ConversationSessionRow({
  conversation,
  hasWorker,
  starting,
  archived,
  busy,
  conversationBusy,
  bindings,
  defaultVmId,
  openConversation,
  startConversationWorker,
}: {
  conversation: ConversationRecord;
  hasWorker: boolean;
  starting: boolean;
  archived: boolean;
  busy: boolean;
  conversationBusy: boolean;
  bindings: ProjectBindingView[];
  defaultVmId: string;
  openConversation(conversationId: string): void;
  startConversationWorker(conversation: ConversationRecord, vmId?: string): Promise<void>;
}): React.JSX.Element {
  const [chosenVmId, setChosenVmId] = useState(defaultVmId);
  const selectedBinding =
    bindings.find((binding) => binding.vm.id === chosenVmId) ??
    bindings.find((binding) => binding.vm.id === defaultVmId) ??
    bindings[0] ??
    null;
  const effectiveVmId = selectedBinding?.vm.id ?? "";
  const isSsh = selectedBinding?.vm.targetKind === "ssh";
  const targetRunning = selectedBinding?.vm.powerState === "running";
  // SSH targets auto-connect on Worker start; local VMs must already be running.
  const canStart = Boolean(selectedBinding && (isSsh || targetRunning));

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
                {bindings.map((binding) => (
                  <option key={binding.vm.id} value={binding.vm.id}>
                    {bindingOptionLabel(binding)}
                  </option>
                ))}
              </Select>
            </span>
            {!canStart ? <span className="muted xs">虚拟机未运行</span> : null}
            {isSsh && !targetRunning ? (
              <span className="muted xs">SSH 主机 · 未连接（启动时自动连接）</span>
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
}: {
  detail: ProjectDetail;
  archived: boolean;
  busy: boolean;
  sessionCount: number;
  sessionActionError: string | null;
  conversationBusy: boolean;
  startingConversationId: string | null;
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
}): React.JSX.Element {
  const defaultVmId = primaryBinding?.vm.id ?? "";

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
                  archived={archived}
                  busy={busy}
                  conversationBusy={conversationBusy}
                  bindings={detail.bindings}
                  defaultVmId={defaultVmId}
                  openConversation={openConversation}
                  startConversationWorker={startConversationWorker}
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
          onChanged={() => {
            void onChanged();
          }}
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
