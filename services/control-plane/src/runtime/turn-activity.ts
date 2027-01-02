import type { TurnActivityView } from "@agent-in-box/protocol";

/** Maximum characters of live assistant text exposed as TurnActivityView.partialText. */
export const TURN_ACTIVITY_PARTIAL_TEXT_LIMIT = 8_000;

/** Minimum spacing between live activity invalidation hints for one running turn. */
export const TURN_ACTIVITY_HINT_INTERVAL_MS = 400;

/**
 * Outbox topic for live-activity hints. It is deliberately separate from
 * "router" / "worker": only the conversation view that shows the running turn
 * should reload for it, not every listener that watches Worker or task state.
 */
export const TURN_ACTIVITY_HINT_TOPIC = "activity";

export interface TurnActivitySource {
  turnId: string | null;
  startedAt: string | null;
  lastTool: string | null;
  textBuffer: string;
}

/** Minimal sink interface so runtime state can hold a throttle in lightweight tests. */
export interface ActivityHintSink {
  notify(): void;
  clear(): void;
}

/**
 * Builds the wire view for an in-flight turn, or null when no turn is running.
 * partialText keeps the tail so the newest output is always visible.
 */
export function turnActivityView(source: TurnActivitySource): TurnActivityView | null {
  if (!source.turnId || !source.startedAt) return null;
  const buffer = source.textBuffer;
  const truncated = buffer.length > TURN_ACTIVITY_PARTIAL_TEXT_LIMIT;
  return {
    turnId: source.turnId,
    startedAt: source.startedAt,
    lastTool: source.lastTool,
    partialText: truncated ? buffer.slice(-TURN_ACTIVITY_PARTIAL_TEXT_LIMIT) : buffer,
    partialTextTruncated: truncated,
  };
}

/**
 * Coalesces high-frequency progress events into leading + trailing hints, at
 * most one per interval. emit is fire-and-forget and must handle its own errors.
 * clear() drops any pending trailing hint and timer when a turn ends.
 */
export class ActivityHintThrottle implements ActivityHintSink {
  private timer: NodeJS.Timeout | null = null;
  private trailing = false;
  private lastEmitAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly intervalMs: number,
    private readonly emit: () => Promise<unknown>,
  ) {}

  notify(): void {
    const now = Date.now();
    if (now - this.lastEmitAt >= this.intervalMs) {
      this.flush();
      return;
    }
    this.trailing = true;
    if (this.timer) return;
    const delay = Math.max(1, this.intervalMs - (now - this.lastEmitAt));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.trailing) this.flush();
    }, delay);
    this.timer.unref?.();
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.trailing = false;
  }

  private flush(): void {
    this.trailing = false;
    this.lastEmitAt = Date.now();
    void Promise.resolve()
      .then(() => this.emit())
      .catch(() => undefined);
  }
}
