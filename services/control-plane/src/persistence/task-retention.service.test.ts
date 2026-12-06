import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OutboxRepository } from "./repositories/outbox-repository";
import { TaskRepository } from "./repositories/task-repository";
import { WorkerRepository } from "./repositories/worker-repository";
import { TaskRetentionService } from "./services/task-retention.service";
import { TaskService, type CreateTaskInput } from "./services/task-service";
import { createTestContext, type TestContext } from "./testing/fixtures";

const OLD = "2025-01-01T00:00:00.000Z";

let ctx: TestContext;
let tasks: TaskService;
let retention: TaskRetentionService;
let taskRepository: TaskRepository;

beforeEach(async () => {
  ctx = await createTestContext();
  taskRepository = new TaskRepository(ctx.app.db);
  tasks = new TaskService(ctx.app.db, taskRepository, new OutboxRepository(ctx.app.db));
  retention = new TaskRetentionService(ctx.app.db);
});

afterEach(async () => {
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

async function ageTask(taskId: string): Promise<void> {
  await ctx.app.db
    .updateTable("tasks")
    .set({ completed_at: OLD, updated_at: OLD })
    .where("id", "=", taskId)
    .execute();
}

describe("TaskRetentionService", () => {
  it("prunes history of old terminal tasks only", async () => {
    const terminal = (await tasks.create(input("terminal", "retention-terminal"))).task;
    await tasks.cancel(terminal.id, "done for retention");
    await ageTask(terminal.id);

    const active = (await tasks.create(input("active", "retention-active"))).task;
    const oldTerminalEvents = await taskRepository.listEvents(terminal.id);
    const activeEvents = await taskRepository.listEvents(active.id);
    expect(oldTerminalEvents.length).toBeGreaterThan(0);
    expect(activeEvents.length).toBeGreaterThan(0);

    const result = await retention.runOnce(new Date());
    expect(result.events).toBe(oldTerminalEvents.length);
    expect(await taskRepository.listEvents(terminal.id)).toHaveLength(0);
    expect(await taskRepository.listEvents(active.id)).toHaveLength(activeEvents.length);

    const activities = await ctx.app.db
      .selectFrom("project_activities")
      .select(["payload_json"])
      .execute();
    const payloads = activities.map((row) => JSON.parse(row.payload_json) as { taskId?: string });
    expect(payloads.some((payload) => payload.taskId === active.id)).toBe(true);
    expect(payloads.some((payload) => payload.taskId === terminal.id)).toBe(false);
  });

  it("never deletes history of a task with a pending approval", async () => {
    const worker = await new WorkerRepository(ctx.app.db).createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    const task = (await tasks.create(input("pending approval", "retention-approval"))).task;
    await tasks.cancel(task.id, "cancelled while a verification is pending");
    await ageTask(task.id);
    await ctx.app.db
      .insertInto("human_verifications")
      .values({
        id: "pending-verification",
        task_id: task.id,
        worker_id: worker.id,
        vm_id: ctx.vmId,
        reason: "manual step",
        screenshot_id: "screenshot-1",
        status: "pending",
        requested_at: new Date().toISOString(),
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      })
      .execute();

    const before = await taskRepository.listEvents(task.id);
    const result = await retention.runOnce(new Date());
    expect(result.events).toBe(0);
    expect(await taskRepository.listEvents(task.id)).toHaveLength(before.length);
  });

  it("deletes at most one batch per pass", async () => {
    const task = (await tasks.create(input("batched", "retention-batch"))).task;
    await tasks.cancel(task.id, "done");
    await ageTask(task.id);
    const now = new Date().toISOString();
    const extra = Array.from({ length: 505 }, (_, index) => ({
      task_id: task.id,
      type: "worker.step",
      payload_json: JSON.stringify({ index }),
      created_at: now,
    }));
    await ctx.app.db.insertInto("task_events").values(extra).execute();
    const total = (await taskRepository.listEvents(task.id)).length;
    expect(total).toBeGreaterThan(500);

    expect((await retention.runOnce(new Date())).events).toBe(500);
    expect((await retention.runOnce(new Date())).events).toBe(total - 500);
    expect((await retention.runOnce(new Date())).events).toBe(0);
  });
});
