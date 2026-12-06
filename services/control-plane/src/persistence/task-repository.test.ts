import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OutboxRepository } from "./repositories/outbox-repository";
import { TaskRepository } from "./repositories/task-repository";
import { TaskService } from "./services/task-service";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;
let tasks: TaskRepository;
let service: TaskService;

beforeEach(async () => {
  ctx = await createTestContext();
  tasks = new TaskRepository(ctx.app.db);
  service = new TaskService(ctx.app.db, tasks, new OutboxRepository(ctx.app.db));
});

afterEach(async () => {
  await ctx.close();
});

describe("TaskRepository batch reads", () => {
  it("returns task routing contexts and tolerates an empty list", async () => {
    const { task } = await service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      originConversationId: ctx.conversationId,
      objective: "context lookup",
      idempotencyKey: "context-lookup",
    });
    expect(await tasks.listTaskContexts([])).toEqual([]);
    expect(await tasks.listTaskContexts([task.id, "missing"])).toEqual([
      { id: task.id, projectId: ctx.projectId, vmId: ctx.vmId },
    ]);
  });

  it("chunks IN lists so oversized buckets never hit the SQLite bind limit", async () => {
    const ids = Array.from({ length: 1_200 }, (_, index) => `missing-${index}`);
    await expect(tasks.listDependencyIds(ids)).resolves.toEqual([]);
    await expect(tasks.listTaskContexts(ids)).resolves.toEqual([]);
    await expect(tasks.listTaskStatuses(ids)).resolves.toEqual([]);
    await expect(tasks.listQueuedForVms(ids)).resolves.toEqual([]);
  });
});
