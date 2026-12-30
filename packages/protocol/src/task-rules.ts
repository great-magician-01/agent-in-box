// Task rule contracts: scheduled triggers, run history and the trigger-type seam
// for future event triggers (file arrival, task completion, bot message).

import type { Id, IsoTimestamp } from "./common";

/* ------------------------------------------------------------------------- */
/* Task rules: scheduled triggers, run history and future event triggers.    */
/* ------------------------------------------------------------------------- */

export const TRIGGER_TYPES = [
  "schedule",
  "file_arrival",
  "task_completion",
  "bot_message",
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const TASK_RULE_STATUSES = ["active", "paused", "completed"] as const;
export type TaskRuleStatus = (typeof TASK_RULE_STATUSES)[number];

/** pending = materialized, task creation not yet confirmed (retried safely). */
export const TASK_RULE_RUN_STATUSES = ["pending", "created", "missed", "failed"] as const;
export type TaskRuleRunStatus = (typeof TASK_RULE_RUN_STATUSES)[number];

/**
 * skip: occurrences missed while the control plane was offline are recorded
 * as missed and never executed (default).
 * run_once: at most one catch-up task is created for the latest missed slot.
 */
export const MISSED_RUN_POLICIES = ["skip", "run_once"] as const;
export type MissedRunPolicy = (typeof MISSED_RUN_POLICIES)[number];

export const SCHEDULE_MODES = ["once", "cron"] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

/** Normalized schedule trigger stored on a rule. */
export interface ScheduleTrigger {
  type: "schedule";
  mode: ScheduleMode;
  /** IANA timezone name, e.g. "Asia/Shanghai". */
  timezone: string;
  /** Planned instant for once mode (UTC ISO-8601); null for cron. */
  runAt: IsoTimestamp | null;
  /** Five-field cron expression evaluated in timezone; null for once mode. */
  cronExpression: string | null;
  missedRunPolicy: MissedRunPolicy;
}

/**
 * Trigger config of a task rule. Future event triggers (file arrival, task
 * completion, bot message) extend this union; rules and runs stay unchanged.
 */
export type TaskRuleTrigger = ScheduleTrigger;

/** Untrusted trigger input; the control plane validates and normalizes it. */
export interface ScheduleTriggerInput {
  type?: TriggerType;
  mode?: ScheduleMode;
  timezone?: string;
  /** Once mode: ISO-8601 instant with Z or explicit offset, must be in the future. */
  runAt?: IsoTimestamp;
  /** Cron mode: five-field cron expression (or @daily style macro). */
  cronExpression?: string;
  missedRunPolicy?: MissedRunPolicy;
}

export interface TaskRuleCreateRequest {
  name?: string;
  projectId: Id;
  vmId: Id;
  objective: string;
  priority?: number;
  targetWorkerId?: Id | null;
  trigger: ScheduleTriggerInput;
}

export interface TaskRuleUpdateRequest {
  name?: string;
  objective?: string;
  priority?: number;
  targetWorkerId?: Id | null;
  trigger?: ScheduleTriggerInput;
}

export interface TaskRuleRecord {
  id: Id;
  name: string;
  projectId: Id;
  vmId: Id;
  objective: string;
  priority: number;
  targetWorkerId: Id | null;
  /** Conversation pinned at rule creation so task creation stays deterministic. */
  originConversationId: Id;
  trigger: TaskRuleTrigger;
  status: TaskRuleStatus;
  /** Next unprocessed occurrence (UTC ISO); null when paused or completed. */
  nextRunAt: IsoTimestamp | null;
  /** Planned occurrence of the latest task created by this rule. */
  lastRunAt: IsoTimestamp | null;
  pausedAt: IsoTimestamp | null;
  completedAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface TaskRuleRunRecord {
  id: Id;
  ruleId: Id;
  triggerType: TriggerType;
  /** Planned occurrence instant (UTC ISO). ruleId + scheduledFor is the idempotency key. */
  scheduledFor: IsoTimestamp;
  status: TaskRuleRunStatus;
  taskId: Id | null;
  attempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface TaskRuleDetail {
  rule: TaskRuleRecord;
  /** Latest occurrences first, bounded by the requested limit. */
  runs: TaskRuleRunRecord[];
}

export interface TaskRuleRunListQuery {
  limit?: number;
  offset?: number;
}

export function isTaskRuleStatus(value: unknown): value is TaskRuleStatus {
  return typeof value === "string" && (TASK_RULE_STATUSES as readonly string[]).includes(value);
}

export function isMissedRunPolicy(value: unknown): value is MissedRunPolicy {
  return typeof value === "string" && (MISSED_RUN_POLICIES as readonly string[]).includes(value);
}

export function isTriggerType(value: unknown): value is TriggerType {
  return typeof value === "string" && (TRIGGER_TYPES as readonly string[]).includes(value);
}
