import { Logger } from "@nestjs/common";

export interface PeriodicTaskOptions {
  /** Stable task name used in logs, diagnostics and the global registry. */
  name: string;
  intervalMs: number;
  /** Delay before the first run; defaults to intervalMs, matching setInterval. */
  startDelayMs?: number;
  /** Also run once on the next macrotask after start(). */
  runImmediately?: boolean;
  /**
   * A run at or above this duration logs a warning. Defaults to
   * max(intervalMs, 5000); 0 disables slow-run warnings.
   */
  slowThresholdMs?: number;
  logger?: Logger;
  task: () => unknown | Promise<unknown>;
}

export interface PeriodicTaskSnapshot {
  name: string;
  intervalMs: number;
  active: boolean;
  runs: number;
  failures: number;
  skipped: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  maxDurationMs: number | null;
  lastError: string | null;
}

const registry = new Map<string, PeriodicTask>();

/** Every background task registered in this process, for diagnostics and tests. */
export function periodicTaskSnapshots(): PeriodicTaskSnapshot[] {
  return [...registry.values()]
    .map((task) => task.snapshot())
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * One periodically running background job. It owns the timer lifecycle, skips
 * a tick while the previous run is still in flight, measures run duration and
 * catches/reports failures so one background loop cannot crash the process or
 * disappear silently. Timers are unref'd so maintenance never keeps the
 * control plane alive.
 */
export class PeriodicTask {
  private readonly name: string;
  private readonly intervalMs: number;
  private readonly startDelayMs: number;
  private readonly runImmediately: boolean;
  private readonly slowThresholdMs: number;
  private readonly logger: Logger;
  private readonly task: () => unknown | Promise<unknown>;
  private active = false;
  private delayTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private immediateTimer: NodeJS.Timeout | null = null;
  private running = false;
  private runs = 0;
  private failures = 0;
  private skipped = 0;
  private lastStartedAt: string | null = null;
  private lastFinishedAt: string | null = null;
  private lastDurationMs: number | null = null;
  private maxDurationMs: number | null = null;
  private lastError: string | null = null;

  constructor(options: PeriodicTaskOptions) {
    this.name = options.name;
    this.intervalMs = Math.max(1, options.intervalMs);
    this.startDelayMs = Math.max(0, options.startDelayMs ?? this.intervalMs);
    this.runImmediately = options.runImmediately === true;
    this.slowThresholdMs =
      options.slowThresholdMs === undefined
        ? Math.max(this.intervalMs, 5_000)
        : Math.max(0, options.slowThresholdMs);
    this.logger = options.logger ?? new Logger(`PeriodicTask:${this.name}`);
    this.task = options.task;
  }

  /** Idempotent; a stopped task can be started again (lazy workers). */
  start(): void {
    if (this.active) return;
    this.active = true;
    registry.set(this.name, this);
    if (this.runImmediately) {
      this.immediateTimer = setTimeout(() => {
        this.immediateTimer = null;
        if (this.active) void this.fire();
      }, 0);
      this.immediateTimer.unref();
    }
    this.delayTimer = setTimeout(() => {
      this.delayTimer = null;
      if (!this.active) return;
      void this.fire();
      if (!this.active) return;
      this.intervalTimer = setInterval(() => void this.fire(), this.intervalMs);
      this.intervalTimer.unref();
    }, this.startDelayMs);
    this.delayTimer.unref();
  }

  stop(): void {
    this.active = false;
    if (this.immediateTimer) {
      clearTimeout(this.immediateTimer);
      this.immediateTimer = null;
    }
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  snapshot(): PeriodicTaskSnapshot {
    return {
      name: this.name,
      intervalMs: this.intervalMs,
      active: this.active,
      runs: this.runs,
      failures: this.failures,
      skipped: this.skipped,
      lastStartedAt: this.lastStartedAt,
      lastFinishedAt: this.lastFinishedAt,
      lastDurationMs: this.lastDurationMs,
      maxDurationMs: this.maxDurationMs,
      lastError: this.lastError,
    };
  }

  private async fire(): Promise<void> {
    if (this.running) {
      this.skipped += 1;
      return;
    }
    this.running = true;
    this.runs += 1;
    const startedAtMs = Date.now();
    this.lastStartedAt = new Date(startedAtMs).toISOString();
    let failed = false;
    try {
      await this.task();
      this.lastError = null;
    } catch (error) {
      failed = true;
      this.failures += 1;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Background task ${this.name} failed: ${this.lastError}`,
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      const durationMs = Date.now() - startedAtMs;
      this.lastDurationMs = durationMs;
      this.maxDurationMs =
        this.maxDurationMs === null ? durationMs : Math.max(this.maxDurationMs, durationMs);
      this.lastFinishedAt = new Date().toISOString();
      this.running = false;
      if (!failed && this.slowThresholdMs > 0 && durationMs >= this.slowThresholdMs) {
        this.logger.warn(
          `Background task ${this.name} took ${durationMs}ms (interval ${this.intervalMs}ms)`,
        );
      }
    }
  }
}
