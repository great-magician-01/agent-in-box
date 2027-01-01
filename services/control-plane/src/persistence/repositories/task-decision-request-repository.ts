import { Inject } from "@nestjs/common";
import { sql, type Kysely, type Selectable } from "kysely";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, TaskDecisionRequestsTable } from "../schema";
import { KYSELY } from "../tokens";

export type TaskDecisionRequestRow = Selectable<TaskDecisionRequestsTable>;

export class TaskDecisionRequestRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async getById(
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskDecisionRequestRow | undefined> {
    return executor
      .selectFrom("task_decision_requests")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }

  async findByTaskRequestId(
    taskId: string,
    requestId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskDecisionRequestRow | undefined> {
    return executor
      .selectFrom("task_decision_requests")
      .selectAll()
      .where("task_id", "=", taskId)
      .where("request_id", "=", requestId)
      .executeTakeFirst();
  }

  /**
   * Relies on the unique index over (task_id, request_id): a repeated Worker
   * request is ignored and reported as not inserted.
   */
  async insertIfAbsent(
    row: TaskDecisionRequestsTable,
    executor: DatabaseExecutor = this.db,
  ): Promise<boolean> {
    const result = await executor
      .insertInto("task_decision_requests")
      .values(row)
      .onConflict((conflict) => conflict.doNothing())
      .executeTakeFirst();
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  async listForTask(
    taskId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskDecisionRequestRow[]> {
    return executor
      .selectFrom("task_decision_requests")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .execute();
  }

  async listPending(
    limit: number,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskDecisionRequestRow[]> {
    return executor
      .selectFrom("task_decision_requests")
      .selectAll()
      .where("status", "=", "pending")
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(limit)
      .execute();
  }

  async listRecent(
    filter: { status?: string; limit: number },
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskDecisionRequestRow[]> {
    let query = executor.selectFrom("task_decision_requests").selectAll();
    if (filter.status !== undefined) {
      query = query.where("status", "=", filter.status);
    }
    return query
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(filter.limit)
      .execute();
  }

  async markResolved(
    id: string,
    patch: {
      status: string;
      resolved_at: string;
      resolved_by: string;
      resolution_note: string | null;
    },
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .updateTable("task_decision_requests")
      .set(patch)
      .where("id", "=", id)
      .where("status", "=", "pending")
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }
}
