import { Archive } from "lucide-react";
import type { TaskBoardItem, VmInstanceRecord } from "@agent-in-box/protocol";
import { formatDate, TASK_STATUS_LABELS } from "../format";
import { EmptyState } from "../ui";
import { cx, taskTone } from "./projectManagerModel";

export function TasksPanel({
  tasks,
  vms,
  onOpenTask,
}: {
  tasks: TaskBoardItem[];
  vms: VmInstanceRecord[];
  onOpenTask(taskId: string): void;
}): React.JSX.Element {
  const vmNames = new Map(vms.map((vm) => [vm.id, vm.name]));
  const sorted = [...tasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  return (
    <section className="card">
      <div className="card-h">
        <Archive aria-hidden="true" />
        <h2>项目任务</h2>
        <span className="spacer" />
        <span className="muted small">{tasks.length} 个任务</span>
      </div>
      <div className="card-b tight">
        {sorted.length === 0 ? (
          <EmptyState
            icon={<Archive aria-hidden="true" />}
            title="还没有任务"
            description="任务由 Worker 会话创建，执行进度会显示在这里。"
          />
        ) : (
          <ul className="mini-list">
            {sorted.map((task) => (
              <li key={task.id}>
                <span className={cx("pill", taskTone(task.status))}>
                  {TASK_STATUS_LABELS[task.status]}
                </span>
                <span className="m-main">
                  <strong className="truncate">{task.objective}</strong>
                  <span>
                    {vmNames.get(task.vmId) ?? "未知虚拟机"} · 更新于 {formatDate(task.updatedAt)}
                  </span>
                </span>
                <button type="button" className="ghost sm" onClick={() => onOpenTask(task.id)}>
                  查看
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
