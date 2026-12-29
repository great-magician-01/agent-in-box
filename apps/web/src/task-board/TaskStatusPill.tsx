import type { TaskStatus } from "@agent-in-box/protocol";
import { TASK_STATUS_LABELS } from "../format";
import { pillClass } from "../statusTone";
import { STATUS_TONES } from "./taskBoardModel";

export function TaskStatusPill({ status }: { status: TaskStatus }): React.JSX.Element {
  return <span className={pillClass(STATUS_TONES[status])}>{TASK_STATUS_LABELS[status]}</span>;
}
