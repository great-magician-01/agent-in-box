import type { TaskBoardItem } from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { TaskStatusPill } from "./TaskStatusPill";
import { formatRelativeTime, taskHint } from "./taskBoardModel";

export function TaskRow({
  task,
  projectName,
  vmName,
  workerName,
  selected,
  onSelect,
}: {
  task: TaskBoardItem;
  projectName: string;
  vmName: string;
  workerName: string;
  selected: boolean;
  onSelect(): void;
}): React.JSX.Element {
  return (
    <tr className={selected ? "selected" : undefined} onClick={onSelect}>
      <td>
        <TaskStatusPill status={task.status} />
      </td>
      <td>
        <button
          type="button"
          className="task-title"
          aria-current={selected ? "true" : undefined}
          title={task.objective}
          onClick={(event) => {
            event.stopPropagation();
            onSelect();
          }}
        >
          {task.objective}
        </button>
        <div className="t-meta task-hint">{taskHint(task)}</div>
      </td>
      <td>
        <div className="t-main">{projectName}</div>
        <div className="t-meta">
          {vmName} · {task.vmOsFamily === "windows" ? "Windows" : "Linux"}
        </div>
      </td>
      <td>{workerName}</td>
      <td className="t-time" title={formatDate(task.updatedAt)}>
        {formatRelativeTime(task.updatedAt)}
      </td>
    </tr>
  );
}
