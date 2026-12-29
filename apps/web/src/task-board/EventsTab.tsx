import type { TaskEventRecord } from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { EmptyState } from "../ui";
import {
  TASK_EVENT_LABELS,
  describeTaskEvent,
  formatFeedTime,
  taskEventCategory,
} from "./taskBoardModel";

export function EventsTab({
  events,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  events: TaskEventRecord[];
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder(): void;
}): React.JSX.Element {
  if (events.length === 0) {
    return <EmptyState title="还没有事件" description="任务状态变化会记录在这里。" />;
  }

  return (
    <>
      {hasOlder ? (
        <div className="tasks-pager">
          <button
            type="button"
            className="secondary sm"
            disabled={loadingOlder}
            aria-busy={loadingOlder}
            onClick={onLoadOlder}
          >
            {loadingOlder ? "正在加载更早的事件…" : "加载更早"}
          </button>
          <span className="xs muted">更早的记录会显示在列表顶部</span>
        </div>
      ) : null}

      <ul className="tasks-feed">
        {events.map((event) => {
          const description = describeTaskEvent(event);
          return (
            <li key={event.id}>
              <span className="f-time" title={formatDate(event.createdAt)}>
                {formatFeedTime(event.createdAt)}
              </span>
              <span className="f-text">
                <strong>{TASK_EVENT_LABELS[event.type] ?? "任务事件"}</strong>
                {description ? <span>{description}</span> : null}
              </span>
              <span className="pill">{taskEventCategory(event.type)}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
