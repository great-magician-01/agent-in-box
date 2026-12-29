import { useState } from "react";
import type { TaskBoardItem } from "@agent-in-box/protocol";
import { api } from "../api";
import type { RunAction } from "./taskBoardModel";

export function PriorityEditor({
  task,
  busy,
  onAction,
}: {
  task: TaskBoardItem;
  busy: boolean;
  onAction: RunAction;
}): React.JSX.Element {
  const [value, setValue] = useState(task.priority);
  const editable = ["created", "waiting_resources", "waiting_vm", "queued", "blocked"].includes(
    task.status,
  );
  if (!editable) {
    return <span className="muted small">{task.priority}（仅排队时可调整）</span>;
  }
  return (
    <span className="priority-editor">
      <label>
        <span className="sr-only">任务优先级</span>
        <input
          type="number"
          min={-100}
          max={100}
          value={value}
          onChange={(event) => setValue(Number(event.target.value))}
        />
      </label>
      <button
        type="button"
        className="link-button"
        disabled={busy || value === task.priority}
        onClick={() => void onAction(() => api.setTaskPriority(task.id, value), "优先级已更新")}
      >
        保存
      </button>
    </span>
  );
}
