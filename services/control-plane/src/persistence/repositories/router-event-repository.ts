import { Inject } from "@nestjs/common";
import { sql, type Kysely, type Selectable, type Updateable } from "kysely";
import type { RouterEventStatus } from "@agent-in-box/protocol";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, RouterEventsTable } from "../schema";
import { KYSELY } from "../tokens";

export type RouterEventRow = Selectable<RouterEventsTable>;

export interface RouterEventListFilter {
  status?: RouterEventStatus;
  limit: number;
}

export interface RouterEventUpdateFields {
  status?: string;
  turn_id?: string | null;
  error_message?: string | null;
  processed_at?: string | null;
  payload_json?: string;
}

export class RouterEventRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async getEvent(
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<RouterEventRow | undefined> {
    return executor.selectFrom("router_events").selectAll().where("id", "=", id).executeTakeFirst();
  }

  async getEventByDedupeKey(
    dedupeKey: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<RouterEventRow | undefined> {
    return executor
      .selectFrom("router_events")
      .selectAll()
      .where("dedupe_key", "=", dedupeKey)
      .executeTakeFirst();
  }

  /**
   * Relies on the partial unique index over dedupe_key: an unkeyed event never
   * conflicts, while a repeated key is ignored and reported as not inserted.
   */
  async insertEventIfAbsent(
    row: RouterEventsTable,
    executor: DatabaseExecutor = this.db,
  ): Promise<boolean> {
    const result = await executor
      .insertInto("router_events")
      .values(row)
      .onConflict((conflict) => conflict.doNothing())
      .executeTakeFirst();
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  async findOldestPending(
    executor: DatabaseExecutor = this.db,
    filter?: {
      now?: string;
      kinds?: readonly string[];
      excludeKinds?: readonly string[];
    },
  ): Promise<RouterEventRow | undefined> {
    let query = executor.selectFrom("router_events").selectAll().where("status", "=", "pending");
    if (filter?.now !== undefined) {
      const now = filter.now;
      query = query.where((eb) =>
        eb.or([eb("processed_at", "is", null), eb("processed_at", "<=", now)]),
      );
    }
    if (filter?.kinds && filter.kinds.length > 0) {
      query = query.where("kind", "in", [...filter.kinds]);
    }
    if (filter?.excludeKinds && filter.excludeKinds.length > 0) {
      query = query.where("kind", "not in", [...filter.excludeKinds]);
    }
    return query
      .orderBy("created_at", "asc")
      .orderBy(sql`rowid`, "asc")
      .limit(1)
      .executeTakeFirst();
  }

  async updateEventFromStatuses(
    id: string,
    fromStatuses: string[],
    patch: RouterEventUpdateFields,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    if (fromStatuses.length === 0) return 0;
    const result = await executor
      .updateTable("router_events")
      .set(patch as Updateable<RouterEventsTable>)
      .where("id", "=", id)
      .where("status", "in", fromStatuses)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async listEvents(
    filter: RouterEventListFilter,
    executor: DatabaseExecutor = this.db,
  ): Promise<RouterEventRow[]> {
    let query = executor.selectFrom("router_events").selectAll();
    if (filter.status !== undefined) {
      query = query.where("status", "=", filter.status);
    }
    return query
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(filter.limit)
      .execute();
  }

  /**
   * Returns every event still in processing back to pending and clears
   * processed_at. A single control-plane instance owns these rows, so rows
   * left in processing at startup are stale.
   */
  async requeueAllProcessing(executor: DatabaseExecutor = this.db): Promise<number> {
    const result = await executor
      .updateTable("router_events")
      .set({ status: "pending", processed_at: null })
      .where("status", "=", "processing")
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async countPending(executor: DatabaseExecutor = this.db): Promise<number> {
    const row = await executor
      .selectFrom("router_events")
      .select((expression) => expression.fn.countAll<number>().as("count"))
      .where("status", "=", "pending")
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }
}
