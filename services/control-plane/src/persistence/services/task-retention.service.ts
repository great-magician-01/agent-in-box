import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { sql, type Kysely } from "kysely";
import {
  RETENTION_BATCH_SIZE,
  RETENTION_INTERVAL_MS,
  RETENTION_START_DELAY_MS,
  TERMINAL_TASK_STATUSES,
  retentionCutoff,
} from "../retention";
import type { DatabaseSchema } from "../schema";
import { KYSELY } from "../tokens";
import { PeriodicTask } from "../../runtime/periodic-task";

export interface TaskRetentionResult {
  events: number;
  activities: number;
}

/**
 * Prunes only history that belongs to a task that reached a terminal state
 * before the retention cutoff. Active tasks and tasks with a pending approval
 * or human verification are never touched, so the approval inbox and their
 * evidence stay readable.
 */
@Injectable()
export class TaskRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaskRetentionService.name);
  private readonly retentionTask = new PeriodicTask({
    name: "tasks.retention",
    intervalMs: RETENTION_INTERVAL_MS,
    startDelayMs: RETENTION_START_DELAY_MS,
    logger: this.logger,
    task: () => this.runOnce(),
  });

  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  onModuleInit(): void {
    this.retentionTask.start();
  }

  onModuleDestroy(): void {
    this.retentionTask.stop();
  }

  /** One bounded pass; exported for tests and for a future manual trigger. */
  async runOnce(now: Date = new Date()): Promise<TaskRetentionResult> {
    const cutoff = retentionCutoff(now);
    const events = await this.pruneEvents(cutoff);
    const activities = await this.pruneActivities(cutoff);
    return { events, activities };
  }

  private async pruneEvents(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("task_events as e")
      .innerJoin("tasks as t", "t.id", "e.task_id")
      .select("e.id")
      .where("t.status", "in", [...TERMINAL_TASK_STATUSES])
      .where(sql<boolean>`coalesce(t.completed_at, t.updated_at) < ${cutoff}`)
      .where(
        sql<boolean>`not exists (
          select 1 from cua_approvals a where a.task_id = t.id and a.status = 'pending'
        )`,
      )
      .where(
        sql<boolean>`not exists (
          select 1 from human_verifications h where h.task_id = t.id and h.status = 'pending'
        )`,
      )
      .orderBy("e.id", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("task_events")
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  private async pruneActivities(cutoff: string): Promise<number> {
    // project_activities carries the task id in its JSON payload; only rows
    // that resolve to an old terminal task are candidates.
    const rows = await this.db
      .selectFrom("project_activities")
      .innerJoin("tasks as t", (join) =>
        join.on(
          sql<boolean>`t.id = case
            when json_valid(project_activities.payload_json)
            then json_extract(project_activities.payload_json, '$.taskId')
          end`,
        ),
      )
      .select("project_activities.id")
      .where("t.status", "in", [...TERMINAL_TASK_STATUSES])
      .where(sql<boolean>`coalesce(t.completed_at, t.updated_at) < ${cutoff}`)
      .where(
        sql<boolean>`not exists (
          select 1 from cua_approvals a where a.task_id = t.id and a.status = 'pending'
        )`,
      )
      .where(
        sql<boolean>`not exists (
          select 1 from human_verifications h where h.task_id = t.id and h.status = 'pending'
        )`,
      )
      .orderBy("project_activities.id", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("project_activities")
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }
}
