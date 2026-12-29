import { Image as ImageIcon } from "lucide-react";
import type { TaskTraceView } from "@agent-in-box/protocol";
import { formatDate } from "../format";
import { EmptyState, LoadingState } from "../ui";
import { SCREENSHOT_KIND_LABELS, formatFeedTime, screenshotUrl } from "./taskBoardModel";

export function ScreenshotsTab({
  taskId,
  trace,
  traceLoading,
}: {
  taskId: string;
  trace: TaskTraceView | null;
  traceLoading: boolean;
}): React.JSX.Element {
  if (!trace) {
    return traceLoading ? (
      <LoadingState label="正在读取截图…" />
    ) : (
      <EmptyState
        title="还没有截图"
        description="Worker 开始观察桌面后，截图会出现在这里。"
        icon={<ImageIcon aria-hidden="true" />}
      />
    );
  }

  if (trace.screenshots.length === 0) {
    return (
      <EmptyState
        title="还没有截图"
        description="Worker 开始观察桌面后，截图会出现在这里。"
        icon={<ImageIcon aria-hidden="true" />}
      />
    );
  }

  return (
    <>
      <div className="shots">
        {trace.screenshots
          .slice()
          .reverse()
          .map((shot) => (
            <a
              key={shot.id}
              className="shot"
              href={screenshotUrl(taskId, shot.id)}
              target="_blank"
              rel="noreferrer"
              title={
                SCREENSHOT_KIND_LABELS[shot.kind] +
                " · " +
                shot.width +
                "×" +
                shot.height +
                " · " +
                formatDate(shot.capturedAt)
              }
            >
              <img
                src={screenshotUrl(taskId, shot.id)}
                alt={SCREENSHOT_KIND_LABELS[shot.kind] + "截图"}
                loading="lazy"
              />
              <span>
                <b>{SCREENSHOT_KIND_LABELS[shot.kind]}</b>
                {formatFeedTime(shot.capturedAt)}
              </span>
            </a>
          ))}
      </div>
      <p className="xs muted">共 {trace.screenshots.length} 张截图，点击可在新窗口查看原图。</p>
    </>
  );
}
