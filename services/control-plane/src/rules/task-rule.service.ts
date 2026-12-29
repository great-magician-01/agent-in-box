import { randomUUID } from "node:crypto";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { sql, type Kysely } from "kysely";
import {
  isTaskRuleStatus,
  type TaskRuleCreateRequest,
  type TaskRuleDetail,
  type TaskRuleRecord,
  type TaskRuleRunListQuery,
  type TaskRuleRunRecord,
  type TaskRuleRunStatus,
  type TaskRuleStatus,
  type TaskRuleUpdateRequest,
} from "@agent-in-box/protocol";
import {
  normalizeQueuePriority,
  parseCronExpression,
  previousCronOccurrence,
  type ParsedCronExpression,
} from "@agent-in-box/domain";
import { KYSELY } from "../persistence/tokens";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseExecutor } from "../persistence/executor";
import type { DatabaseSchema, TaskRulesTable } from "../persistence/schema";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import {
  TaskRuleRepository,
  type TaskRuleRow,
  type TaskRuleRunRow,
  type TaskRuleRunUpdateFields,
  type TaskRuleUpdateFields,
} from "../persistence/repositories/task-rule-repository";
import { TaskService } from "../persistence/services/task-service";
import {
  nextScheduleOccurrence,
  parseScheduleTriggerInput,
  parseStoredTrigger,
  TASK_RULE_MAX_DISPATCH_ATTEMPTS,
  TASK_RULE_MISFIRE_GRACE_MS,
  TASK_RULE_MISSED_HISTORY_LIMIT,
} from "./schedule-trigger";

export const TASK_RULE_OPTIONS = Symbol("AGENT_IN_BOX_TASK_RULE_OPTIONS");

export interface TaskRuleServiceOptions {
  pollIntervalMs?: number;
  now?: () => Date;
  /** Override for tests; defaults to TASK_RULE_MISFIRE_GRACE_MS. */
  misfireGraceMs?: number;
  /** Terminal history rows kept per rule; defaults to 500. */
  maxRunHistoryPerRule?: number;
}

export interface TaskRuleTickResult {
  dueRules: number;
  materializedRuns: number;
  createdTasks: number;
  failedRuns: number;
}

const DUE_RULE_BATCH = 100;
const PENDING_RUN_BATCH = 100;
/** Bounds the per-tick backward scan of due occurrences for one rule. */
const MAX_DUE_SLOT_SCAN = 200;
const DEFAULT_MAX_RUN_HISTORY_PER_RULE = 500;
const RUN_STATUSES: ReadonlySet<string> = new Set(["pending", "created", "missed", "failed"]);
const PERMANENT_DISPATCH_ERRORS: ReadonlySet<string> = new Set([
  "validation_failed",
  "not_found",
  "conflict",
  "idempotency_conflict",
]);

/** Snapshot persisted on a run so retries never depend on later rule edits. */
interface TaskRuleTaskSnapshot {
  projectId: string;
  vmId: string;
  originConversationId: string;
  objective: string;
  priority: number;
  targetWorkerId: string | null;
}

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(`${label}不能为空`);
  }
  return value.trim();
}

function normalizeObjective(value: unknown): string {
  const objective = typeof value === "string" ? value.trim() : "";
  if (!objective || objective.length > 4000) {
    throw validationError("任务目标必须为 1～4000 个字符");
  }
  return objective;
}

function normalizeRuleName(value: unknown, objective: string): string {
  if (value === undefined || value === null) {
    return objective.length > 60 ? `${objective.slice(0, 60)}…` : objective;
  }
  if (typeof value !== "string") {
    throw validationError("规则名称必须为字符串");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) {
    throw validationError("规则名称必须为 1～120 个字符");
  }
  return trimmed;
}

function normalizePriority(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw validationError("优先级必须为数字");
  }
  return normalizeQueuePriority(value);
}

function normalizeTargetWorker(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw validationError("目标 Worker ID 必须为字符串");
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeRunPage(query: TaskRuleRunListQuery): { limit: number; offset: number } {
  const rawLimit = Number(query.limit);
  const rawOffset = Number(query.offset);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  return { limit, offset };
}

function toRuleRecord(row: TaskRuleRow): TaskRuleRecord {
  if (!isTaskRuleStatus(row.status)) {
    throw new PersistenceError("internal_error", `定时规则状态无效：${row.status}`);
  }
  return {
    id: row.id,
    name: row.name,
    projectId: row.project_id,
    vmId: row.vm_id,
    objective: row.objective,
    priority: row.priority,
    targetWorkerId: row.target_worker_id,
    originConversationId: row.origin_conversation_id,
    trigger: parseStoredTrigger(row.trigger_type, row.trigger_config_json),
    status: row.status,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    pausedAt: row.paused_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRunRecord(row: TaskRuleRunRow): TaskRuleRunRecord {
  if (!RUN_STATUSES.has(row.status)) {
    throw new PersistenceError("internal_error", `规则执行状态无效：${row.status}`);
  }
  return {
    id: row.id,
    ruleId: row.rule_id,
    triggerType: row.trigger_type as TaskRuleRunRecord["triggerType"],
    scheduledFor: row.scheduled_for,
    status: row.status as TaskRuleRunStatus,
    taskId: row.task_id,
    attempts: row.attempts,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseRunPayload(payloadJson: string): TaskRuleTaskSnapshot {
  const raw = JSON.parse(payloadJson) as Partial<TaskRuleTaskSnapshot> | null;
  if (
    !raw ||
    typeof raw.projectId !== "string" ||
    typeof raw.vmId !== "string" ||
    typeof raw.originConversationId !== "string" ||
    typeof raw.objective !== "string" ||
    typeof raw.priority !== "number" ||
    (raw.targetWorkerId !== null && typeof raw.targetWorkerId !== "string")
  ) {
    throw new Error("规则执行快照无效");
  }
  return {
    projectId: raw.projectId,
    vmId: raw.vmId,
    originConversationId: raw.originConversationId,
    objective: raw.objective,
    priority: raw.priority,
    targetWorkerId: raw.targetWorkerId ?? null,
  };
}

/**
 * Task rules create ordinary durable tasks when their trigger fires.
 *
 * Scheduling model:
 * - A rule persists its next unprocessed occurrence in next_run_at (UTC ISO).
 * - Each tick materializes due occurrences into task_rule_runs inside one
 *   transaction with advancing the rule, so a crash never loses or repeats a
 *   slot. Runs are unique on (rule_id, scheduled_for).
 * - Creating the task is a separate idempotent step keyed on
 *   ruleId + scheduled_for, so a crash between task creation and run update
 *   replays into the same task instead of creating a duplicate.
 * - A rule is "missed" when its oldest unprocessed occurrence is later than
 *   the misfire grace window (offline backlog or a stalled control plane).
 *   Policy "skip" (default) records due occurrences as missed without creating
 *   tasks, while "run_once" creates at most one catch-up task for the latest
 *   missed slot and records older slots as missed. Within the grace window
 *   (normal tick or restart jitter) due occurrences run on time.
 *
 * Future trigger types (file arrival, task completion, bot message) reuse the
 * same rules/runs tables and pending-run dispatcher. A new trigger type only
 * needs its own config parser/occurrence source that inserts a pending run via
 * TaskRuleRepository.insertRunIfAbsent; schedule-specific math stays here.
 */
@Injectable()
export class TaskRuleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaskRuleService.name);
  private readonly rules: TaskRuleRepository;
  private readonly outbox: OutboxRepository;
  private readonly pollIntervalMs: number;
  private readonly now: () => Date;
  private readonly misfireGraceMs: number;
  private readonly maxRunHistoryPerRule: number;
  private timer: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    rules: TaskRuleRepository,
    private readonly tasks: TaskService,
    @Optional() outbox?: OutboxRepository,
    @Optional() @Inject(TASK_RULE_OPTIONS) options: TaskRuleServiceOptions = {},
  ) {
    const resolved = options ?? {};
    this.rules = rules;
    this.outbox = outbox ?? new OutboxRepository(db);
    this.pollIntervalMs = Math.max(25, resolved.pollIntervalMs ?? 1000);
    this.now = resolved.now ?? (() => new Date());
    this.misfireGraceMs = Math.max(0, resolved.misfireGraceMs ?? TASK_RULE_MISFIRE_GRACE_MS);
    this.maxRunHistoryPerRule = Math.max(
      1,
      Math.floor(resolved.maxRunHistoryPerRule ?? DEFAULT_MAX_RUN_HISTORY_PER_RULE),
    );
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.runDue().catch((error: unknown) => {
        this.logger.warn(
          `定时任务调度失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, this.pollIntervalMs);
    // Background scheduling must never keep the control plane process alive.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async createRule(input: TaskRuleCreateRequest, now: Date = this.now()): Promise<TaskRuleRecord> {
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<TaskRuleCreateRequest>;
    const projectId = requireId(record.projectId, "项目 ID");
    const vmId = requireId(record.vmId, "虚拟机 ID");
    const objective = normalizeObjective(record.objective);
    const name = normalizeRuleName(record.name, objective);
    const priority = normalizePriority(record.priority);
    const targetWorkerId = normalizeTargetWorker(record.targetWorkerId);
    const prepared = parseScheduleTriggerInput(record.trigger, now);
    const nowIso = now.toISOString();
    const id = randomUUID();

    return this.db.transaction().execute(async (trx) => {
      await this.assertTaskTarget(trx, projectId, vmId, targetWorkerId);
      const originConversationId = await this.resolveOriginConversationId(trx, projectId, nowIso);
      const row: TaskRulesTable = {
        id,
        name,
        project_id: projectId,
        vm_id: vmId,
        origin_conversation_id: originConversationId,
        objective,
        priority,
        target_worker_id: targetWorkerId,
        trigger_type: prepared.trigger.type,
        trigger_config_json: JSON.stringify(prepared.trigger),
        status: "active",
        next_run_at: prepared.nextRunAt,
        last_run_at: null,
        paused_at: null,
        completed_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await this.rules.insertRule(row, trx);
      await this.outbox.append("task_rule.changed", { ruleId: id, action: "created" }, nowIso, trx);
      return toRuleRecord(row);
    });
  }

  async updateRule(
    id: string,
    input: TaskRuleUpdateRequest,
    now: Date = this.now(),
  ): Promise<TaskRuleRecord> {
    const record = (typeof input === "object" && input !== null ? input : {}) as Record<
      string,
      unknown
    >;
    const nowIso = now.toISOString();
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.rules.getRule(id, trx);
      if (!existing) throw new NotFoundError(`定时规则不存在：${id}`);
      const patch: TaskRuleUpdateFields = { updated_at: nowIso };

      if (record.name !== undefined) {
        if (typeof record.name !== "string") throw validationError("规则名称必须为字符串");
        const trimmed = record.name.trim();
        if (!trimmed || trimmed.length > 120) {
          throw validationError("规则名称必须为 1～120 个字符");
        }
        patch.name = trimmed;
      }
      if (record.objective !== undefined) {
        patch.objective = normalizeObjective(record.objective);
      }
      if (record.priority !== undefined) {
        patch.priority = normalizePriority(record.priority);
      }
      if (record.targetWorkerId !== undefined) {
        const targetWorkerId = normalizeTargetWorker(record.targetWorkerId);
        if (targetWorkerId !== null) {
          await this.assertTargetWorker(trx, existing.project_id, existing.vm_id, targetWorkerId);
        }
        patch.target_worker_id = targetWorkerId;
      }
      if (record.trigger !== undefined) {
        const prepared = parseScheduleTriggerInput(record.trigger, now);
        patch.trigger_type = prepared.trigger.type;
        patch.trigger_config_json = JSON.stringify(prepared.trigger);
        if (existing.status === "paused") {
          // A paused rule stays paused; resume computes the next occurrence.
          patch.next_run_at = null;
          patch.paused_at = existing.paused_at ?? nowIso;
          patch.completed_at = null;
        } else {
          patch.status = "active";
          patch.next_run_at = prepared.nextRunAt;
          patch.paused_at = null;
          patch.completed_at = null;
        }
      }

      await this.rules.updateRule(id, patch, trx);
      await this.outbox.append("task_rule.changed", { ruleId: id, action: "updated" }, nowIso, trx);
      return toRuleRecord((await this.rules.getRule(id, trx))!);
    });
  }

  async pauseRule(id: string, now: Date = this.now()): Promise<TaskRuleRecord> {
    const nowIso = now.toISOString();
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.rules.getRule(id, trx);
      if (!existing) throw new NotFoundError(`定时规则不存在：${id}`);
      if (existing.status === "paused") return toRuleRecord(existing);
      if (existing.status === "completed") {
        throw new PersistenceError("conflict", "已完成的定时规则不能暂停");
      }
      await this.rules.updateRule(
        id,
        { status: "paused", next_run_at: null, paused_at: nowIso, updated_at: nowIso },
        trx,
      );
      await this.outbox.append("task_rule.changed", { ruleId: id, action: "paused" }, nowIso, trx);
      return toRuleRecord((await this.rules.getRule(id, trx))!);
    });
  }

  async resumeRule(id: string, now: Date = this.now()): Promise<TaskRuleRecord> {
    const nowIso = now.toISOString();
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.rules.getRule(id, trx);
      if (!existing) throw new NotFoundError(`定时规则不存在：${id}`);
      if (existing.status === "active") return toRuleRecord(existing);
      if (existing.status === "completed") {
        throw new PersistenceError(
          "conflict",
          "已完成的定时规则不能恢复；请修改触发时间后重新启用",
        );
      }
      const trigger = parseStoredTrigger(existing.trigger_type, existing.trigger_config_json);
      let nextRunAt: string | null;
      if (trigger.mode === "once") {
        // A one-time rule paused past its runAt is resolved by the missed-run
        // policy on the next tick (skip => missed, run_once => one catch-up).
        nextRunAt = trigger.runAt;
      } else {
        // Deliberate pause does not accumulate missed occurrences for cron;
        // the next run is the first occurrence after resuming.
        const next = nextScheduleOccurrence(trigger, now);
        if (!next) {
          throw validationError("该周期规则在可预见的时间范围内不会再触发");
        }
        nextRunAt = next.toISOString();
      }
      await this.rules.updateRule(
        id,
        {
          status: "active",
          next_run_at: nextRunAt,
          paused_at: null,
          completed_at: null,
          updated_at: nowIso,
        },
        trx,
      );
      await this.outbox.append("task_rule.changed", { ruleId: id, action: "resumed" }, nowIso, trx);
      return toRuleRecord((await this.rules.getRule(id, trx))!);
    });
  }

  async deleteRule(id: string, now: Date = this.now()): Promise<void> {
    const nowIso = now.toISOString();
    await this.db.transaction().execute(async (trx) => {
      const existing = await this.rules.getRule(id, trx);
      if (!existing) throw new NotFoundError(`定时规则不存在：${id}`);
      await this.rules.deleteRule(id, trx);
      await this.outbox.append("task_rule.changed", { ruleId: id, action: "deleted" }, nowIso, trx);
    });
  }

  async listRules(
    filters: { projectId?: string; statuses?: TaskRuleStatus[] } = {},
  ): Promise<TaskRuleRecord[]> {
    const rows = await this.rules.listRules({
      ...(filters.projectId ? { projectId: filters.projectId } : {}),
      ...(filters.statuses?.length ? { statuses: filters.statuses } : {}),
    });
    return rows.map(toRuleRecord);
  }

  async detail(id: string, query: TaskRuleRunListQuery = {}): Promise<TaskRuleDetail> {
    const row = await this.rules.getRule(id);
    if (!row) throw new NotFoundError(`定时规则不存在：${id}`);
    const runs = await this.rules.listRuns(id, normalizeRunPage(query));
    return { rule: toRuleRecord(row), runs: runs.map(toRunRecord) };
  }

  async listRuns(id: string, query: TaskRuleRunListQuery = {}): Promise<TaskRuleRunRecord[]> {
    const row = await this.rules.getRule(id);
    if (!row) throw new NotFoundError(`定时规则不存在：${id}`);
    const runs = await this.rules.listRuns(id, normalizeRunPage(query));
    return runs.map(toRunRecord);
  }

  /**
   * One bounded scheduler pass: materialize due schedule rules, then dispatch
   * pending runs (including runs left pending by a previous crash). Safe to
   * call repeatedly and safe across restarts.
   */
  async runDue(now: Date = this.now()): Promise<TaskRuleTickResult> {
    const result: TaskRuleTickResult = {
      dueRules: 0,
      materializedRuns: 0,
      createdTasks: 0,
      failedRuns: 0,
    };
    if (this.processing) return result;
    this.processing = true;
    try {
      const nowIso = now.toISOString();
      const dueRules = await this.rules.listDueRules("schedule", nowIso, DUE_RULE_BATCH);
      result.dueRules = dueRules.length;
      for (const rule of dueRules) {
        try {
          result.materializedRuns += await this.materializeRule(rule.id, now);
        } catch (error) {
          this.logger.warn(
            `定时规则 ${rule.id} 到期处理失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const pending = await this.rules.listPendingRuns(PENDING_RUN_BATCH);
      for (const run of pending) {
        try {
          const outcome = await this.dispatchRun(run, now);
          if (outcome.created) result.createdTasks += 1;
          if (outcome.failed) result.failedRuns += 1;
        } catch (error) {
          this.logger.warn(
            `定时规则执行 ${run.id} 派发失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return result;
    } finally {
      this.processing = false;
    }
  }

  /**
   * Materializes every occurrence of one due rule in a single transaction.
   * Returns how many run rows were newly inserted.
   */
  private async materializeRule(ruleId: string, now: Date): Promise<number> {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    return this.db.transaction().execute(async (trx) => {
      const rule = await this.rules.getRule(ruleId, trx);
      if (!rule) return 0;
      if (rule.status !== "active" || !rule.next_run_at) return 0;
      if (rule.trigger_type !== "schedule") return 0; // event triggers have no next_run_at
      const startMs = Date.parse(rule.next_run_at);
      if (!Number.isFinite(startMs) || startMs > nowMs) return 0;

      const trigger = parseStoredTrigger(rule.trigger_type, rule.trigger_config_json);
      let latestDueMs: number;
      let nextAfter: Date | null = null;
      // Due occurrences in [startMs, now], newest first, bounded by the scan cap.
      const dueSlotsDesc: number[] = [];
      if (trigger.mode === "once") {
        const runAtMs = Date.parse(trigger.runAt ?? "");
        if (!Number.isFinite(runAtMs)) throw new Error(`规则 ${rule.id} 的 runAt 无效`);
        if (runAtMs > nowMs) return 0;
        latestDueMs = runAtMs;
        dueSlotsDesc.push(runAtMs);
        nextAfter = null;
      } else {
        if (!trigger.cronExpression) throw new Error(`规则 ${rule.id} 缺少 cron 表达式`);
        const cron: ParsedCronExpression = parseCronExpression(trigger.cronExpression);
        // Latest occurrence at or before now (strictly-before now+1ms).
        const latest = previousCronOccurrence(cron, trigger.timezone, new Date(nowMs + 1));
        latestDueMs = latest ? Math.max(latest.getTime(), startMs) : startMs;
        dueSlotsDesc.push(latestDueMs);
        let cursorMs = latestDueMs;
        while (dueSlotsDesc.length < MAX_DUE_SLOT_SCAN) {
          const previous = previousCronOccurrence(cron, trigger.timezone, new Date(cursorMs));
          if (!previous) break;
          const previousMs = previous.getTime();
          if (previousMs < startMs) break;
          dueSlotsDesc.push(previousMs);
          cursorMs = previousMs;
        }
        nextAfter = nextScheduleOccurrence(trigger, new Date(latestDueMs));
      }

      // Missedness is judged on the oldest unprocessed occurrence: a backlog
      // older than the grace window is offline/stalled time and the whole due
      // batch follows the missed-run policy. Otherwise every due occurrence
      // runs normally (normal ticks have exactly one).
      const missedBacklog = nowMs - startMs > this.misfireGraceMs;
      let executionSlots: number[];
      let missedSlots: number[];
      if (!missedBacklog) {
        executionSlots = dueSlotsDesc.slice().reverse();
        missedSlots = [];
      } else if (trigger.missedRunPolicy === "run_once") {
        // Catch up at most once: the newest missed occurrence becomes the task
        // and older due slots are recorded as missed (bounded history).
        executionSlots = [latestDueMs];
        missedSlots = dueSlotsDesc.slice(1, 1 + TASK_RULE_MISSED_HISTORY_LIMIT);
      } else {
        executionSlots = [];
        missedSlots = dueSlotsDesc.slice(0, TASK_RULE_MISSED_HISTORY_LIMIT);
      }

      const snapshot: TaskRuleTaskSnapshot = {
        projectId: rule.project_id,
        vmId: rule.vm_id,
        originConversationId: rule.origin_conversation_id,
        objective: rule.objective,
        priority: rule.priority,
        targetWorkerId: rule.target_worker_id,
      };
      const payloadJson = JSON.stringify(snapshot);
      let inserted = 0;
      for (const slotMs of missedSlots) {
        const added = await this.rules.insertRunIfAbsent(
          {
            id: randomUUID(),
            rule_id: rule.id,
            trigger_type: rule.trigger_type,
            scheduled_for: new Date(slotMs).toISOString(),
            status: "missed",
            payload_json: payloadJson,
            task_id: null,
            attempts: 0,
            error_code: null,
            error_message: null,
            created_at: nowIso,
            updated_at: nowIso,
            dispatched_at: nowIso,
          },
          trx,
        );
        if (added) inserted += 1;
      }
      for (const slotMs of executionSlots) {
        const added = await this.rules.insertRunIfAbsent(
          {
            id: randomUUID(),
            rule_id: rule.id,
            trigger_type: rule.trigger_type,
            scheduled_for: new Date(slotMs).toISOString(),
            status: "pending",
            payload_json: payloadJson,
            task_id: null,
            attempts: 0,
            error_code: null,
            error_message: null,
            created_at: nowIso,
            updated_at: nowIso,
            dispatched_at: null,
          },
          trx,
        );
        if (added) inserted += 1;
      }

      const completed = nextAfter === null;
      await this.rules.updateRule(
        rule.id,
        {
          next_run_at: nextAfter ? nextAfter.toISOString() : null,
          status: completed ? "completed" : "active",
          completed_at: completed ? nowIso : null,
          updated_at: nowIso,
        },
        trx,
      );
      if (inserted > 0) {
        await this.pruneRunHistory(rule.id, trx);
      }
      return inserted;
    });
  }

  /** Keeps the newest terminal runs per rule so recurring schedules stay bounded. */
  private async pruneRunHistory(ruleId: string, executor: DatabaseExecutor): Promise<void> {
    await sql`
      delete from task_rule_runs
      where rule_id = ${ruleId}
        and status <> 'pending'
        and id in (
          select id from (
            select id, status,
                   row_number() over (
                     partition by rule_id
                     order by scheduled_for desc, id desc
                   ) as rn
            from task_rule_runs
            where rule_id = ${ruleId}
          )
          where rn > ${this.maxRunHistoryPerRule}
            and status <> 'pending'
        )
    `.execute(executor);
  }

  /** Creates (idempotently) the task for one pending run and records the outcome. */
  private async dispatchRun(
    run: TaskRuleRunRow,
    now: Date,
  ): Promise<{ created: boolean; failed: boolean }> {
    const rule = await this.rules.getRule(run.rule_id);
    if (!rule) {
      // The rule (and its runs, by cascade) was deleted after materialization.
      return { created: false, failed: false };
    }
    let snapshot: TaskRuleTaskSnapshot;
    try {
      snapshot = parseRunPayload(run.payload_json);
    } catch (error) {
      await this.markRunFailed(
        run,
        "invalid_payload",
        error instanceof Error ? error.message : String(error),
        now,
      );
      return { created: false, failed: true };
    }
    try {
      const result = await this.tasks.create({
        projectId: snapshot.projectId,
        vmId: snapshot.vmId,
        originConversationId: snapshot.originConversationId,
        objective: snapshot.objective,
        priority: snapshot.priority,
        targetWorkerId: snapshot.targetWorkerId,
        dependsOn: [],
        // Idempotency is exactly rule id + planned execution time: a restart
        // or crash-retry for the same occurrence can never create two tasks.
        idempotencyKey: `${run.rule_id}:${run.scheduled_for}`,
      });
      const nowIso = now.toISOString();
      await this.db.transaction().execute(async (trx) => {
        await this.rules.updateRun(
          run.id,
          {
            status: "created",
            task_id: result.task.id,
            attempts: run.attempts + 1,
            error_code: null,
            error_message: null,
            dispatched_at: nowIso,
            updated_at: nowIso,
          },
          trx,
        );
        await trx
          .updateTable("task_rules")
          .set(() => ({
            last_run_at: sql<string>`case
              when last_run_at is null or last_run_at < ${run.scheduled_for}
              then ${run.scheduled_for}
              else last_run_at
            end`,
            updated_at: nowIso,
          }))
          .where("id", "=", run.rule_id)
          .execute();
      });
      return { created: result.created, failed: false };
    } catch (error) {
      const code = error instanceof PersistenceError ? error.code : "internal_error";
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      const attempts = run.attempts + 1;
      const permanent = PERMANENT_DISPATCH_ERRORS.has(code);
      if (permanent || attempts >= TASK_RULE_MAX_DISPATCH_ATTEMPTS) {
        await this.markRunFailed(run, code, message, now);
        this.logger.warn(
          `定时规则 ${run.rule_id} 为 ${run.scheduled_for} 创建任务失败：${message}`,
        );
        return { created: false, failed: true };
      }
      const nowIso = now.toISOString();
      const patch: TaskRuleRunUpdateFields = {
        attempts,
        error_code: code,
        error_message: message,
        updated_at: nowIso,
      };
      await this.rules.updateRun(run.id, patch);
      return { created: false, failed: false };
    }
  }

  private async markRunFailed(
    run: TaskRuleRunRow,
    errorCode: string,
    errorMessage: string,
    now: Date,
  ): Promise<void> {
    const nowIso = now.toISOString();
    await this.rules.updateRun(run.id, {
      status: "failed",
      attempts: run.attempts + 1,
      error_code: errorCode,
      error_message: errorMessage.slice(0, 500),
      dispatched_at: nowIso,
      updated_at: nowIso,
    });
  }

  private async assertTaskTarget(
    executor: DatabaseExecutor,
    projectId: string,
    vmId: string,
    targetWorkerId: string | null,
  ): Promise<void> {
    const project = await executor
      .selectFrom("projects")
      .select(["id", "archived_at"])
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!project) throw new NotFoundError(`项目不存在：${projectId}`);
    if (project.archived_at) {
      throw new PersistenceError("conflict", "已归档项目不能创建或修改定时规则");
    }
    const binding = await executor
      .selectFrom("project_vm_bindings")
      .select("id")
      .where("project_id", "=", projectId)
      .where("vm_id", "=", vmId)
      .executeTakeFirst();
    if (!binding) {
      throw validationError("目标 VM 尚未绑定到该项目");
    }
    const vm = await executor
      .selectFrom("vm_instances")
      .select("id")
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!vm) throw new NotFoundError(`目标 VM 不存在：${vmId}`);
    if (targetWorkerId) {
      await this.assertTargetWorker(executor, projectId, vmId, targetWorkerId);
    }
  }

  private async assertTargetWorker(
    executor: DatabaseExecutor,
    projectId: string,
    vmId: string,
    workerId: string,
  ): Promise<void> {
    const target = await executor
      .selectFrom("workers")
      .select(["id", "project_id", "vm_id", "status", "archived_at"])
      .where("id", "=", workerId)
      .executeTakeFirst();
    if (
      !target ||
      target.project_id !== projectId ||
      target.vm_id !== vmId ||
      target.archived_at !== null ||
      ["failed", "archiving", "archived"].includes(target.status)
    ) {
      throw validationError("目标 Worker 不可用或与项目、VM 不匹配");
    }
  }

  /**
   * Pins a concrete origin conversation on the rule so every task creation
   * request hashes identically across restarts and pending-run retries.
   */
  private async resolveOriginConversationId(
    executor: DatabaseExecutor,
    projectId: string,
    nowIso: string,
  ): Promise<string> {
    const existing = await executor
      .selectFrom("conversations")
      .select("id")
      .where("project_id", "=", projectId)
      .where("kind", "=", "project")
      .orderBy("last_message_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (existing) return existing.id;
    const id = randomUUID();
    await executor
      .insertInto("conversations")
      .values({
        id,
        kind: "project",
        project_id: projectId,
        title: "项目任务会话",
        created_at: nowIso,
        last_message_at: nowIso,
      })
      .execute();
    return id;
  }
}
