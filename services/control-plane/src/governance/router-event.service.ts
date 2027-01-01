import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isRouterEventKind,
  isRouterEventStatus,
  type RouterEventCreateRequest,
  type RouterEventKind,
  type RouterEventRecord,
  type RouterEventStatus,
} from "@agent-in-box/protocol";
import { InvalidTransitionError, NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseSchema, RouterEventsTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  RouterEventRepository,
  type RouterEventRow,
  type RouterEventUpdateFields,
} from "../persistence/repositories/router-event-repository";

const MAX_MESSAGE_LENGTH = 1000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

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

function normalizeDedupeKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("事件去重键必须为字符串");
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeTurnId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("回合 ID 必须为字符串");
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeMessage(value: unknown): string {
  if (typeof value !== "string") throw validationError("事件消息必须为字符串");
  const message = value.trim();
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw validationError("事件消息不能超过 1000 个字符");
  }
  return message;
}

function normalizeListLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_LIST_LIMIT;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw validationError("limit 必须为正整数");
  }
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(value)));
}

function parseJsonObject(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // Reported below as a consistent internal error.
  }
  throw new PersistenceError("internal_error", "Router 事件负载数据无效");
}

function toEventRecord(row: RouterEventRow): RouterEventRecord {
  if (!isRouterEventKind(row.kind)) {
    throw new PersistenceError("internal_error", "Router 事件类型无效：" + row.kind);
  }
  if (!isRouterEventStatus(row.status)) {
    throw new PersistenceError("internal_error", "Router 事件状态无效：" + row.status);
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    kind: row.kind,
    payload: parseJsonObject(row.payload_json),
    status: row.status,
    dedupeKey: row.dedupe_key,
    turnId: row.turn_id,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    processedAt: row.processed_at,
  };
}

@Injectable()
export class RouterEventService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly events: RouterEventRepository,
  ) {}

  async enqueue(
    input: RouterEventCreateRequest,
  ): Promise<{ event: RouterEventRecord; created: boolean }> {
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<RouterEventCreateRequest>;
    const conversationId = requireId(record.conversationId, "对话 ID");
    const kind = record.kind;
    if (!isRouterEventKind(kind)) throw validationError("Router 事件类型无效");
    const payload = record.payload;
    if (!isPlainObject(payload)) throw validationError("Router 事件负载必须为对象");
    const dedupeKey = normalizeDedupeKey(record.dedupeKey);
    const row: RouterEventsTable = {
      id: randomUUID(),
      conversation_id: conversationId,
      kind,
      payload_json: JSON.stringify(payload),
      status: "pending",
      dedupe_key: dedupeKey,
      turn_id: null,
      error_message: null,
      created_at: new Date().toISOString(),
      processed_at: null,
    };

    return this.db.transaction().execute(async (trx) => {
      if (dedupeKey !== null) {
        const existing = await this.events.getEventByDedupeKey(dedupeKey, trx);
        if (existing) return { event: toEventRecord(existing), created: false };
      }
      const inserted = await this.events.insertEventIfAbsent(row, trx);
      if (inserted) return { event: toEventRecord(row), created: true };
      if (dedupeKey === null) {
        throw new PersistenceError("internal_error", "Router 事件写入失败");
      }
      const existing = await this.events.getEventByDedupeKey(dedupeKey, trx);
      if (!existing) throw new PersistenceError("internal_error", "Router 事件写入失败");
      return { event: toEventRecord(existing), created: false };
    });
  }

  async get(id: string): Promise<RouterEventRecord | null> {
    const row = await this.events.getEvent(id);
    return row ? toEventRecord(row) : null;
  }

  /** Atomically moves the oldest due pending event into processing. */
  async claimNext(filter?: {
    now?: Date;
    kinds?: readonly RouterEventKind[];
    excludeKinds?: readonly RouterEventKind[];
  }): Promise<RouterEventRecord | null> {
    return this.db.transaction().execute(async (trx) => {
      const candidate = await this.events.findOldestPending(trx, {
        ...(filter?.now ? { now: filter.now.toISOString() } : {}),
        ...(filter?.kinds ? { kinds: filter.kinds } : {}),
        ...(filter?.excludeKinds ? { excludeKinds: filter.excludeKinds } : {}),
      });
      if (!candidate) return null;
      const updated = await this.events.updateEventFromStatuses(
        candidate.id,
        ["pending"],
        { status: "processing" },
        trx,
      );
      if (updated === 0) return null;
      return toEventRecord({ ...candidate, status: "processing" });
    });
  }

  /** Records the Router turn running a still-processing event without settling it. */
  async attachTurn(id: string, turnId: string | null): Promise<void> {
    const eventId = requireId(id, "事件 ID");
    const normalizedTurnId = normalizeTurnId(turnId);
    await this.events.updateEventFromStatuses(eventId, ["processing"], {
      turn_id: normalizedTurnId,
    });
  }

  async complete(id: string, turnId: string | null): Promise<RouterEventRecord> {
    const normalizedTurnId = normalizeTurnId(turnId);
    return this.transition(id, ["processing"], "done", {
      turn_id: normalizedTurnId,
      error_message: null,
    });
  }

  async fail(id: string, message: string): Promise<RouterEventRecord> {
    const normalizedMessage = normalizeMessage(message);
    return this.transition(id, ["processing"], "failed", {
      error_message: normalizedMessage,
    });
  }

  /**
   * Returns a processing event to pending so a transient failure can be
   * retried. Pass notBefore to defer the next attempt (persisted in processed_at
   * while pending) and attemptCount to persist the retry counter in payload.
   */
  async requeue(
    id: string,
    message?: string,
    options?: { notBefore?: Date | null; attemptCount?: number },
  ): Promise<RouterEventRecord> {
    return this.transition(
      id,
      ["processing"],
      "pending",
      {
        error_message: message === undefined ? null : normalizeMessage(message),
      },
      {
        ...(options?.notBefore !== undefined
          ? { processedAt: options.notBefore ? options.notBefore.toISOString() : null }
          : {}),
        ...(options?.attemptCount !== undefined
          ? { mergePayload: { attemptCount: options.attemptCount } }
          : {}),
      },
    );
  }

  /** Returns every processing event to pending; used when the control plane starts. */
  async requeueStaleProcessing(): Promise<number> {
    return this.events.requeueAllProcessing();
  }

  async skip(id: string, message: string): Promise<RouterEventRecord> {
    const normalizedMessage = normalizeMessage(message);
    return this.transition(id, ["pending", "processing"], "skipped", {
      error_message: normalizedMessage,
    });
  }

  async list(
    filter: { status?: RouterEventStatus; limit?: number } = {},
  ): Promise<RouterEventRecord[]> {
    const record = (typeof filter === "object" && filter !== null ? filter : {}) as Partial<{
      status: RouterEventStatus;
      limit: number;
    }>;
    let status: RouterEventStatus | undefined;
    if (record.status !== undefined) {
      if (!isRouterEventStatus(record.status)) throw validationError("Router 事件状态无效");
      status = record.status;
    }
    const limit = normalizeListLimit(record.limit);
    const rows = await this.events.listEvents({
      ...(status !== undefined ? { status } : {}),
      limit,
    });
    return rows.map(toEventRecord);
  }

  async countPending(): Promise<number> {
    return this.events.countPending();
  }

  private async transition(
    id: string,
    allowed: RouterEventStatus[],
    nextStatus: "pending" | "done" | "failed" | "skipped",
    extra: RouterEventUpdateFields,
    options?: {
      processedAt?: string | null;
      mergePayload?: Record<string, unknown>;
    },
  ): Promise<RouterEventRecord> {
    const eventId = requireId(id, "事件 ID");
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.events.getEvent(eventId, trx);
      if (!existing) throw new NotFoundError("Router 事件不存在：" + eventId);
      if (!isRouterEventStatus(existing.status) || !allowed.includes(existing.status)) {
        throw new InvalidTransitionError(
          "Router 事件当前状态为 " + existing.status + "，不能变更为 " + nextStatus,
        );
      }
      const fields: RouterEventUpdateFields = {
        ...extra,
        status: nextStatus,
        processed_at:
          nextStatus === "pending" ? (options?.processedAt ?? null) : new Date().toISOString(),
      };
      if (options?.mergePayload) {
        fields.payload_json = JSON.stringify({
          ...parseJsonObject(existing.payload_json),
          ...options.mergePayload,
        });
      }
      const updated = await this.events.updateEventFromStatuses(eventId, allowed, fields, trx);
      if (updated === 0) {
        throw new InvalidTransitionError("Router 事件状态已变化，请重试");
      }
      const row = await this.events.getEvent(eventId, trx);
      if (!row) throw new NotFoundError("Router 事件不存在：" + eventId);
      return toEventRecord(row);
    });
  }
}
