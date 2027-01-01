import { Inject } from "@nestjs/common";
import { sql, type Kysely, type Selectable } from "kysely";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, TaskHandoffsTable } from "../schema";
import { KYSELY } from "../tokens";

export type TaskHandoffRow = Selectable<TaskHandoffsTable>;

export class TaskHandoffRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async insertHandoff(row: TaskHandoffsTable, executor: DatabaseExecutor = this.db): Promise<void> {
    await executor.insertInto("task_handoffs").values(row).execute();
  }

  async latestHandoff(
    taskId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskHandoffRow | undefined> {
    return executor
      .selectFrom("task_handoffs")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(1)
      .executeTakeFirst();
  }

  async listHandoffs(
    taskId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskHandoffRow[]> {
    return executor
      .selectFrom("task_handoffs")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .execute();
  }
}
