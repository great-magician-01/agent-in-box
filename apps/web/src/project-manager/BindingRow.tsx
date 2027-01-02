import { useState } from "react";
import { Monitor, Server, Unlink } from "lucide-react";
import type { ProjectBindingView } from "@agent-in-box/protocol";
import { api } from "../api";
import { executionTargetStatusLabel, executionTargetTypeLabel } from "../format";
import { MoreMenu, useToast } from "../ui";
import { useBindingRowEdit } from "./useBindingRowEdit";
import { WorkspacePathField } from "./WorkspacePathField";

export function BindingRow({
  item,
  currentProjectId,
  defaultPath = "",
  archived,
  busy,
  onChanged,
  onError,
  onRequestUnbind,
}: {
  item: ProjectBindingView;
  currentProjectId: string;
  defaultPath?: string;
  archived: boolean;
  busy: boolean;
  onChanged(): Promise<void>;
  onError(message: string | null): void;
  onRequestUnbind(item: ProjectBindingView): void;
}): React.JSX.Element {
  const toast = useToast();
  const [rowError, setRowError] = useState<string | null>(null);
  const { workspace, setWorkspace, rowBusy, others, update } = useBindingRowEdit({
    item,
    currentProjectId,
    onChanged,
    onError: (message) => {
      setRowError(message);
      onError(message);
    },
  });

  const isSsh = item.vm.targetKind === "ssh";
  const disabled = archived || busy || rowBusy;
  const unchanged = workspace.trim() === item.binding.guestWorkspacePath;

  return (
    <article className="binding-card">
      <div className="binding-head">
        <span className="vm-ico" aria-hidden="true">
          {isSsh ? <Server /> : <Monitor />}
        </span>
        <div className="row-main">
          <strong>{item.vm.name}</strong>
          <span>
            {executionTargetStatusLabel(item.vm)} · {executionTargetTypeLabel(item.vm)}
          </span>
        </div>
        {item.binding.isPrimary ? (
          <span className="pill ok">{isSsh ? "主目标" : "主虚拟机"}</span>
        ) : null}
        <MoreMenu
          label={item.vm.name + " 的绑定操作"}
          items={[
            {
              id: "unbind",
              label: isSsh ? "解绑目标…" : "解绑虚拟机…",
              description: isSsh ? "不会删除 SSH 连接档案" : "不会删除虚拟机或磁盘",
              icon: Unlink,
              danger: true,
              disabled: archived || busy || rowBusy,
              onSelect: () => onRequestUnbind(item),
            },
          ]}
        />
      </div>
      <div className="field">
        <span>{isSsh ? "远端工作目录" : "项目工作目录"}</span>
        <WorkspacePathField
          projectId={currentProjectId}
          target={item.vm}
          value={workspace}
          defaultPath={defaultPath}
          onChange={setBindPathValue}
          disabled={disabled}
        />
      </div>
      {rowError ? (
        <p className="error-line small" role="alert">
          {rowError}
        </p>
      ) : null}
      {others.length ? (
        <p className="shared-warning">
          共享虚拟机：{others.map((project) => project.name).join("、")}{" "}
          也在使用这台机器。桌面、软件和系统状态共享，跨项目串行执行。
        </p>
      ) : null}
      <p className="muted small">
        {isSsh
          ? "执行目录与远程工具根目录一致；点击「恢复自动」并保存可改回按项目隔离目录。"
          : "执行目录与 Guest 内 Worker 进程目录（cwd）一致。"}{" "}
        本项目在此目标的未结束任务：{item.queueDepth} · 活跃 Worker：{item.activeWorkers.length}{" "}
        个。
      </p>
      {!archived ? (
        <div className="flex wrap">
          <button
            type="button"
            className="secondary sm"
            disabled={busy || rowBusy || unchanged}
            onClick={() =>
              void update(async () => {
                await api.updateProjectVmBinding(currentProjectId, item.binding.id, {
                  guestWorkspacePath: workspace.trim(),
                });
                toast.success("工作目录已保存；新建或重启 Worker 会话后生效");
              })
            }
          >
            {rowBusy ? "正在保存…" : "保存目录"}
          </button>
          {!item.binding.isPrimary ? (
            <button
              type="button"
              className="secondary sm"
              disabled={busy || rowBusy}
              onClick={() =>
                void update(async () => {
                  await api.updateProjectVmBinding(currentProjectId, item.binding.id, {
                    isPrimary: true,
                  });
                  toast.success(isSsh ? "已设为主目标" : "已设为主虚拟机");
                })
              }
            >
              {isSsh ? "设为主目标" : "设为主虚拟机"}
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );

  function setBindPathValue(next: string): void {
    setRowError(null);
    setWorkspace(next);
  }
}
