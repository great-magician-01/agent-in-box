import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isRouterDecisionConfidence,
  type RouterDecisionConfidence,
  type RouterDecisionCreateRequest,
  type RouterDecisionRecord,
} from "@agent-in-box/protocol";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseSchema, RouterDecisionsTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  RouterDecisionRepository,
  type RouterDecisionRow,
} from "../persistence/repositories/router-decision-repository";

const MAX_DECISION_LENGTH = 2000;
const MAX_ALTERNATIVES = 20;
const MAX_PRINCIPLE_IDS = 50;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(label + "不能为空");
  }
  return value.trim();
}

function normalizeDecision(value: unknown): string {
  if (typeof value !== "string") throw validationError("决策内容必须为字符串");
  const decision = value.trim();
  if (!decision || decision.length > MAX_DECISION_LENGTH) {
    throw validationError("决策内容必须为 1～2000 个字符");
  }
  return decision;
}

function normalizeConfidence(value: unknown): RouterDecisionConfidence {
  if (!isRouterDecisionConfidence(value)) throw validationError("决策置信度无效");
  return value;
}

function normalizeAlternatives(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw validationError("决策备选方案必须为数组");
  if (value.length > MAX_ALTERNATIVES) throw validationError("决策备选方案最多 20 条");
  return [...value];
}

function normalizePrincipleIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw validationError("决策依据原则必须为数组");
  if (value.length > MAX_PRINCIPLE_IDS) throw validationError("决策依据原则最多 50 条");
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw validationError("决策依据原则必须为字符串");
    ids.push(item);
  }
  return ids;
}

function normalizeNullableString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError(label + "必须为字符串");
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeListLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_LIST_LIMIT;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw validationError("limit 必须为正整数");
  }
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(value)));
}

function parseJsonArray(json: string, label: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Reported below as a consistent internal error.
  }
  throw new PersistenceError("internal_error", label + "数据无效");
}

function parseStringArray(json: string, label: string): string[] {
  const parsed = parseJsonArray(json, label);
  const values: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") {
      throw new PersistenceError("internal_error", label + "数据无效");
    }
    values.push(item);
  }
  return values;
}

function toDecisionRecord(row: RouterDecisionRow): RouterDecisionRecord {
  if (!isRouterDecisionConfidence(row.confidence)) {
    throw new PersistenceError("internal_error", "决策置信度无效：" + row.confidence);
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    taskId: row.task_id,
    decision: row.decision,
    alternatives: parseJsonArray(row.alternatives_json, "决策备选方案"),
    principleIds: parseStringArray(row.principle_ids_json, "决策依据原则"),
    confidence: row.confidence,
    escalated: row.escalated !== 0,
    outcome: row.outcome,
    createdAt: row.created_at,
  };
}

@Injectable()
export class DecisionService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly decisions: RouterDecisionRepository,
  ) {}

  async record(input: RouterDecisionCreateRequest): Promise<RouterDecisionRecord> {
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<RouterDecisionCreateRequest>;
    const conversationId = requireId(record.conversationId, "对话 ID");
    const decision = normalizeDecision(record.decision);
    const confidence = normalizeConfidence(record.confidence);
    const alternatives = normalizeAlternatives(record.alternatives);
    const principleIds = normalizePrincipleIds(record.principleIds);
    const turnId = normalizeNullableString(record.turnId, "回合 ID");
    const taskId = normalizeNullableString(record.taskId, "任务 ID");
    const escalated = record.escalated === undefined ? false : record.escalated;
    if (typeof escalated !== "boolean") throw validationError("决策升级标记必须为布尔值");
    const outcome = normalizeNullableString(record.outcome, "决策结果");
    const nowIso = new Date().toISOString();
    const row: RouterDecisionsTable = {
      id: randomUUID(),
      conversation_id: conversationId,
      turn_id: turnId,
      task_id: taskId,
      decision,
      alternatives_json: JSON.stringify(alternatives),
      principle_ids_json: JSON.stringify(principleIds),
      confidence,
      escalated: escalated ? 1 : 0,
      outcome,
      created_at: nowIso,
    };

    return this.db.transaction().execute(async (trx) => {
      const conversation = await trx
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", conversationId)
        .executeTakeFirst();
      if (!conversation) throw new NotFoundError("对话不存在：" + conversationId);
      if (taskId !== null) {
        const task = await trx
          .selectFrom("tasks")
          .select("id")
          .where("id", "=", taskId)
          .executeTakeFirst();
        if (!task) throw new NotFoundError("任务不存在：" + taskId);
      }
      await this.decisions.insertDecision(row, trx);
      return toDecisionRecord(row);
    });
  }

  async list(filter: {
    conversationId: string;
    taskId?: string;
    limit?: number;
  }): Promise<RouterDecisionRecord[]> {
    const record = (typeof filter === "object" && filter !== null ? filter : {}) as Partial<{
      conversationId: string;
      taskId?: string;
      limit?: number;
    }>;
    const conversationId = requireId(record.conversationId, "对话 ID");
    const limit = normalizeListLimit(record.limit);
    let taskId: string | undefined;
    if (record.taskId !== undefined) {
      taskId = requireId(record.taskId, "任务 ID");
    }
    const rows = await this.decisions.listDecisions({
      conversationId,
      ...(taskId !== undefined ? { taskId } : {}),
      limit,
    });
    return rows.map(toDecisionRecord);
  }
}
