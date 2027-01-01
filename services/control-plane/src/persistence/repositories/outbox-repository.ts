import { Inject } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema } from "../schema";
import { KYSELY } from "../tokens";

export interface OutboxMessage {
  id: number;
  topic: string;
  payload: unknown;
  createdAt: string;
  attempts: number;
  lastError: string | null;
  /** Set when the stored JSON cannot be parsed; the publisher quarantines it. */
  parseError: string | null;
}

interface OutboxRow {
  id: number;
  topic: string;
  payload_json: string;
  created_at: string;
  attempts: number;
  last_error: string | null;
}

function toOutboxMessage(row: OutboxRow): OutboxMessage {
  try {
    return {
      id: row.id,
      topic: row.topic,
      payload: JSON.parse(row.payload_json) as unknown,
      createdAt: row.created_at,
      attempts: row.attempts,
      lastError: row.last_error,
      parseError: null,
    };
  } catch (error) {
    return {
      id: row.id,
      topic: row.topic,
      payload: null,
      createdAt: row.created_at,
      attempts: row.attempts,
      lastError: row.last_error,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

const outboxAppendListeners = new Set<() => void>();

/**
 * Signals that an Outbox row was inserted in this process. The insert may still
 * be inside a transaction, so listeners must only defer work until after the
 * commit instead of reading the row synchronously. A failing listener must
 * never fail the write path.
 */
export function notifyOutboxAppended(): void {
  for (const listener of outboxAppendListeners) {
    try {
      listener();
    } catch {
      // Wake-up hooks are best-effort; the fallback poll still covers the row.
    }
  }
}

/** Subscribes to in-process Outbox inserts and returns an unsubscribe hook. */
export function onOutboxAppended(listener: () => void): () => void {
  outboxAppendListeners.add(listener);
  return () => {
    outboxAppendListeners.delete(listener);
  };
}

export class OutboxRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async append(
    topic: string,
    payload: unknown,
    createdAt: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .insertInto("outbox")
      .values({
        topic,
        payload_json: JSON.stringify(payload),
        created_at: createdAt,
        published_at: null,
        attempts: 0,
        last_error: null,
      })
      .executeTakeFirst();

    notifyOutboxAppended();
    return Number(result.insertId ?? 0);
  }

  async listPending(limit = 50, executor: DatabaseExecutor = this.db): Promise<OutboxMessage[]> {
    const rows = await executor
      .selectFrom("outbox")
      .selectAll()
      .where("published_at", "is", null)
      // Poison rows are retried five times, then excluded so one bad payload
      // cannot block every later event forever.
      .where("attempts", "<", 5)
      .orderBy("id", "asc")
      .limit(limit)
      .execute();

    return rows.map(toOutboxMessage);
  }

  /**
   * Reads durable Outbox rows with an id greater than `id` in ascending order.
   * Consumers that keep their own in-memory cursor use this to tail new events
   * without re-reading rows that were published or failed earlier.
   */
  async listAfter(
    id: number,
    limit = 100,
    executor: DatabaseExecutor = this.db,
  ): Promise<OutboxMessage[]> {
    const rows = await executor
      .selectFrom("outbox")
      .selectAll()
      .where("id", ">", id)
      .orderBy("id", "asc")
      .limit(limit)
      .execute();

    return rows.map(toOutboxMessage);
  }

  /** Highest Outbox id currently stored, or 0 when the table is empty. */
  async latestId(executor: DatabaseExecutor = this.db): Promise<number> {
    const row = await executor
      .selectFrom("outbox")
      .select("id")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? Number(row.id) : 0;
  }

  async prunePublished(before: string, executor: DatabaseExecutor = this.db): Promise<number> {
    const result = await executor
      .deleteFrom("outbox")
      .where("published_at", "is not", null)
      .where("published_at", "<", before)
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  /**
   * Drops dead-letter rows: unpublished messages that exhausted their retries
   * before `before`. Published history is pruned separately.
   */
  async pruneFailed(before: string, executor: DatabaseExecutor = this.db): Promise<number> {
    const result = await executor
      .deleteFrom("outbox")
      .where("published_at", "is", null)
      .where("attempts", ">=", 5)
      .where("created_at", "<", before)
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  async markPublished(
    ids: readonly number[],
    publishedAt: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await executor
      .updateTable("outbox")
      .set({ published_at: publishedAt })
      .where("id", "in", [...ids])
      .execute();
  }

  async markFailed(id: number, error: string, executor: DatabaseExecutor = this.db): Promise<void> {
    await executor
      .updateTable("outbox")
      .set((builder) => ({
        attempts: builder("attempts", "+", 1),
        last_error: error,
      }))
      .where("id", "=", id)
      .execute();
  }
}
