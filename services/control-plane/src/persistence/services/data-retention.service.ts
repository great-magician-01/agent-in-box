import { rm } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { sql, type Kysely } from "kysely";
import {
  RETENTION_BATCH_SIZE,
  RETENTION_INTERVAL_MS,
  RETENTION_START_DELAY_MS,
  botRetentionDays,
  dedupRetentionDays,
  historyRetentionDays,
  idempotencyRetentionDays,
  retentionCutoffFor,
} from "../retention";
import { effectiveConversationRetentionDays } from "../retention-settings";
import { ensureRetentionIndexes } from "../retention-indexes";
import type { DatabaseSchema } from "../schema";
import type { AppDatabase } from "../database";
import {
  databaseSpace,
  incrementalVacuum,
  prepareIncrementalAutoVacuum,
  truncateWal,
} from "../space";
import { APP_DATABASE, KYSELY } from "../tokens";

/**
 * Wall-clock budget for one table in one pass. Deleting runs in bounded
 * batches inside this budget, so a first pass over a large backlog makes
 * progress without holding the write lock or the event loop for long.
 */
const PRUNE_BUDGET_MS = 2_000;

/** Wall-clock budget for returning freed pages to the operating system. */
const VACUUM_BUDGET_MS = 1_000;

/** Pages per incremental vacuum statement. */
const VACUUM_CHUNK_PAGES = 1_024;

/** Upper bound of pages returned to the operating system per pass. */
const VACUUM_MAX_PAGES = 262_144;

const TERMINAL_INPUT_STATUSES = ["delivered", "cancelled"] as const;
const TERMINAL_OUTBOUND_STATES = ["sent", "failed"] as const;
const TERMINAL_TURN_STATUSES = ["completed", "failed"] as const;
/**
 * A failed task can still be retried with /retry, so its bot link must stay.
 * Only completed or cancelled tasks can never notify that chat again.
 */
const BOT_LINK_SAFE_TASK_STATUSES = ["completed", "cancelled"] as const;

export interface DataRetentionResult {
  processedEvents: number;
  idempotencyKeys: number;
  workerInputs: number;
  resumeContexts: number;
  conversationMessages: number;
  routerMessages: number;
  routerToolCalls: number;
  botOutbound: number;
  botTurns: number;
  /** Freelist pages returned to the operating system by the incremental vacuum. */
  reclaimedPages: number;
  /** False when a reader or writer kept the WAL from being truncated. */
  walTruncated: boolean;
}

function emptyResult(): DataRetentionResult {
  return {
    processedEvents: 0,
    idempotencyKeys: 0,
    workerInputs: 0,
    resumeContexts: 0,
    conversationMessages: 0,
    routerMessages: 0,
    routerToolCalls: 0,
    botOutbound: 0,
    botTurns: 0,
    reclaimedPages: 0,
    walTruncated: false,
  };
}

/**
 * Prunes the tables that only ever grow and then hands the freed space back.
 *
 * Every table has its own window from the shared retention policy. Rows that
 * still carry work or a decision the user has not made yet are never touched:
 * pending Worker inputs, queued bot messages, running bot turns and turns
 * linked to a task that is not finished, can still be retried after failure,
 * or still waits for an approval.
 */
@Injectable()
export class DataRetentionService implements OnModuleDestroy {
  private readonly logger = new Logger(DataRetentionService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private running = false;
  /** Whether the one-time legacy auto_vacuum conversion has been settled. */
  private autoVacuumConversionSettled = false;
  /** Real-clock time of the last completed pass, for diagnostics. */
  lastRunAt: string | null = null;
  lastResult: DataRetentionResult | null = null;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Inject(APP_DATABASE) private readonly app: AppDatabase,
  ) {}

  /**
   * Called by the bootstrap after HTTP listening succeeds. The first pass is
   * delayed so desktop health checks complete before any heavy maintenance
   * (retention index creation or a legacy auto_vacuum VACUUM) starts.
   */
  startBackground(): void {
    if (this.stopped || this.timer) return;
    this.schedule(RETENTION_START_DELAY_MS);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.runOnce()
        .catch((error: unknown) => {
          this.logger.warn(
            `数据保留清理失败：${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          this.timer = null;
          this.schedule(RETENTION_INTERVAL_MS);
        });
    }, delay);
    // Background maintenance must never keep the control plane process alive.
    this.timer.unref();
  }

  /** One bounded pass; exported for tests and for a future manual trigger. */
  async runOnce(now: Date = new Date()): Promise<DataRetentionResult> {
    const result = emptyResult();
    if (this.running) return result;
    this.running = true;
    try {
      // startBackground() is called after HTTP listening and delays this pass
      // by 60s, so heavy maintenance never holds up desktop health checks.
      await this.prepareBackgroundMaintenance();
      const historyCutoff = retentionCutoffFor(historyRetentionDays(), now);
      const botCutoff = retentionCutoffFor(botRetentionDays(), now);
      // 0 days keeps user-visible chat forever. A corrupt stored setting must
      // not make the pass guess a window, so chat is left alone this round.
      let conversationCutoff: string | null = null;
      try {
        const conversationDays = await effectiveConversationRetentionDays(this.db);
        conversationCutoff =
          conversationDays > 0 ? retentionCutoffFor(conversationDays, now) : null;
      } catch (error) {
        this.logger.warn(
          `读取聊天记录保留时长失败，本轮跳过聊天记录清理：${error instanceof Error ? error.message : String(error)}`,
        );
      }

      result.processedEvents = await this.drain(() =>
        this.pruneProcessedEvents(retentionCutoffFor(dedupRetentionDays(), now)),
      );
      result.idempotencyKeys = await this.drain(() =>
        this.pruneIdempotencyKeys(retentionCutoffFor(idempotencyRetentionDays(), now)),
      );
      result.workerInputs = await this.drain(() => this.pruneWorkerInputs(historyCutoff));
      result.resumeContexts = await this.drain(() => this.pruneResumeContexts(historyCutoff));
      result.botOutbound = await this.drain(() => this.pruneBotOutbound(botCutoff));
      result.botTurns = await this.drain(() => this.pruneBotTurns(botCutoff));
      if (conversationCutoff) {
        result.conversationMessages = await this.drain(() =>
          this.pruneConversationMessages(conversationCutoff),
        );
        result.routerMessages = await this.drain(() =>
          this.pruneRouterMessages(conversationCutoff),
        );
        result.routerToolCalls = await this.drain(() =>
          this.pruneRouterToolCalls(conversationCutoff),
        );
      }

      const space = await this.reclaimSpace();
      result.reclaimedPages = space.pages;
      result.walTruncated = space.walTruncated;
      this.lastRunAt = new Date().toISOString();
      this.lastResult = result;
      return result;
    } finally {
      this.running = false;
    }
  }

  /**
   * One-time background maintenance that must not run before the control plane
   * is listening: creating retention indexes on historical tables and
   * converting a legacy auto_vacuum=none database with a full VACUUM. Both are
   * idempotent/bounded by the conversion size limit, and failures never stop
   * retention itself.
   */
  private async prepareBackgroundMaintenance(): Promise<void> {
    try {
      await ensureRetentionIndexes(this.db);
    } catch (error) {
      this.logger.warn(
        `创建保留索引失败，本轮清理可能较慢：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (this.autoVacuumConversionSettled) return;
    const result = await prepareIncrementalAutoVacuum({
      app: this.app,
      dataRoot: path.dirname(this.app.filename),
    });
    switch (result.status) {
      case "not-needed":
      case "converted":
        if (result.status === "converted") {
          this.logger.log(
            `后台维护已启用增量 vacuum（数据库 ${result.totalBytes} 字节，含 WAL ${result.walBytes} 字节）`,
          );
        }
        this.autoVacuumConversionSettled = true;
        return;
      case "failed":
        this.logger.warn(`启用增量 vacuum 失败，保留原有空间回收方式：${result.error}`);
        this.autoVacuumConversionSettled = true;
        return;
      case "skipped":
        if (result.reason === "size-limit") {
          this.logger.warn(
            `数据库 ${result.totalBytes} 字节（含 WAL ${result.walBytes} 字节），超过后台增量 vacuum 转换上限，保留原有空间回收方式`,
          );
          this.autoVacuumConversionSettled = true;
          return;
        }
        if (result.reason === "disabled") {
          this.logger.log("已通过环境变量禁用旧数据库增量 vacuum 转换");
          this.autoVacuumConversionSettled = true;
          return;
        }
        if (result.reason === "low-space") {
          this.logger.warn(
            `可用空间 ${result.freeBytes ?? 0} 字节不足以安全转换增量 vacuum（需要 ${result.requiredBytes ?? 0} 字节），下一轮维护重试`,
          );
        } else if (result.reason === "unknown-space") {
          this.logger.warn("无法确认可用空间，跳过本轮的增量 vacuum 转换");
        }
        // transaction / low-space / unknown-space may clear up: retry next pass.
        return;
    }
  }

  /**
   * Repeats one bounded batch step until the table is clean or the budget for
   * this table is spent. Each await on a macrotask lets the event loop serve
   * requests between batches.
   */
  private async drain(step: () => Promise<number>): Promise<number> {
    const deadline = Date.now() + PRUNE_BUDGET_MS;
    let total = 0;
    for (;;) {
      const deleted = await step();
      total += deleted;
      if (deleted === 0 || Date.now() >= deadline) return total;
      await yieldToEventLoop();
    }
  }

  private async pruneProcessedEvents(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("processed_events")
      .select("dedup_key")
      .where("processed_at", "<", cutoff)
      .orderBy("processed_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("processed_events")
      .where(
        "dedup_key",
        "in",
        rows.map((row) => row.dedup_key),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  private async pruneIdempotencyKeys(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("idempotency_keys")
      .select("key")
      .where("created_at", "<", cutoff)
      .orderBy("created_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("idempotency_keys")
      .where(
        "key",
        "in",
        rows.map((row) => row.key),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  private async pruneWorkerInputs(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("worker_inputs")
      .select("id")
      .where("status", "in", [...TERMINAL_INPUT_STATUSES])
      .where("created_at", "<", cutoff)
      .orderBy("created_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("worker_inputs")
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  /**
   * Resume evidence of a Worker that was archived before the window. The
   * screenshot file goes first: a row without a file is worse than a file
   * without a row, and a failed unlink is retried on the next pass.
   */
  private async pruneResumeContexts(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("worker_resume_contexts as c")
      .innerJoin("workers as w", "w.id", "c.worker_id")
      .select(["c.id", "c.screenshot_path"])
      .where("w.archived_at", "is not", null)
      .where("w.archived_at", "<", cutoff)
      .orderBy("c.created_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    let deleted = 0;
    for (const row of rows) {
      if (row.screenshot_path) {
        try {
          await rm(row.screenshot_path, { force: true });
        } catch (error) {
          this.logger.warn(
            `Worker 恢复截图无法删除，保留记录以便下次重试：${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
      }
      const result = await this.db
        .deleteFrom("worker_resume_contexts")
        .where("id", "=", row.id)
        .executeTakeFirst();
      deleted += Number(result.numDeletedRows ?? 0);
    }
    return deleted;
  }

  /**
   * Each terminal state is selected through its own branch of
   * bot_outbound_retention_idx(state, created_at): a single IN query lets
   * SQLite pick the old state index and sort every historical row instead.
   */
  private async pruneBotOutbound(cutoff: string): Promise<number> {
    const branches = TERMINAL_OUTBOUND_STATES.map(
      (state) => sql`
        select * from (
          select id, created_at
          from bot_outbound
          where state = ${state} and created_at < ${cutoff}
          order by created_at asc
          limit ${RETENTION_BATCH_SIZE}
        )
      `,
    );
    const rows = await sql<{ id: string }>`
      select id
      from (${sql.join(branches, sql` union all `)})
      order by created_at asc
      limit ${RETENTION_BATCH_SIZE}
    `.execute(this.db);
    if (rows.rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("bot_outbound")
      .where(
        "id",
        "in",
        rows.rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  /**
   * Terminal bot turns only, and never a turn whose task link still matters:
   * deleting a turn cascades to bot_task_links, which is how task notices and
   * approval prompts reach the chat. Failed tasks are retryable, so their link
   * is kept even though the turn itself is terminal.
   *
   * The query matches the background retention indexes:
   * bot_turns_retention_idx covers the range and order of
   * coalesce(completed_at, updated_at), bot_task_links_turn_idx turns each
   * NOT EXISTS guard into a covering index lookup instead of a full
   * bot_task_links scan, and the approval/verification indexes cover the two
   * pending checks.
   */
  private async pruneBotTurns(cutoff: string): Promise<number> {
    const rows = await sql<{ id: string }>`
      select t.id
      from bot_turns t
      where t.status in (${sql.join(TERMINAL_TURN_STATUSES.map((status) => sql`${status}`))})
        and coalesce(t.completed_at, t.updated_at) < ${cutoff}
        and not exists (
          select 1
          from bot_task_links l
          join tasks k on k.id = l.task_id
          where l.turn_id = t.id
            and (
              k.status not in (${sql.join(BOT_LINK_SAFE_TASK_STATUSES.map((status) => sql`${status}`))})
              or exists (
                select 1 from cua_approvals a where a.task_id = k.id and a.status = 'pending'
              )
              or exists (
                select 1 from human_verifications h where h.task_id = k.id and h.status = 'pending'
              )
            )
        )
      order by coalesce(t.completed_at, t.updated_at) asc
      limit ${RETENTION_BATCH_SIZE}
    `.execute(this.db);
    if (rows.rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("bot_turns")
      .where(
        "id",
        "in",
        rows.rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  private async pruneConversationMessages(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("conversation_messages")
      .select("id")
      .where("created_at", "<", cutoff)
      .orderBy("created_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("conversation_messages")
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  private async pruneRouterMessages(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("router_messages")
      .select("id")
      .where("created_at", "<", cutoff)
      .orderBy("created_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("router_messages")
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  private async pruneRouterToolCalls(cutoff: string): Promise<number> {
    const rows = await this.db
      .selectFrom("router_tool_calls")
      .select("id")
      .where("created_at", "<", cutoff)
      .orderBy("created_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    if (rows.length === 0) return 0;
    const result = await this.db
      .deleteFrom("router_tool_calls")
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }

  /**
   * Returns freed pages to the operating system and truncates the WAL. Without
   * the incremental vacuum the database file keeps every page a delete freed;
   * without the truncating checkpoint the WAL keeps its high-water mark.
   */
  private async reclaimSpace(): Promise<{ pages: number; walTruncated: boolean }> {
    const before = await databaseSpace(this.db);
    if (before.autoVacuum === "incremental" && before.freelistCount > 0) {
      if (this.app.sqlite.inTransaction) {
        // A transaction spanning an await owns the connection right now; the
        // pages stay on the freelist and are returned on the next pass.
        this.logger.debug("跳过增量 vacuum：当前有打开的事务");
      } else {
        const deadline = Date.now() + VACUUM_BUDGET_MS;
        let remaining = Math.min(before.freelistCount, VACUUM_MAX_PAGES);
        while (remaining > 0 && Date.now() < deadline) {
          const chunk = Math.min(remaining, VACUUM_CHUNK_PAGES);
          incrementalVacuum(this.app, chunk);
          remaining -= chunk;
          await yieldToEventLoop();
        }
      }
    }
    const after = await databaseSpace(this.db);
    const checkpoint = await truncateWal(this.db);
    if (checkpoint.busy) {
      this.logger.warn("WAL 截断检查点被占用，WAL 文件将在下一轮维护时回收");
    }
    return {
      pages: Math.max(0, before.freelistCount - after.freelistCount),
      walTruncated: !checkpoint.busy,
    };
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
