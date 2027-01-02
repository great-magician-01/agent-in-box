/* eslint-disable react-hooks/set-state-in-effect -- the elapsed timer resets when activity changes */
import { useCallback, useEffect, useState } from "react";
import type { TurnActivityView } from "@agent-in-box/protocol";
import { MarkdownContent } from "./MarkdownContent";

export function formatElapsed(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  return minutes + ":" + String(safe % 60).padStart(2, "0");
}

/** Whole seconds since the running turn started; one interval, stopped when it ends. */
export function useElapsedSeconds(startedAt: string | null | undefined): number {
  const compute = useCallback((): number => {
    if (!startedAt) return 0;
    const start = Date.parse(startedAt);
    if (Number.isNaN(start)) return 0;
    return Math.max(0, Math.floor((Date.now() - start) / 1000));
  }, [startedAt]);
  const [seconds, setSeconds] = useState(compute);

  useEffect(() => {
    setSeconds(compute());
    if (!startedAt) return;
    const timer = window.setInterval(() => setSeconds(compute()), 1000);
    return () => window.clearInterval(timer);
  }, [compute, startedAt]);

  return seconds;
}

/**
 * Live part of a running turn: the tool being called and the assistant text
 * produced so far. Callers key it by turnId so a new turn starts clean.
 */
export function LiveTurnActivity({
  activity,
  speaker = "Agent",
  toolLabel,
}: {
  activity: TurnActivityView;
  speaker?: string;
  toolLabel?: string | null;
}): React.JSX.Element | null {
  const tool = toolLabel ?? activity.lastTool;
  const partial = activity.partialText;
  if (!tool && !partial) return null;
  return (
    <div className="live-turn" data-testid="live-turn-activity">
      {tool ? (
        <p className="conv-live-tool">
          正在调用工具：<code className="live-tool">{tool}</code>
        </p>
      ) : null}
      {partial ? (
        <article className="msg assistant live-draft" aria-label="Agent 的回答">
          <span className="who">
            {speaker}
            <span className="live-tag">生成中</span>
          </span>
          <div className="bubble">
            {activity.partialTextTruncated ? (
              <span className="live-truncated">…（前面内容已省略）</span>
            ) : null}
            <MarkdownContent content={partial} />
          </div>
        </article>
      ) : null}
    </div>
  );
}
