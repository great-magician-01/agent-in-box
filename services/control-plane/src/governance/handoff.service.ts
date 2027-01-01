import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { TaskHandoffContent, TaskHandoffRecord } from "@agent-in-box/protocol";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseSchema, TaskHandoffsTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  TaskHandoffRepository,
  type TaskHandoffRow,
} from "../persistence/repositories/task-handoff-repository";

const MAX_FIELD_LENGTH = 4000;

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(label + "不能为空");
  }
  return value.trim();
}

function normalizeWorkerId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("Worker ID 必须为字符串");
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeField(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw validationError("交接内容的" + label + "必须为字符串");
  }
  if (value.length > MAX_FIELD_LENGTH) {
    throw validationError("交接内容的" + label + "不能超过 4000 个字符");
  }
  return value;
}

function normalizeContent(value: unknown): TaskHandoffContent {
  if (!isPlainObject(value)) throw validationError("交接内容必须为对象");
  return {
    done: normalizeField(value.done, "已完成"),
    left: normalizeField(value.left, "遗留"),
    where: normalizeField(value.where, "当前位置"),
    gotchas: normalizeField(value.gotchas, "注意事项"),
    next: normalizeField(value.next, "下一步"),
  };
}

function parseContent(json: string): TaskHandoffContent {
  try {
    const parsed: unknown = JSON.parse(json);
    if (isPlainObject(parsed)) {
      const done = parsed.done;
      const left = parsed.left;
      const where = parsed.where;
      const gotchas = parsed.gotchas;
      const next = parsed.next;
      if (
        typeof done === "string" &&
        typeof left === "string" &&
        typeof where === "string" &&
        typeof gotchas === "string" &&
        typeof next === "string"
      ) {
        return { done, left, where, gotchas, next };
      }
    }
  } catch {
    // Reported below as a consistent internal error.
  }
  throw new PersistenceError("internal_error", "交接内容数据无效");
}

function toHandoffRecord(row: TaskHandoffRow): TaskHandoffRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    workerId: row.worker_id,
    content: parseContent(row.content_json),
    createdAt: row.created_at,
  };
}

/**
 * Handoffs are append-only: each upsert inserts a new row and readers take the
 * newest one, so the previous state remains auditable.
 */
@Injectable()
export class HandoffService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly handoffs: TaskHandoffRepository,
  ) {}

  async upsert(
    taskId: string,
    workerId: string | null,
    content: TaskHandoffContent,
  ): Promise<TaskHandoffRecord> {
    const id = requireId(taskId, "任务 ID");
    const normalizedWorkerId = normalizeWorkerId(workerId);
    const normalizedContent = normalizeContent(content);
    const row: TaskHandoffsTable = {
      id: randomUUID(),
      task_id: id,
      worker_id: normalizedWorkerId,
      content_json: JSON.stringify(normalizedContent),
      created_at: new Date().toISOString(),
    };

    return this.db.transaction().execute(async (trx) => {
      const task = await trx
        .selectFrom("tasks")
        .select("id")
        .where("id", "=", id)
        .executeTakeFirst();
      if (!task) throw new NotFoundError("任务不存在：" + id);
      if (normalizedWorkerId !== null) {
        const worker = await trx
          .selectFrom("workers")
          .select("id")
          .where("id", "=", normalizedWorkerId)
          .executeTakeFirst();
        if (!worker) throw new NotFoundError("Worker 不存在：" + normalizedWorkerId);
      }
      await this.handoffs.insertHandoff(row, trx);
      return toHandoffRecord(row);
    });
  }

  async latest(taskId: string): Promise<TaskHandoffRecord | null> {
    const id = requireId(taskId, "任务 ID");
    const row = await this.handoffs.latestHandoff(id);
    return row ? toHandoffRecord(row) : null;
  }

  async list(taskId: string): Promise<TaskHandoffRecord[]> {
    const id = requireId(taskId, "任务 ID");
    const rows = await this.handoffs.listHandoffs(id);
    return rows.map(toHandoffRecord);
  }
}
