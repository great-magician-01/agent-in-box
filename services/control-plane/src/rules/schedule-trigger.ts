import {
  isMissedRunPolicy,
  isTriggerType,
  type MissedRunPolicy,
  type ScheduleMode,
  type ScheduleTrigger,
  type TriggerType,
} from "@agent-in-box/protocol";
import {
  CronExpressionError,
  nextCronOccurrence,
  normalizeTimeZone,
  parseCronExpression,
  parseIsoInstant,
} from "@agent-in-box/domain";
import { PersistenceError } from "../persistence/errors";

export const TASK_RULE_DEFAULT_TIMEZONE = "UTC";
export const TASK_RULE_DEFAULT_MISSED_POLICY: MissedRunPolicy = "skip";
/**
 * An occurrence processed later than this after its planned instant counts as
 * missed (for example because the control plane was offline). Small tick and
 * restart jitter within the grace window still runs on time.
 */
export const TASK_RULE_MISFIRE_GRACE_MS = 60_000;
/** Most recent missed occurrences recorded in history per materialization. */
export const TASK_RULE_MISSED_HISTORY_LIMIT = 50;
/** Retryable task-creation errors are attempted this many times before failing. */
export const TASK_RULE_MAX_DISPATCH_ATTEMPTS = 3;

export interface PreparedScheduleTrigger {
  trigger: ScheduleTrigger;
  /** First planned occurrence (UTC ISO), always in the future for new rules. */
  nextRunAt: string;
}

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function readInputRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw validationError("缺少触发配置 trigger");
  }
  return input as Record<string, unknown>;
}

/**
 * Validates and normalizes untrusted trigger input. Only the "schedule"
 * trigger type is implemented today; the other known trigger types are
 * rejected explicitly so the wire contract can grow without breaking clients.
 */
export function parseScheduleTriggerInput(input: unknown, now: Date): PreparedScheduleTrigger {
  const record = readInputRecord(input);
  const rawType = record.type ?? "schedule";
  if (typeof rawType !== "string" || !isTriggerType(rawType)) {
    throw validationError("触发器类型无效");
  }
  if (rawType !== "schedule") {
    throw validationError(
      `触发器类型「${rawType}」暂未支持；当前支持 schedule（定时），后续将支持 file_arrival（文件到达）、task_completion（任务完成）与 bot_message（机器人消息）`,
    );
  }
  const type: TriggerType = rawType;

  const mode = record.mode;
  if (mode !== "once" && mode !== "cron") {
    throw validationError("定时模式必须为 once（一次性）或 cron（周期）");
  }
  const scheduleMode: ScheduleMode = mode;

  const rawTimezone = record.timezone;
  const timezone =
    rawTimezone === undefined || rawTimezone === null || rawTimezone === ""
      ? TASK_RULE_DEFAULT_TIMEZONE
      : normalizeTimeZone(rawTimezone);
  if (!timezone) {
    throw validationError("时区无效，请使用 IANA 时区名称（例如 Asia/Shanghai）");
  }

  const rawPolicy = record.missedRunPolicy;
  const missedRunPolicy =
    rawPolicy === undefined || rawPolicy === null ? TASK_RULE_DEFAULT_MISSED_POLICY : rawPolicy;
  if (!isMissedRunPolicy(missedRunPolicy)) {
    throw validationError("错过执行策略必须为 skip（跳过积压，默认）或 run_once（只补跑一次）");
  }

  if (scheduleMode === "once") {
    const runAt = parseIsoInstant(record.runAt);
    if (!runAt) {
      throw validationError(
        "一次性任务需要提供带时区偏移的 ISO 时间 runAt（例如 2026-12-30T09:00:00+08:00）",
      );
    }
    if (runAt.getTime() <= now.getTime()) {
      throw validationError("一次性执行时间必须晚于当前时间");
    }
    const trigger: ScheduleTrigger = {
      type,
      mode: "once",
      timezone,
      runAt: runAt.toISOString(),
      cronExpression: null,
      missedRunPolicy,
    };
    return { trigger, nextRunAt: trigger.runAt! };
  }

  const rawCron = record.cronExpression;
  if (typeof rawCron !== "string" || rawCron.trim() === "") {
    throw validationError("周期任务需要提供 cronExpression（五段 cron 表达式）");
  }
  let expression: string;
  try {
    expression = parseCronExpression(rawCron).expression;
  } catch (error) {
    if (error instanceof CronExpressionError) {
      throw validationError(`cron 表达式无效：${error.message}`);
    }
    throw error;
  }
  let next: Date | null;
  try {
    next = nextCronOccurrence(expression, timezone, now);
  } catch (error) {
    if (error instanceof CronExpressionError) {
      throw validationError(`cron 表达式无效：${error.message}`);
    }
    throw error;
  }
  if (!next) {
    throw validationError("cron 表达式在可预见的时间范围内不会触发，请检查日期与月份组合");
  }
  const trigger: ScheduleTrigger = {
    type,
    mode: "cron",
    timezone,
    runAt: null,
    cronExpression: expression,
    missedRunPolicy,
  };
  return { trigger, nextRunAt: next.toISOString() };
}

/** Parses the persisted trigger config; throws when a stored row is corrupt. */
export function parseStoredTrigger(triggerType: string, configJson: string): ScheduleTrigger {
  if (triggerType !== "schedule") {
    throw new Error(`Unsupported trigger type in scheduler: ${triggerType}`);
  }
  const raw = JSON.parse(configJson) as Partial<ScheduleTrigger> | null;
  if (
    !raw ||
    raw.type !== "schedule" ||
    (raw.mode !== "once" && raw.mode !== "cron") ||
    typeof raw.timezone !== "string" ||
    !isMissedRunPolicy(raw.missedRunPolicy)
  ) {
    throw new Error("Stored schedule trigger config is invalid");
  }
  if (raw.mode === "once") {
    if (typeof raw.runAt !== "string" || parseIsoInstant(raw.runAt) === null) {
      throw new Error("Stored once trigger has an invalid runAt");
    }
    return {
      type: "schedule",
      mode: "once",
      timezone: raw.timezone,
      runAt: raw.runAt,
      cronExpression: null,
      missedRunPolicy: raw.missedRunPolicy,
    };
  }
  if (typeof raw.cronExpression !== "string") {
    throw new Error("Stored cron trigger has no expression");
  }
  return {
    type: "schedule",
    mode: "cron",
    timezone: raw.timezone,
    runAt: null,
    cronExpression: parseCronExpression(raw.cronExpression).expression,
    missedRunPolicy: raw.missedRunPolicy,
  };
}

/** First occurrence strictly after `after`, or null when none remains. */
export function nextScheduleOccurrence(trigger: ScheduleTrigger, after: Date): Date | null {
  if (trigger.mode === "once") {
    const ms = Date.parse(trigger.runAt ?? "");
    return Number.isFinite(ms) && ms > after.getTime() ? new Date(ms) : null;
  }
  if (!trigger.cronExpression) return null;
  return nextCronOccurrence(trigger.cronExpression, trigger.timezone, after);
}
