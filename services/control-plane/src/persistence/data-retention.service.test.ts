import { randomUUID } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OutboxRepository } from "./repositories/outbox-repository";
import { TaskRepository } from "./repositories/task-repository";
import { WorkerRepository } from "./repositories/worker-repository";
import { DataRetentionService } from "./services/data-retention.service";
import { TaskService, type CreateTaskInput } from "./services/task-service";
import { databaseSpace, truncateWal } from "./space";
import { createTestContext, type TestContext } from "./testing/fixtures";

const NOW = new Date("2026-12-29T00:00:00.000Z");
const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-12-28T00:00:00.000Z";

const RETENTION_ENV = [
  "AGENT_IN_BOX_RETENTION_DAYS",
  "AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS",
  "AGENT_IN_BOX_DEDUP_RETENTION_DAYS",
  "AGENT_IN_BOX_IDEMPOTENCY_RETENTION_DAYS",
  "AGENT_IN_BOX_BOT_RETENTION_DAYS",
] as const;

let ctx: TestContext;
let tasks: TaskService;
let workers: WorkerRepository;
let retention: DataRetentionService;

beforeEach(async () => {
  ctx = await createTestContext();
  tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
  );
  workers = new WorkerRepository(ctx.app.db);
  retention = new DataRetentionService(ctx.app.db, ctx.app);
  // Every window is explicit here, so the tests do not depend on defaults.
  process.env.AGENT_IN_BOX_RETENTION_DAYS = "90";
  process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS = "30";
  process.env.AGENT_IN_BOX_DEDUP_RETENTION_DAYS = "7";
  process.env.AGENT_IN_BOX_IDEMPOTENCY_RETENTION_DAYS = "30";
  process.env.AGENT_IN_BOX_BOT_RETENTION_DAYS = "7";
});

afterEach(async () => {
  for (const name of RETENTION_ENV) delete process.env[name];
  await ctx.close();
});

function input(objective: string, idempotencyKey: string): CreateTaskInput {
  return {
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective,
    idempotencyKey,
  };
}

async function createWorker(): Promise<string> {
  const worker = await workers.createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi",
    engineVersion: "1.5.1",
    capabilitySet: [],
  });
  return worker.id;
}

async function ageTask(taskId: string): Promise<void> {
  await ctx.app.db
    .updateTable("tasks")
    .set({ completed_at: OLD, updated_at: OLD })
    .where("id", "=", taskId)
    .execute();
}

async function count(table: "processed_events" | "idempotency_keys"): Promise<number> {
  const row = await ctx.app.db
    .selectFrom(table)
    .select((expression) => expression.fn.countAll<number>().as("count"))
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

describe("DataRetentionService", () => {
  it("prunes dedup and idempotency rows outside their own windows", async () => {
    const task = (await tasks.create(input("idempotency", "idem-created"))).task;
    await ctx.app.db
      .updateTable("idempotency_keys")
      .set({ created_at: OLD })
      // Task creation stores the key project-scoped.
      .where("key", "=", `${ctx.projectId}:idem-created`)
      .execute();
    await ctx.app.db
      .insertInto("idempotency_keys")
      .values({ key: "idem-recent", task_id: task.id, request_hash: "hash", created_at: RECENT })
      .execute();
    await ctx.app.db
      .insertInto("processed_events")
      .values([
        { dedup_key: "event-old", processed_at: OLD },
        { dedup_key: "event-recent", processed_at: RECENT },
      ])
      .execute();

    const result = await retention.runOnce(NOW);
    expect(result.idempotencyKeys).toBe(1);
    expect(result.processedEvents).toBe(1);
    expect(await count("idempotency_keys")).toBe(1);
    expect(await count("processed_events")).toBe(1);
  });

  it("keeps pending inputs and resume evidence of Workers that are not archived yet", async () => {
    const archived = await createWorker();
    const recentlyArchived = await createWorker();
    await ctx.app.db
      .updateTable("workers")
      .set({ archived_at: OLD })
      .where("id", "=", archived)
      .execute();
    await ctx.app.db
      .updateTable("workers")
      .set({ archived_at: RECENT })
      .where("id", "=", recentlyArchived)
      .execute();
    const archivedShot = path.join(ctx.dir, "archived-resume.png");
    const recentShot = path.join(ctx.dir, "recent-resume.png");
    writeFileSync(archivedShot, "png");
    writeFileSync(recentShot, "png");
    const context = (id: string, workerId: string, screenshot: string) => ({
      id,
      worker_id: workerId,
      archive_id: null,
      restore_mode: "summary",
      screenshot_path: screenshot,
      screenshot_sha256: "hash",
      screenshot_width: 4,
      screenshot_height: 2,
      environment_json: "{}",
      created_at: OLD,
    });
    await ctx.app.db
      .insertInto("worker_resume_contexts")
      .values([
        context("ctx-archived", archived, archivedShot),
        context("ctx-recent", recentlyArchived, recentShot),
      ])
      .execute();
    const inputRow = (id: string, workerId: string, status: string, createdAt: string) => ({
      id,
      worker_id: workerId,
      kind: "follow_up",
      content: "text",
      status,
      created_at: createdAt,
      delivered_at: status === "delivered" ? createdAt : null,
    });
    await ctx.app.db
      .insertInto("worker_inputs")
      .values([
        inputRow("in-delivered", archived, "delivered", OLD),
        inputRow("in-cancelled", archived, "cancelled", OLD),
        inputRow("in-pending", archived, "pending", OLD),
        inputRow("in-recent", archived, "delivered", RECENT),
      ])
      .execute();

    const result = await retention.runOnce(NOW);
    expect(result.resumeContexts).toBe(1);
    expect(result.workerInputs).toBe(2);
    expect(existsSync(archivedShot)).toBe(false);
    expect(existsSync(recentShot)).toBe(true);
    const remaining = await ctx.app.db.selectFrom("worker_resume_contexts").select("id").execute();
    expect(remaining.map((row) => row.id)).toEqual(["ctx-recent"]);
    const inputs = await ctx.app.db.selectFrom("worker_inputs").select("id").execute();
    expect(inputs.map((row) => row.id).sort()).toEqual(["in-pending", "in-recent"]);
  });

  it("keeps queued bot messages and turns whose task still matters", async () => {
    const accountId = randomUUID();
    await ctx.app.db
      .insertInto("bot_accounts")
      .values({
        id: accountId,
        platform: "feishu",
        name: "bot",
        enabled: 1,
        app_id: "app",
        credential_provider_id: "provider",
        config_json: "{}",
        device_id: null,
        state: "connected",
        last_connected_at: null,
        last_error: null,
        last_event_at: null,
        created_at: OLD,
        updated_at: OLD,
      })
      .execute();
    const activeTask = (await tasks.create(input("active", "bot-active"))).task;
    const terminalTask = (await tasks.create(input("terminal", "bot-terminal"))).task;
    await tasks.cancel(terminalTask.id, "done");
    await ageTask(terminalTask.id);
    const pendingTask = (await tasks.create(input("pending", "bot-pending"))).task;
    await tasks.cancel(pendingTask.id, "cancelled while a verification is pending");
    await ageTask(pendingTask.id);
    // A failed task can still be retried with /retry, so its bot link must not
    // be cascaded away just because the 7-day bot window elapsed.
    const failedTask = (await tasks.create(input("failed retry", "bot-failed"))).task;
    await ctx.app.db
      .updateTable("tasks")
      .set({ status: "failed", error_code: "test_failure", error_message: "failed" })
      .where("id", "=", failedTask.id)
      .execute();
    await ageTask(failedTask.id);
    await ctx.app.db
      .insertInto("human_verifications")
      .values({
        id: "pending-verification",
        task_id: pendingTask.id,
        worker_id: await createWorker(),
        vm_id: ctx.vmId,
        reason: "manual step",
        screenshot_id: "screenshot-1",
        status: "pending",
        requested_at: RECENT,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      })
      .execute();

    const turn = (id: string, status: string) => ({
      id,
      account_id: accountId,
      platform: "feishu",
      platform_conversation_id: "chat",
      local_conversation_id: ctx.conversationId,
      identity_id: null,
      chat_id: null,
      user_text: "hello",
      status,
      assistant_text: null,
      error_message: null,
      created_at: OLD,
      updated_at: OLD,
      completed_at: status === "completed" ? OLD : null,
    });
    await ctx.app.db
      .insertInto("bot_turns")
      .values([
        turn("turn-done", "completed"),
        turn("turn-running", "running"),
        turn("turn-active-task", "completed"),
        turn("turn-pending-task", "completed"),
        turn("turn-terminal-task", "completed"),
        turn("turn-failed-task", "completed"),
      ])
      .execute();
    const link = (taskId: string, turnId: string) => ({
      task_id: taskId,
      turn_id: turnId,
      account_id: accountId,
      platform: "feishu",
      platform_conversation_id: "chat",
      created_at: OLD,
    });
    await ctx.app.db
      .insertInto("bot_task_links")
      .values([
        link(activeTask.id, "turn-active-task"),
        link(pendingTask.id, "turn-pending-task"),
        link(terminalTask.id, "turn-terminal-task"),
        link(failedTask.id, "turn-failed-task"),
      ])
      .execute();
    const outbound = (id: string, state: string, createdAt: string) => ({
      id,
      account_id: accountId,
      platform: "feishu",
      conversation_id: "chat",
      text: "reply",
      kind: "reply",
      ref_id: null,
      dedupe_key: id,
      reply_to_message_id: null,
      attachments_json: "[]",
      text_sent: 0,
      attachments_sent: 0,
      identity_id: null,
      chat_id: null,
      authorization_mode: "local",
      state,
      attempts: 0,
      next_attempt_at: createdAt,
      last_error: null,
      created_at: createdAt,
      sent_at: state === "sent" ? createdAt : null,
    });
    await ctx.app.db
      .insertInto("bot_outbound")
      .values([
        outbound("out-sent", "sent", OLD),
        outbound("out-failed", "failed", OLD),
        outbound("out-pending", "pending", OLD),
        outbound("out-sending", "sending", OLD),
        outbound("out-recent", "sent", RECENT),
      ])
      .execute();

    const result = await retention.runOnce(NOW);
    expect(result.botOutbound).toBe(2);
    expect(result.botTurns).toBe(2);
    const turns = await ctx.app.db.selectFrom("bot_turns").select("id").execute();
    expect(turns.map((row) => row.id).sort()).toEqual([
      "turn-active-task",
      "turn-failed-task",
      "turn-pending-task",
      "turn-running",
    ]);
    const outboundRows = await ctx.app.db.selectFrom("bot_outbound").select("id").execute();
    expect(outboundRows.map((row) => row.id).sort()).toEqual([
      "out-pending",
      "out-recent",
      "out-sending",
    ]);
    // The link of the pruned turn goes with it; the guarded links stay.
    const links = await ctx.app.db.selectFrom("bot_task_links").select("turn_id").execute();
    expect(links.map((row) => row.turn_id).sort()).toEqual([
      "turn-active-task",
      "turn-failed-task",
      "turn-pending-task",
    ]);
  });

  it("prunes user-visible history by its own window and keeps it forever at 0 days", async () => {
    const workerId = await createWorker();
    const message = (id: string, createdAt: string) => ({
      id,
      conversation_id: ctx.conversationId,
      worker_id: workerId,
      task_id: null,
      role: "assistant",
      mode: "text",
      content: "text",
      created_at: createdAt,
      idempotency_key: null,
    });
    const routerMessage = (id: string, createdAt: string) => ({
      id,
      conversation_id: ctx.conversationId,
      role: "assistant",
      content: "text",
      created_at: createdAt,
    });
    const toolCall = (id: string, createdAt: string) => ({
      id,
      conversation_id: ctx.conversationId,
      tool_name: "list_projects",
      args_json: "{}",
      result_json: "{}",
      status: "ok",
      error_code: null,
      error_message: null,
      duration_ms: 1,
      created_at: createdAt,
    });
    await ctx.app.db
      .insertInto("conversation_messages")
      .values([message("msg-old", OLD), message("msg-recent", RECENT)])
      .execute();
    await ctx.app.db
      .insertInto("router_messages")
      .values([routerMessage("router-old", OLD), routerMessage("router-recent", RECENT)])
      .execute();
    await ctx.app.db
      .insertInto("router_tool_calls")
      .values([toolCall("call-old", OLD), toolCall("call-recent", RECENT)])
      .execute();

    const result = await retention.runOnce(NOW);
    expect(result.conversationMessages).toBe(1);
    expect(result.routerMessages).toBe(1);
    expect(result.routerToolCalls).toBe(1);

    process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS = "0";
    await ctx.app.db.insertInto("conversation_messages").values(message("msg-kept", OLD)).execute();
    const kept = await retention.runOnce(NOW);
    expect(kept.conversationMessages).toBe(0);
    expect(kept.routerMessages).toBe(0);
    expect(kept.routerToolCalls).toBe(0);
    const ids = await ctx.app.db.selectFrom("conversation_messages").select("id").execute();
    expect(ids.map((row) => row.id).sort()).toEqual(["msg-kept", "msg-recent"]);
  });

  it("takes the chat window from the stored setting and skips chat when it is corrupt", async () => {
    delete process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS;
    const workerId = await createWorker();
    const message = (id: string) => ({
      id,
      conversation_id: ctx.conversationId,
      worker_id: workerId,
      task_id: null,
      role: "assistant",
      mode: "text",
      content: "text",
      created_at: OLD,
      idempotency_key: null,
    });
    await ctx.app.db
      .insertInto("conversation_messages")
      .values([message("msg-1"), message("msg-2")])
      .execute();
    await ctx.app.db
      .insertInto("app_settings")
      .values({
        key: "retention",
        value_json: JSON.stringify({ chatRetentionDays: 1 }),
        updated_at: RECENT,
      })
      .execute();

    expect((await retention.runOnce(NOW)).conversationMessages).toBe(2);

    await ctx.app.db.insertInto("conversation_messages").values(message("msg-3")).execute();
    await ctx.app.db
      .updateTable("app_settings")
      .set({ value_json: "{not json" })
      .where("key", "=", "retention")
      .execute();
    const skipped = await retention.runOnce(NOW);
    expect(skipped.conversationMessages).toBe(0);
    expect(
      await ctx.app.db.selectFrom("conversation_messages").select("id").execute(),
    ).toHaveLength(1);
  });

  it("returns freed pages to the operating system and truncates the WAL", async () => {
    process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS = "1";
    const workerId = await createWorker();
    await ctx.app.db
      .insertInto("conversation_messages")
      .values(
        Array.from({ length: 300 }, (_, index) => ({
          id: `big-${index}`,
          conversation_id: ctx.conversationId,
          worker_id: workerId,
          task_id: null,
          role: "assistant",
          mode: "text",
          content: "x".repeat(100_000),
          created_at: OLD,
          idempotency_key: null,
        })),
      )
      .execute();
    await truncateWal(ctx.app.db);
    const sizeBefore = statSync(ctx.app.filename).size;
    expect(sizeBefore).toBeGreaterThan(20 * 1024 * 1024);

    const result = await retention.runOnce(NOW);
    expect(result.conversationMessages).toBe(300);
    expect(result.reclaimedPages).toBeGreaterThan(0);
    expect(result.walTruncated).toBe(true);

    const after = await databaseSpace(ctx.app.db);
    expect(after.autoVacuum).toBe("incremental");
    expect(after.reclaimableBytes).toBeLessThan(after.pageSize * 64);
    expect(statSync(ctx.app.filename).size).toBeLessThan(sizeBefore / 2);
    expect(statSync(`${ctx.app.filename}-wal`).size).toBeLessThan(64 * 1024);
  });
});
