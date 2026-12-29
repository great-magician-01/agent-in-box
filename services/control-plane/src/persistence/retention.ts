/**
 * Shared retention policy for history tables that only ever grow.
 *
 * Only history that belongs to a task in a terminal state may be pruned, and
 * only after the retention window. Rows for active tasks, pending approvals,
 * completion evidence and rollback backups are never pruned.
 *
 * Every window is configurable through an environment variable. An invalid
 * value is treated as unset: non-chat windows fall back to their defaults,
 * while the chat window falls back to the stored setting (or the default when
 * no valid setting has been saved yet).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_RETENTION_DAYS = 3650;

/**
 * Task history, CUA evidence, notifications, model telemetry and Worker
 * queues: task_events, project_activities, cua_*, notifications,
 * model_requests, worker_inputs, worker_resume_contexts.
 */
export const DEFAULT_HISTORY_RETENTION_DAYS = 90;

/**
 * User-visible chat: conversation_messages, router_messages, router_tool_calls.
 * The stored setting decides this window; the environment variable overrides it.
 */
export const DEFAULT_CONVERSATION_RETENTION_DAYS = 365;

/** Event dedup window. An event replayed after it is processed again. */
export const DEFAULT_DEDUP_RETENTION_DAYS = 7;

/** Task creation idempotency. A retry after it creates a new task. */
export const DEFAULT_IDEMPOTENCY_RETENTION_DAYS = 30;

/** Terminal bot rows: bot_events, bot_outbound, bot_turns. */
export const DEFAULT_BOT_RETENTION_DAYS = 7;

function readDays(name: string, allowNever = false): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  const minimum = allowNever ? 0 : 1;
  if (!Number.isInteger(value) || value < minimum || value > MAX_RETENTION_DAYS) {
    return null;
  }
  return value;
}

/** Days of task and Worker history kept before pruning. */
export function historyRetentionDays(): number {
  return readDays("AGENT_IN_BOX_RETENTION_DAYS") ?? DEFAULT_HISTORY_RETENTION_DAYS;
}

/**
 * Environment override for the chat window, or null when it is not set. 0
 * keeps chat forever.
 */
export function conversationRetentionDaysFromEnv(): number | null {
  return readDays("AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS", true);
}

/** Days a processed event stays in the dedup window. */
export function dedupRetentionDays(): number {
  return readDays("AGENT_IN_BOX_DEDUP_RETENTION_DAYS") ?? DEFAULT_DEDUP_RETENTION_DAYS;
}

/** Days a task creation idempotency key is honoured. */
export function idempotencyRetentionDays(): number {
  return readDays("AGENT_IN_BOX_IDEMPOTENCY_RETENTION_DAYS") ?? DEFAULT_IDEMPOTENCY_RETENTION_DAYS;
}

/** Days terminal bot rows are kept. */
export function botRetentionDays(): number {
  return readDays("AGENT_IN_BOX_BOT_RETENTION_DAYS") ?? DEFAULT_BOT_RETENTION_DAYS;
}

export interface RetentionPolicy {
  historyDays: number;
  /** 0 keeps chat forever. */
  conversationDays: number;
  dedupDays: number;
  idempotencyDays: number;
  botDays: number;
}

/**
 * The windows that do not depend on stored state. The chat window here is the
 * environment override or the default; `effectiveRetentionPolicy` in
 * `retention-settings.ts` resolves it against the stored setting.
 */
export function retentionPolicy(): RetentionPolicy {
  return {
    historyDays: historyRetentionDays(),
    conversationDays: conversationRetentionDaysFromEnv() ?? DEFAULT_CONVERSATION_RETENTION_DAYS,
    dedupDays: dedupRetentionDays(),
    idempotencyDays: idempotencyRetentionDays(),
    botDays: botRetentionDays(),
  };
}

export const TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled"] as const;

/** Rows deleted per retention batch, so a batch never holds a long write lock. */
export const RETENTION_BATCH_SIZE = 500;

/** How often a retention pass runs. */
export const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Delay before the first pass after startup, so boot stays fast. */
export const RETENTION_START_DELAY_MS = 60 * 1000;

/** ISO timestamp `days` before `now`. */
export function retentionCutoffFor(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** ISO timestamp before which terminal-task history is eligible for pruning. */
export function retentionCutoff(now: Date = new Date()): string {
  return retentionCutoffFor(historyRetentionDays(), now);
}
