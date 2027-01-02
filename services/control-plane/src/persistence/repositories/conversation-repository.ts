import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { DatabaseExecutor } from "../executor";
import { PersistenceError } from "../errors";
import type { DatabaseSchema } from "../schema";
import { nowIso } from "../time";
import { KYSELY } from "../tokens";

const MAX_CONTENT_LENGTH = 100_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

export interface AppendConversationMessageInput {
  conversationId: string;
  taskId: string | null;
  role: "user" | "assistant" | "system";
  /** Stored in the conversation_messages.mode column. */
  kind: string;
  content: string;
  /**
   * Client/turn supplied key. A second append with the same key is a no-op,
   * which keeps crash-replay from duplicating chat history.
   */
  idempotencyKey?: string | null;
  /**
   * Explicit message owner. When omitted the Worker bound to the conversation
   * (or the task's assigned Worker) is used, keeping the NOT NULL worker FK
   * satisfied for callers that only know the conversation.
   */
  workerId?: string | null;
}

@Injectable()
export class ConversationRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async appendConversationMessage(
    input: AppendConversationMessageInput,
    executor: DatabaseExecutor = this.db,
  ): Promise<{ inserted: boolean; id: string }> {
    const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
    if (idempotencyKey) {
      const existing = await executor
        .selectFrom("conversation_messages")
        .select("id")
        .where("idempotency_key", "=", idempotencyKey)
        .executeTakeFirst();
      if (existing) return { inserted: false, id: existing.id };
    }

    const workerId = await this.resolveWorkerId(input, executor);
    const now = nowIso();
    const id = randomUUID();
    const values = {
      id,
      conversation_id: input.conversationId,
      worker_id: workerId,
      task_id: input.taskId,
      role: input.role,
      mode: input.kind.trim(),
      content: input.content.slice(0, MAX_CONTENT_LENGTH),
      created_at: now,
      idempotency_key: idempotencyKey,
    };
    const result = idempotencyKey
      ? await executor
          .insertInto("conversation_messages")
          .values(values)
          .onConflict((conflict) => conflict.column("idempotency_key").doNothing())
          .executeTakeFirst()
      : await executor.insertInto("conversation_messages").values(values).executeTakeFirst();

    if (idempotencyKey && Number(result.numInsertedOrUpdatedRows ?? 0) === 0) {
      const existing = await executor
        .selectFrom("conversation_messages")
        .select("id")
        .where("idempotency_key", "=", idempotencyKey)
        .executeTakeFirst();
      return { inserted: false, id: existing?.id ?? id };
    }

    await executor
      .updateTable("conversations")
      .set({ last_message_at: now })
      .where("id", "=", input.conversationId)
      .execute();
    return { inserted: true, id };
  }

  /** Stored titles (trimmed) for the given conversation ids; missing rows are omitted. */
  async titlesByIds(ids: readonly string[]): Promise<Record<string, string>> {
    const unique = [...new Set(ids)].filter(Boolean);
    const titles: Record<string, string> = {};
    for (let index = 0; index < unique.length; index += 500) {
      const batch = unique.slice(index, index + 500);
      const rows = await this.db
        .selectFrom("conversations")
        .select(["id", "title"])
        .where("id", "in", batch)
        .execute();
      for (const row of rows) titles[row.id] = row.title.trim();
    }
    return titles;
  }

  private async resolveWorkerId(
    input: AppendConversationMessageInput,
    executor: DatabaseExecutor,
  ): Promise<string> {
    if (input.workerId) return input.workerId;
    const active = await executor
      .selectFrom("workers")
      .select("id")
      .where("conversation_id", "=", input.conversationId)
      .where("archived_at", "is", null)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (active) return active.id;
    const historical = await executor
      .selectFrom("workers")
      .select("id")
      .where("conversation_id", "=", input.conversationId)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (historical) return historical.id;
    if (input.taskId) {
      const task = await executor
        .selectFrom("tasks")
        .select("assigned_worker_id")
        .where("id", "=", input.taskId)
        .executeTakeFirst();
      if (task?.assigned_worker_id) return task.assigned_worker_id;
    }
    throw new PersistenceError("conflict", "会话没有可用的 Worker，无法写入消息");
  }
}

function normalizeIdempotencyKey(value: string | null | undefined): string | null {
  const key = typeof value === "string" ? value.trim() : "";
  if (!key) return null;
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new PersistenceError("validation_failed", "消息幂等键不能超过 200 个字符");
  }
  return key;
}
