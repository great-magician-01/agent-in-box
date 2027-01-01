import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isTaskDecisionRequestStatus,
  type TaskDecisionRequestRecord,
  type TaskDecisionRequestStatus,
  type TaskDecisionResolveRequest,
} from "@agent-in-box/protocol";
import { InvalidTransitionError, NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseExecutor } from "../persistence/executor";
import type { DatabaseSchema, TaskDecisionRequestsTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import {
  TaskDecisionRequestRepository,
  type TaskDecisionRequestRow,
} from "../persistence/repositories/task-decision-request-repository";

const MAX_FIELD_LENGTH = 2000;
const DEFAULT_PENDING_LIMIT = 50;
const MAX_PENDING_LIMIT = 200;

export type TaskDecisionResolvedBy = "router" | "human";

export interface TaskDecisionRequestInput {
  requestId: string;
  what: string;
  why: string;
  impact: string;
}

export interface TaskDecisionResolveScope {
  /** When set, the request must belong to this task. */
  taskId?: string;
}

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(label + "不能为空");
  }
  return value.trim();
}

function normalizeField(value: unknown, label: string): string {
  if (typeof value !== "string") throw validationError(label + "必须为字符串");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_FIELD_LENGTH) {
    throw validationError(label + "必须为 1～" + MAX_FIELD_LENGTH + " 个字符");
  }
  return trimmed;
}

function normalizeWorkerId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("Worker ID 必须为字符串");
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("处理备注必须为字符串");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_FIELD_LENGTH) {
    throw validationError("处理备注不能超过 " + MAX_FIELD_LENGTH + " 个字符");
  }
  return trimmed;
}

function normalizePendingLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_PENDING_LIMIT;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw validationError("limit 必须为正整数");
  }
  return Math.max(1, Math.min(MAX_PENDING_LIMIT, Math.floor(value)));
}

function normalizeResolvedBy(value: unknown): TaskDecisionResolvedBy {
  if (value !== "router" && value !== "human") {
    throw validationError("处理方无效");
  }
  return value;
}

function toRecord(row: TaskDecisionRequestRow): TaskDecisionRequestRecord {
  if (!isTaskDecisionRequestStatus(row.status)) {
    throw new PersistenceError("internal_error", "决策请求状态无效：" + row.status);
  }
  if (row.resolved_by !== null && row.resolved_by !== "router" && row.resolved_by !== "human") {
    throw new PersistenceError("internal_error", "决策请求处理方无效：" + row.resolved_by);
  }
  return {
    id: row.id,
    taskId: row.task_id,
    workerId: row.worker_id,
    requestId: row.request_id,
    what: row.what,
    why: row.why,
    impact: row.impact,
    status: row.status as TaskDecisionRequestStatus,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
  };
}

@Injectable()
export class DecisionRequestService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly requests: TaskDecisionRequestRepository,
    @Optional() private readonly outbox?: OutboxRepository,
  ) {}

  /**
   * Records a Worker decision request. Repeated calls with the same
   * (taskId, requestId) return the existing row instead of duplicating it.
   */
  async record(
    taskId: string,
    workerId: string | null,
    input: TaskDecisionRequestInput,
  ): Promise<TaskDecisionRequestRecord> {
    const id = requireId(taskId, "任务 ID");
    const worker = normalizeWorkerId(workerId);
    const payload = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<TaskDecisionRequestInput>;
    const requestId = normalizeField(payload.requestId, "请求 ID");
    const what = normalizeField(payload.what, "决策内容");
    const why = normalizeField(payload.why, "决策原因");
    const impact = normalizeField(payload.impact, "决策影响");
    const row: TaskDecisionRequestsTable = {
      id: randomUUID(),
      task_id: id,
      worker_id: worker,
      request_id: requestId,
      what,
      why,
      impact,
      status: "pending",
      created_at: new Date().toISOString(),
      resolved_at: null,
      resolved_by: null,
      resolution_note: null,
    };

    return this.db.transaction().execute(async (trx) => {
      await this.assertTaskExists(trx, id);
      if (worker !== null) {
        const workerRow = await trx
          .selectFrom("workers")
          .select("id")
          .where("id", "=", worker)
          .executeTakeFirst();
        if (!workerRow) throw new NotFoundError("Worker 不存在：" + worker);
      }
      const existing = await this.requests.findByTaskRequestId(id, requestId, trx);
      if (existing) return toRecord(existing);
      const inserted = await this.requests.insertIfAbsent(row, trx);
      if (inserted) return toRecord(row);
      const raced = await this.requests.findByTaskRequestId(id, requestId, trx);
      if (!raced) throw new PersistenceError("internal_error", "决策请求写入失败");
      return toRecord(raced);
    });
  }

  /** Decision requests of one task, newest first. */
  async list(taskId: string): Promise<TaskDecisionRequestRecord[]> {
    const id = requireId(taskId, "任务 ID");
    const rows = await this.requests.listForTask(id);
    return rows.map(toRecord);
  }

  /** Pending decision requests across all tasks, newest first. */
  async listPending(limit = DEFAULT_PENDING_LIMIT): Promise<TaskDecisionRequestRecord[]> {
    const bounded = normalizePendingLimit(limit);
    const rows = await this.requests.listPending(bounded);
    return rows.map(toRecord);
  }

  /**
   * Recent decision requests across tasks, newest first, optionally filtered
   * by status. Used by the Router overview when no task is selected.
   */
  async listRecent(
    options: { status?: TaskDecisionRequestStatus; limit?: number } = {},
  ): Promise<TaskDecisionRequestRecord[]> {
    const status = options.status;
    if (status !== undefined && !isTaskDecisionRequestStatus(status)) {
      throw validationError("决策请求状态无效");
    }
    const limit = normalizePendingLimit(options.limit);
    const rows = await this.requests.listRecent({
      ...(status !== undefined ? { status } : {}),
      limit,
    });
    return rows.map(toRecord);
  }

  /**
   * Approves or rejects a pending request. Only pending requests can be
   * resolved; a second resolution raises InvalidTransitionError.
   */
  async resolve(
    id: string,
    input: TaskDecisionResolveRequest,
    resolvedBy: TaskDecisionResolvedBy,
    scope: TaskDecisionResolveScope = {},
  ): Promise<TaskDecisionRequestRecord> {
    const requestId = requireId(id, "决策请求 ID");
    const actor = normalizeResolvedBy(resolvedBy);
    const payload = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<TaskDecisionResolveRequest>;
    if (typeof payload.approve !== "boolean") {
      throw validationError("approve 必须为布尔值");
    }
    const note = normalizeNote(payload.note);
    const status: TaskDecisionRequestStatus = payload.approve ? "approved" : "rejected";
    const scopeTaskId =
      scope.taskId === undefined || scope.taskId === null
        ? undefined
        : requireId(scope.taskId, "任务 ID");
    const now = new Date().toISOString();

    return this.db.transaction().execute(async (trx) => {
      const existing = await this.requests.getById(requestId, trx);
      if (!existing) throw new NotFoundError("决策请求不存在：" + requestId);
      if (scopeTaskId !== undefined && existing.task_id !== scopeTaskId) {
        throw new NotFoundError("决策请求不存在或不属于该任务：" + requestId);
      }
      if (existing.status !== "pending") {
        throw new InvalidTransitionError("决策请求当前状态 " + existing.status + " 不能再次处理");
      }
      const updated = await this.requests.markResolved(
        requestId,
        {
          status,
          resolved_at: now,
          resolved_by: actor,
          resolution_note: note,
        },
        trx,
      );
      if (updated === 0) {
        throw new InvalidTransitionError("决策请求当前状态不能再次处理");
      }
      // One outbox event drives follow-up delivery for both Router and human
      // resolutions; it commits with the state change so an approval is never
      // lost when follow-up delivery fails.
      const outbox = this.outbox ?? new OutboxRepository(this.db);
      await outbox.append(
        "task.decision_resolved",
        {
          taskId: existing.task_id,
          decisionId: existing.id,
          requestId: existing.request_id,
          approve: payload.approve,
          what: existing.what,
          resolvedBy: actor,
          note,
        },
        now,
        trx,
      );
      return toRecord({
        ...existing,
        status,
        resolved_at: now,
        resolved_by: actor,
        resolution_note: note,
      });
    });
  }

  private async assertTaskExists(executor: DatabaseExecutor, taskId: string): Promise<void> {
    const task = await executor
      .selectFrom("tasks")
      .select("id")
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!task) throw new NotFoundError("任务不存在：" + taskId);
  }
}
