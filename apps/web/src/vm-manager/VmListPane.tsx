import type { TaskStreamState, VmInstanceView, VmListResponse } from "@agent-in-box/protocol";
import { Plus, Server, Sparkles, Terminal as TerminalIcon } from "lucide-react";
import { EmptyState, ErrorState, LoadingState, ScrollArea } from "../ui";
import { QUICK_PREPARE_LABEL } from "./types";
import { VmListItem } from "./VmListItem";

export function VmListPane({
  items,
  vms,
  vmsLoading,
  vmsError,
  supervisorAvailable,
  taskStreamState,
  autoRefresh,
  selectedVmId,
  retryVms,
  openManualCreate,
  triggerQuickPrepare,
  quickPrepareDisabledReason = null,
  quickPrepareBusy = false,
  selectVm,
  onAddSsh,
}: {
  items: VmInstanceView[];
  vms: VmListResponse | null;
  vmsLoading: boolean;
  vmsError: string | null;
  supervisorAvailable: boolean;
  taskStreamState: TaskStreamState;
  autoRefresh: boolean;
  selectedVmId: string;
  retryVms(): Promise<void>;
  openManualCreate(): void;
  triggerQuickPrepare(): void;
  quickPrepareDisabledReason?: string | null;
  quickPrepareBusy?: boolean;
  selectVm(view: VmInstanceView): void;
  onAddSsh?: () => void;
}): React.JSX.Element {
  return (
    <ScrollArea className="col scroll vm-list-col" aria-label="执行环境列表">
      <div className="vm-list-head">
        <span className="vm-list-title">执行环境</span>
        <span className="pill">{items.length}</span>
        {autoRefresh && (
          <span className="muted xs vm-list-live" role="status">
            自动刷新中
          </span>
        )}
      </div>
      {taskStreamState === "reconnecting" && (
        <p className="muted xs vm-list-note" role="status">
          任务事件重连中；恢复后完整同步。
        </p>
      )}
      {vmsError && (
        <div className="vm-list-error">
          <ErrorState
            title="暂时无法读取虚拟机状态"
            message="请确认本地服务正在运行，然后重试。"
            onRetry={() => void retryVms()}
          />
          <details className="vm-tech">
            <summary>技术详情</summary>
            <code>{vmsError}</code>
          </details>
        </div>
      )}
      {vmsLoading && vms === null && !vmsError && <LoadingState label="正在读取虚拟机…" />}
      {!vmsLoading && items.length === 0 && !vmsError && (
        <EmptyState
          title={supervisorAvailable ? "还没有虚拟机" : "虚拟机服务未连接"}
          description={
            supervisorAvailable
              ? "创建后可随时启动；「创建并启动」会立即开始初始化。"
              : "连接本地服务后即可创建和启动虚拟机。"
          }
          icon={<Server />}
          action={
            <>
              <button
                type="button"
                className="primary"
                onClick={triggerQuickPrepare}
                disabled={
                  !supervisorAvailable || Boolean(quickPrepareDisabledReason) || quickPrepareBusy
                }
                title={quickPrepareDisabledReason ?? undefined}
              >
                <Sparkles aria-hidden="true" />
                {QUICK_PREPARE_LABEL}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => openManualCreate()}
                disabled={!supervisorAvailable}
              >
                <Plus aria-hidden="true" />
                自定义创建
              </button>
              {onAddSsh ? (
                <button type="button" className="secondary" onClick={onAddSsh}>
                  <TerminalIcon aria-hidden="true" />
                  添加 SSH 远程主机
                </button>
              ) : null}
            </>
          }
        />
      )}
      {items.map((view) => (
        <VmListItem
          key={view.vm.id}
          view={view}
          selected={view.vm.id === selectedVmId}
          supervisorAvailable={supervisorAvailable}
          onSelect={selectVm}
        />
      ))}
    </ScrollArea>
  );
}
