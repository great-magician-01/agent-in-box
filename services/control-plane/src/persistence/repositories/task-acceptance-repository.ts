import { Inject } from "@nestjs/common";
import { sql, type Kysely, type Selectable, type Updateable } from "kysely";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, TaskAcceptanceCriteriaTable, TaskReviewsTable } from "../schema";
import { KYSELY } from "../tokens";

export type TaskAcceptanceCriterionRow = Selectable<TaskAcceptanceCriteriaTable>;
export type TaskReviewRow = Selectable<TaskReviewsTable>;

export interface TaskAcceptanceCriterionUpdateFields {
  status?: string;
  evidence_json?: string;
  verified_at?: string | null;
  updated_at?: string;
}

export class TaskAcceptanceRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async listCriteria(
    taskId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskAcceptanceCriterionRow[]> {
    return executor
      .selectFrom("task_acceptance_criteria")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("ordinal", "asc")
      .execute();
  }

  async deleteCriteriaForTask(taskId: string, executor: DatabaseExecutor = this.db): Promise<void> {
    await executor.deleteFrom("task_acceptance_criteria").where("task_id", "=", taskId).execute();
  }

  async insertCriteria(
    rows: TaskAcceptanceCriteriaTable[],
    executor: DatabaseExecutor = this.db,
  ): Promise<void> {
    if (rows.length === 0) return;
    await executor.insertInto("task_acceptance_criteria").values(rows).execute();
  }

  async getCriterionForTask(
    taskId: string,
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskAcceptanceCriterionRow | undefined> {
    return executor
      .selectFrom("task_acceptance_criteria")
      .selectAll()
      .where("id", "=", id)
      .where("task_id", "=", taskId)
      .executeTakeFirst();
  }

  async updateCriterion(
    id: string,
    patch: TaskAcceptanceCriterionUpdateFields,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .updateTable("task_acceptance_criteria")
      .set(patch as Updateable<TaskAcceptanceCriteriaTable>)
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async insertReview(row: TaskReviewsTable, executor: DatabaseExecutor = this.db): Promise<void> {
    await executor.insertInto("task_reviews").values(row).execute();
  }

  async listReviews(
    taskId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskReviewRow[]> {
    return executor
      .selectFrom("task_reviews")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .execute();
  }

  async latestReview(
    taskId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskReviewRow | undefined> {
    return executor
      .selectFrom("task_reviews")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(1)
      .executeTakeFirst();
  }
}
