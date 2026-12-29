import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stat } from "node:fs/promises";
import path from "node:path";
import { AppDatabase } from "./database";
import { OutboxRepository } from "./repositories/outbox-repository";
import { TaskRepository } from "./repositories/task-repository";
import { TaskService } from "./services/task-service";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
  await ctx.close();
});

describe("database operations", () => {
  it("backs up a consistent database that can be reopened", async () => {
    const service = new TaskService(
      ctx.app.db,
      new TaskRepository(ctx.app.db),
      new OutboxRepository(ctx.app.db),
    );
    await service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      originConversationId: ctx.conversationId,
      objective: "Backup test task",
      idempotencyKey: "backup-key",
    });

    const backupPath = path.join(ctx.dir, "backup.sqlite");
    await ctx.app.backup(backupPath);

    const backup = AppDatabase.open({ filename: backupPath });
    const task = await backup.db.selectFrom("tasks").selectAll().executeTakeFirst();
    expect(task?.objective).toBe("Backup test task");
    expect(await backup.migrate()).toEqual([]);
    await backup.close();
  });

  it("exposes the WAL synchronous mode and truncates the WAL on checkpoint", async () => {
    const filename = path.join(ctx.dir, "wal-test.sqlite");
    const app = AppDatabase.open({ filename });
    try {
      await app.migrate();
      expect(app.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(app.sqlite.pragma("synchronous", { simple: true })).toBe(1);
      await app.db
        .insertInto("app_settings")
        .values({
          key: "checkpoint-test",
          value_json: "1",
          updated_at: "2026-12-29T00:00:00.000Z",
        })
        .execute();
      const wal = `${filename}-wal`;
      expect((await stat(wal)).size).toBeGreaterThan(0);

      const passive = await app.checkpoint("PASSIVE");
      expect(passive?.busy).toBe(0);
      expect(passive?.log).toBeGreaterThan(0);
      expect(passive?.checkpointed).toBe(passive?.log);

      // Add another frame, then TRUNCATE: the WAL file itself must become 0 bytes.
      await app.db
        .insertInto("app_settings")
        .values({
          key: "checkpoint-test-2",
          value_json: "2",
          updated_at: "2026-12-29T00:00:00.000Z",
        })
        .execute();
      const truncated = await app.checkpoint("TRUNCATE");
      expect(truncated?.busy).toBe(0);
      expect((await stat(wal)).size).toBe(0);
    } finally {
      await app.close();
    }

    // FULL stays available for callers that need every commit fsynced.
    const full = AppDatabase.open({ filename, synchronous: "FULL" });
    try {
      expect(full.sqlite.pragma("synchronous", { simple: true })).toBe(2);
    } finally {
      await full.close();
    }
  }, 30_000);

  it("does not allow invalid foreign keys", async () => {
    await expect(
      ctx.app.db
        .insertInto("tasks")
        .values({
          id: "bad-task",
          project_id: "missing-project",
          vm_id: ctx.vmId,
          origin_conversation_id: ctx.conversationId,
          assigned_worker_id: null,
          parent_task_id: null,
          objective: "Invalid task",
          status: "created",
          priority: 0,
          latest_summary: null,
          error_code: null,
          created_at: "2026-11-10T00:00:00.000Z",
          updated_at: "2026-11-10T00:00:00.000Z",
          attempt_count: 0,
          started_at: null,
          completed_at: null,
        })
        .execute(),
    ).rejects.toThrow();
  });
});
