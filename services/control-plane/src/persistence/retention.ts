/**
 * Shared retention policy for history tables that only ever grow.
 *
 * Only history that belongs to a task in a terminal state may be pruned, and
 * only after the retention window. Rows for active tasks, pending approvals,
 * completion evidence and rollback backups are never pruned.
 */
export const HISTORY_RETENTION_DAYS = 90;

export const TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled"] as const;

/** Rows deleted per retention pass, so a pass never holds a long write lock. */
export const RETENTION_BATCH_SIZE = 500;

/** How often a retention pass runs. */
export const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Delay before the first pass after startup, so boot stays fast. */
export const RETENTION_START_DELAY_MS = 60 * 1000;

/** ISO timestamp before which terminal-task history is eligible for pruning. */
export function retentionCutoff(now: Date = new Date()): string {
  return new Date(now.getTime() - HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
}
