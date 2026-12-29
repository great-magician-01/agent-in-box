import type { Dispatch, SetStateAction } from "react";
import { MessageSquare, Monitor } from "lucide-react";
import type {
  ConversationRecord,
  ProjectBindingView,
  ProjectDetail,
  WorkerView,
} from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { EmptyState } from "../ui";
import { WorkerPanel } from "../WorkerPanel";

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
  primaryVmRunning,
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
  startConversationWorker(conversation: ConversationRecord): Promise<void>;
  conversationHasWorker(conversationId: string): boolean;
  primaryBinding: ProjectBindingView | null;
  primaryVmRunning: boolean;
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
              {detail.conversations.map((conversation) => {
                const hasWorker = conversationHasWorker(conversation.id);
                const starting = startingConversationId === conversation.id;
                return (
                  <li key={conversation.id} id={"conversation-" + conversation.id}>
                    <MessageSquare className="mini-ic" aria-hidden="true" />
                    <span className="m-main">
                      <strong className="truncate">{conversation.title}</strong>
                      <span>最近消息 {formatDate(conversation.lastMessageAt)}</span>
                    </span>
                    <span className="conversation-actions">
                      {hasWorker ? (
                        <button
                          type="button"
                          className="secondary sm"
                          disabled={busy || conversationBusy}
                          onClick={() => openConversation(conversation.id)}
                        >
                          打开对话
                        </button>
                      ) : (
                        <>
                          {!primaryBinding ? (
                            <span className="muted xs">未绑定虚拟机</span>
                          ) : !primaryVmRunning ? (
                            <span className="muted xs">虚拟机未运行</span>
                          ) : null}
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={
                              archived ||
                              busy ||
                              conversationBusy ||
                              starting ||
                              !primaryBinding ||
                              !primaryVmRunning
                            }
                            onClick={() => void startConversationWorker(conversation)}
                          >
                            {starting ? "正在启动…" : "启动 Worker"}
                          </button>
                        </>
                      )}
                    </span>
                  </li>
                );
              })}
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
