import { Monitor, Server, Unlink } from "lucide-react";
import type { ProjectBindingView } from "@agent-in-box/protocol";
import { api } from "../api";
import { executionTargetStatusLabel, executionTargetTypeLabel } from "../format";
import { MoreMenu } from "../ui";
import { useBindingRowEdit } from "./useBindingRowEdit";

export function BindingRow({
  item,
  currentProjectId,
  archived,
  busy,
  onChanged,
  onError,
  onRequestUnbind,
}: {
  item: ProjectBindingView;
  currentProjectId: string;
  archived: boolean;
  busy: boolean;
  onChanged(): Promise<void>;
  onError(message: string | null): void;
  onRequestUnbind(item: ProjectBindingView): void;
}): React.JSX.Element {
  const { workspace, setWorkspace, rowBusy, others, update } = useBindingRowEdit({
    item,
    currentProjectId,
    onChanged,
    onError,
  });

  const isSsh = item.vm.targetKind === "ssh";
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
      <label className="field">
        <span>{isSsh ? "远端工作目录" : "项目工作目录"}</span>
        <input
          value={workspace}
          disabled={archived || busy || rowBusy}
          spellCheck={false}
          onChange={(event) => setWorkspace(event.target.value)}
        />
        {isSsh ? (
          <span className="help">
            Worker 进程目录与远程文件/命令工具都以此绑定目录为准（优先于主机默认目录）。
          </span>
        ) : null}
      </label>
      <p className={others.length ? "shared-warning" : "muted small"}>
        {others.length ? (
          <>
            共享给：{item.sharedProjects.map((project) => project.name).join("、")}
            。桌面、软件和系统状态共同影响；当前虚拟机有 {item.sharedActiveTaskCount}{" "}
            个未结束任务，跨项目串行。
          </>
        ) : (
          <>当前仅由此项目绑定；之后新增共享项目时，任务也会进入同一虚拟机串行队列。</>
        )}{" "}
        本项目在此虚拟机的活跃任务：{item.queueDepth}。活跃 Worker：{item.activeWorkers.length} 个。
      </p>
      {!archived ? (
        <div className="flex wrap">
          <button
            type="button"
            className="secondary sm"
            disabled={busy || rowBusy}
            onClick={() =>
              void update(() =>
                api.updateProjectVmBinding(currentProjectId, item.binding.id, {
                  guestWorkspacePath: workspace,
                }),
              )
            }
          >
            保存目录
          </button>
          {!item.binding.isPrimary ? (
            <button
              type="button"
              className="secondary sm"
              disabled={busy || rowBusy}
              onClick={() =>
                void update(() =>
                  api.updateProjectVmBinding(currentProjectId, item.binding.id, {
                    isPrimary: true,
                  }),
                )
              }
            >
              设为主虚拟机
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
