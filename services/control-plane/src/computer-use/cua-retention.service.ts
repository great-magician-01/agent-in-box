import { rm } from "node:fs/promises";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { sql, type Kysely, type SqlBool } from "kysely";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  RETENTION_BATCH_SIZE,
  RETENTION_INTERVAL_MS,
  RETENTION_START_DELAY_MS,
  TERMINAL_TASK_STATUSES,
  retentionCutoff,
} from "../persistence/retention";

export const CUA_RETENTION_OPTIONS = Symbol("AGENT_IN_BOX_CUA_RETENTION_OPTIONS");

export interface CuaRetentionOptions {
  now?: () => Date;
  /** Tasks examined per pass; rows deleted per pass stay bounded separately. */
  taskBatchSize?: number;
}

export interface CuaRetentionResult {
  tasks: number;
  actions: number;
  screenshots: number;
  approvals: number;
  humanVerifications: number;
  skippedScreenshots: number;
}

/**
 * Prunes Computer Use history that can never be inspected again.
 *
 * Only rows of a task in a terminal state, whose terminal timestamp is older
 * than the shared 90-day window, are eligible. Pending approvals, screenshots
 * referenced by completion evidence, and screenshots still referenced by an
 * uncleaned action are always kept.
 */
@Injectable()
export class CuaRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CuaRetentionService.name);
  private readonly now: () => Date;
  private readonly taskBatchSize: number;
  private intervalTimer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Optional() @Inject(CUA_RETENTION_OPTIONS) options: CuaRetentionOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.taskBatchSize = Math.max(1, Math.min(500, options.taskBatchSize ?? 50));
  }

  onModuleInit(): void {
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn(`CUA retention pass failed: ${String(error)}`);
      });
    }, RETENTION_START_DELAY_MS);
    this.startTimer.unref();
    this.intervalTimer = setInterval(() => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn(`CUA retention pass failed: ${String(error)}`);
      });
    }, RETENTION_INTERVAL_MS);
    this.intervalTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.startTimer = null;
    this.intervalTimer = null;
  }

  async runOnce(now: Date = this.now()): Promise<CuaRetentionResult> {
    const result: CuaRetentionResult = {
      tasks: 0,
      actions: 0,
      screenshots: 0,
      approvals: 0,
      humanVerifications: 0,
      skippedScreenshots: 0,
    };
    if (this.running) return result;
    this.running = true;
    try {
      const cutoff = retentionCutoff(now);
      const tasks = await this.db
        .selectFrom("tasks")
        .select(["id", "result_json"])
        .where("status", "in", [...TERMINAL_TASK_STATUSES])
        // Terminal time, not creation time: a long task keeps its evidence for
        // the full window after it ends.
        .where(sql<SqlBool>`coalesce(completed_at, updated_at) < ${cutoff}`)
        .orderBy("id", "asc")
        .limit(this.taskBatchSize)
        .execute();
      if (tasks.length === 0) return result;
      result.tasks = tasks.length;
      const taskIds = tasks.map((task) => task.id);
      let budget = RETENTION_BATCH_SIZE;

      for (const task of tasks) {
        if (budget <= 0) break;
        // Approvals first: cua_approvals has ON DELETE CASCADE from
        // cua_actions, so deleting the action first would silently remove a
        // pending approval. A pending approval is never deleted.
        const approvalIds = await this.db
          .selectFrom("cua_approvals")
          .select("id")
          .where("task_id", "=", task.id)
          .where("status", "!=", "pending")
          .limit(budget)
          .execute();
        if (approvalIds.length > 0) {
          await this.db
            .deleteFrom("cua_approvals")
            .where(
              "id",
              "in",
              approvalIds.map((row) => row.id),
            )
            .execute();
          budget -= approvalIds.length;
          result.approvals += approvalIds.length;
        }
        if (budget <= 0) break;
        const verificationIds = await this.db
          .selectFrom("human_verifications")
          .select("id")
          .where("task_id", "=", task.id)
          .limit(budget)
          .execute();
        if (verificationIds.length > 0) {
          await this.db
            .deleteFrom("human_verifications")
            .where(
              "id",
              "in",
              verificationIds.map((row) => row.id),
            )
            .execute();
          budget -= verificationIds.length;
          result.humanVerifications += verificationIds.length;
        }
        if (budget <= 0) break;
        // An action still guarded by a pending approval is kept, so the cascade
        // above can never remove a decision the user has not made yet.
        const actionIds = await this.db
          .selectFrom("cua_actions")
          .select("id")
          .where("task_id", "=", task.id)
          .where((expression) =>
            expression.not(
              expression.exists(
                expression
                  .selectFrom("cua_approvals")
                  .select("cua_approvals.id")
                  .whereRef("cua_approvals.action_id", "=", "cua_actions.id")
                  .where("cua_approvals.status", "=", "pending"),
              ),
            ),
          )
          .limit(budget)
          .execute();
        if (actionIds.length > 0) {
          await this.db
            .deleteFrom("cua_actions")
            .where(
              "id",
              "in",
              actionIds.map((row) => row.id),
            )
            .execute();
          budget -= actionIds.length;
          result.actions += actionIds.length;
        }
      }

      if (budget > 0) {
        const screenshots = await this.db
          .selectFrom("cua_screenshots")
          .select(["id", "file_path"])
          .where("task_id", "in", taskIds)
          .orderBy("captured_at", "asc")
          .limit(budget)
          .execute();
        if (screenshots.length > 0) {
          const protectedIds = await this.protectedScreenshotIds(
            taskIds,
            tasks,
            screenshots.map((row) => row.id),
          );
          for (const screenshot of screenshots) {
            if (protectedIds.has(screenshot.id)) {
              result.skippedScreenshots += 1;
              continue;
            }
            try {
              // File first: a row without a file is worse than a file without a
              // row, and a failed unlink retries on the next pass.
              await rm(screenshot.file_path, { force: true });
            } catch (error) {
              result.skippedScreenshots += 1;
              this.logger.warn(
                `CUA screenshot file could not be removed, row kept: ${String(error)}`,
              );
              continue;
            }
            await this.db.deleteFrom("cua_screenshots").where("id", "=", screenshot.id).execute();
            result.screenshots += 1;
          }
        }
      }
      return result;
    } finally {
      this.running = false;
    }
  }

  /**
   * Screenshot ids that must survive this pass:
   * - any id referenced by the task's completion evidence (parse result_json),
   * - any id still referenced by a cua_actions row that was not deleted yet.
   */
  private async protectedScreenshotIds(
    taskIds: readonly string[],
    tasks: readonly { id: string; result_json: string | null }[],
    candidateIds: readonly string[],
  ): Promise<Set<string>> {
    const protectedIds = new Set<string>();
    for (const task of tasks) {
      if (!task.result_json) continue;
      try {
        collectScreenshotIds(JSON.parse(task.result_json) as unknown, protectedIds);
      } catch {
        // Unparseable evidence means we cannot prove a screenshot is unused;
        // the affected rows stay until the task row is pruned elsewhere.
      }
    }
    if (candidateIds.length === 0) return protectedIds;
    const referenced = await this.db
      .selectFrom("cua_actions")
      .select(["source_screenshot_id", "before_screenshot_id", "after_screenshot_id"])
      .where("task_id", "in", [...taskIds])
      .where((expression) =>
        expression.or([
          expression("source_screenshot_id", "in", [...candidateIds]),
          expression("before_screenshot_id", "in", [...candidateIds]),
          expression("after_screenshot_id", "in", [...candidateIds]),
        ]),
      )
      .execute();
    for (const row of referenced) {
      for (const id of [
        row.source_screenshot_id,
        row.before_screenshot_id,
        row.after_screenshot_id,
      ]) {
        if (id) protectedIds.add(id);
      }
    }
    return protectedIds;
  }
}

function collectScreenshotIds(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectScreenshotIds(item, into);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.screenshotId === "string" && record.screenshotId) {
    into.add(record.screenshotId);
  }
  for (const entry of Object.values(record)) collectScreenshotIds(entry, into);
}
