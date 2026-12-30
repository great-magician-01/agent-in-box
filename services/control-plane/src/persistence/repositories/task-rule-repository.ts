import { Inject } from "@nestjs/common";
import type { Kysely, Selectable, Updateable } from "kysely";
import type { TaskRuleStatus } from "@agent-in-box/protocol";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, TaskRuleRunsTable, TaskRulesTable } from "../schema";
import { KYSELY } from "../tokens";

export type TaskRuleRow = Selectable<TaskRulesTable>;
export type TaskRuleRunRow = Selectable<TaskRuleRunsTable>;

export interface TaskRuleListFilter {
  projectId?: string;
  statuses?: TaskRuleStatus[];
}

export interface TaskRuleUpdateFields {
  name?: string;
  objective?: string;
  priority?: number;
  target_worker_id?: string | null;
  trigger_type?: string;
  trigger_config_json?: string;
  status?: string;
  next_run_at?: string | null;
  last_run_at?: string | null;
  paused_at?: string | null;
  completed_at?: string | null;
  updated_at?: string;
}

export interface TaskRuleRunUpdateFields {
  status?: string;
  task_id?: string | null;
  attempts?: number;
  error_code?: string | null;
  error_message?: string | null;
  updated_at?: string;
  dispatched_at?: string | null;
}

export interface TaskRuleRunPage {
  limit: number;
  offset: number;
}

export class TaskRuleRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async insertRule(row: TaskRulesTable, executor: DatabaseExecutor = this.db): Promise<void> {
    await executor.insertInto("task_rules").values(row).execute();
  }

  async getRule(
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskRuleRow | undefined> {
    return executor.selectFrom("task_rules").selectAll().where("id", "=", id).executeTakeFirst();
  }

  async listRules(
    filter: TaskRuleListFilter = {},
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskRuleRow[]> {
    let query = executor.selectFrom("task_rules").selectAll();
    if (filter.projectId) {
      query = query.where("project_id", "=", filter.projectId);
    }
    if (filter.statuses?.length) {
      query = query.where("status", "in", filter.statuses);
    }
    return query.orderBy("created_at", "desc").orderBy("id", "desc").execute();
  }

  async listDueRules(
    triggerType: string,
    nowIso: string,
    limit: number,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskRuleRow[]> {
    return executor
      .selectFrom("task_rules")
      .selectAll()
      .where("trigger_type", "=", triggerType)
      .where("status", "=", "active")
      .where("next_run_at", "is not", null)
      .where("next_run_at", "<=", nowIso)
      .orderBy("next_run_at", "asc")
      .orderBy("id", "asc")
      .limit(limit)
      .execute();
  }

  async updateRule(
    id: string,
    patch: TaskRuleUpdateFields,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .updateTable("task_rules")
      .set(patch as Updateable<TaskRulesTable>)
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async deleteRule(id: string, executor: DatabaseExecutor = this.db): Promise<boolean> {
    const result = await executor.deleteFrom("task_rules").where("id", "=", id).executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) > 0;
  }

  /**
   * Inserts a run unless this rule already materialized the same planned
   * occurrence. The unique (rule_id, scheduled_for) index makes the insert
   * idempotent across crashes, retries and overlapping scheduler instances.
   */
  async insertRunIfAbsent(
    run: TaskRuleRunsTable,
    executor: DatabaseExecutor = this.db,
  ): Promise<boolean> {
    const result = await executor
      .insertInto("task_rule_runs")
      .values(run)
      .onConflict((conflict) => conflict.columns(["rule_id", "scheduled_for"]).doNothing())
      .executeTakeFirst();
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  async updateRun(
    id: string,
    patch: TaskRuleRunUpdateFields,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .updateTable("task_rule_runs")
      .set(patch as Updateable<TaskRuleRunsTable>)
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async getRun(
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskRuleRunRow | undefined> {
    return executor
      .selectFrom("task_rule_runs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }

  async listRuns(
    ruleId: string,
    page: TaskRuleRunPage,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskRuleRunRow[]> {
    return executor
      .selectFrom("task_rule_runs")
      .selectAll()
      .where("rule_id", "=", ruleId)
      .orderBy("scheduled_for", "desc")
      .orderBy("id", "desc")
      .limit(page.limit)
      .offset(page.offset)
      .execute();
  }

  async listPendingRuns(
    limit: number,
    executor: DatabaseExecutor = this.db,
  ): Promise<TaskRuleRunRow[]> {
    return executor
      .selectFrom("task_rule_runs")
      .selectAll()
      .where("status", "=", "pending")
      .orderBy("created_at", "asc")
      .orderBy("scheduled_for", "asc")
      .limit(limit)
      .execute();
  }
}
