import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskDecisionController } from "./governance.controller";
import { DecisionRequestService, type TaskDecisionRequestInput } from "./decision-request.service";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskDecisionRequestRepository } from "../persistence/repositories/task-decision-request-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";

let ctx: TestContext;
let decisions: DecisionRequestService;
let tasks: TaskService;
let workers: WorkerRepository;
let sequence = 0;

beforeEach(async () => {
  ctx = await createTestContext();
  sequence = 0;
  decisions = new DecisionRequestService(
    ctx.app.db,
    new TaskDecisionRequestRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
  );
  tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    { artifactRoot: ctx.dir + "/artifacts" },
    new ConversationRepository(ctx.app.db),
  );
  workers = new WorkerRepository(ctx.app.db);
});

afterEach(async () => {
  await ctx.close();
});

async function createTask(): Promise<string> {
  sequence += 1;
  const { task } = await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective: "决策请求测试任务 " + sequence,
    idempotencyKey: "decision-request-test-" + sequence,
  });
  return task.id;
}

async function createWorker(): Promise<string> {
  const worker = await workers.createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    capabilitySet: ["computer_use"],
  });
  return worker.id;
}

function requestInput(overrides: Partial<TaskDecisionRequestInput> = {}): TaskDecisionRequestInput {
  return {
    requestId: "req-1",
    what: "删除工作区外的旧备份目录",
    why: "释放磁盘空间以继续构建",
    impact: "将永久删除 /backup 下的历史归档",
    ...overrides,
  };
}

describe("DecisionRequestService", () => {
  it("records a pending request with task and worker attribution", async () => {
    const taskId = await createTask();
    const workerId = await createWorker();
    const record = await decisions.record(taskId, workerId, requestInput());
    expect(record).toMatchObject({
      taskId,
      workerId,
      requestId: "req-1",
      what: "删除工作区外的旧备份目录",
      why: "释放磁盘空间以继续构建",
      impact: "将永久删除 /backup 下的历史归档",
      status: "pending",
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
    });
    expect(record.id).toBeTruthy();
    expect(record.createdAt).toBeTruthy();

    const anonymous = await decisions.record(taskId, null, requestInput({ requestId: "req-2" }));
    expect(anonymous.workerId).toBeNull();
    expect(await decisions.list(taskId)).toHaveLength(2);
  });

  it("is idempotent on taskId and requestId", async () => {
    const taskId = await createTask();
    const first = await decisions.record(taskId, null, requestInput());
    const repeat = await decisions.record(
      taskId,
      null,
      requestInput({ what: "不同的内容不应覆盖已有请求" }),
    );
    expect(repeat.id).toBe(first.id);
    expect(repeat.what).toBe(first.what);
    expect(await decisions.list(taskId)).toHaveLength(1);

    const otherTask = await createTask();
    const other = await decisions.record(otherTask, null, requestInput());
    expect(other.id).not.toBe(first.id);
  });

  it("validates the task, worker and every field", async () => {
    const taskId = await createTask();
    const missingTask = requestInput();
    await expect(decisions.record("missing-task", null, missingTask)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(decisions.record(taskId, "missing-worker", requestInput())).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      decisions.record(taskId, null, requestInput({ requestId: "  " })),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(decisions.record(taskId, null, requestInput({ what: "" }))).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(
      decisions.record(taskId, null, requestInput({ why: "x".repeat(2001) })),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      decisions.record(taskId, null, requestInput({ impact: 42 as never })),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(await decisions.list(taskId)).toHaveLength(0);
  });

  it("lists a task's requests newest first and pending requests across tasks with a limit", async () => {
    const taskA = await createTask();
    const taskB = await createTask();
    const approved = await decisions.record(taskA, null, requestInput({ requestId: "a-1" }));
    const pending = await decisions.record(taskA, null, requestInput({ requestId: "a-2" }));
    await decisions.resolve(approved.id, { approve: true }, "human");
    const otherPending = await decisions.record(taskB, null, requestInput({ requestId: "b-1" }));

    const listed = await decisions.list(taskA);
    expect(listed.map((record) => record.id)).toEqual([pending.id, approved.id]);

    const pendingOnly = await decisions.listPending();
    expect(pendingOnly.map((record) => record.id).sort()).toEqual(
      [pending.id, otherPending.id].sort(),
    );
    expect(pendingOnly.every((record) => record.status === "pending")).toBe(true);

    const limited = await decisions.listPending(1);
    expect(limited).toHaveLength(1);
    await expect(decisions.listPending(0)).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("resolves only pending requests and records the resolution state", async () => {
    const taskId = await createTask();
    const approved = await decisions.record(taskId, null, requestInput({ requestId: "a" }));
    const rejected = await decisions.record(taskId, null, requestInput({ requestId: "b" }));

    const resolvedApproved = await decisions.resolve(
      approved.id,
      { approve: true, note: "  同意执行  " },
      "router",
    );
    expect(resolvedApproved).toMatchObject({
      status: "approved",
      resolvedBy: "router",
      resolutionNote: "同意执行",
    });
    expect(resolvedApproved.resolvedAt).not.toBeNull();

    const resolvedRejected = await decisions.resolve(rejected.id, { approve: false }, "human");
    expect(resolvedRejected).toMatchObject({
      status: "rejected",
      resolvedBy: "human",
      resolutionNote: null,
    });

    await expect(
      decisions.resolve(approved.id, { approve: false }, "router"),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await decisions.list(taskId))[1]).toMatchObject({ status: "approved" });

    await expect(
      decisions.resolve("missing-id", { approve: true }, "router"),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(decisions.resolve(rejected.id, { approve: true }, "router")).rejects.toMatchObject(
      { code: "conflict" },
    );
    await expect(
      decisions.resolve(approved.id, { approve: "yes" as never }, "router"),
    ).rejects.toMatchObject({ code: "validation_failed" });

    const another = await decisions.record(taskId, null, requestInput({ requestId: "c" }));
    await expect(decisions.resolve(another.id, { approve: true }, "router")).resolves.toMatchObject(
      { status: "approved" },
    );
  });

  it("writes a task.decision_resolved outbox event for router and human resolutions", async () => {
    const taskId = await createTask();
    const routerRequest = await decisions.record(
      taskId,
      null,
      requestInput({ requestId: "router-1", what: "重启生产服务" }),
    );
    const humanRequest = await decisions.record(
      taskId,
      null,
      requestInput({ requestId: "human-1", what: "删除旧备份" }),
    );
    await decisions.resolve(routerRequest.id, { approve: true, note: "  同意执行  " }, "router");
    await decisions.resolve(humanRequest.id, { approve: false }, "human");

    const rows = await ctx.app.db
      .selectFrom("outbox")
      .selectAll()
      .where("topic", "=", "task.decision_resolved")
      .orderBy("id", "asc")
      .execute();
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0]!.payload_json)).toEqual({
      taskId,
      decisionId: routerRequest.id,
      requestId: "router-1",
      approve: true,
      what: "重启生产服务",
      resolvedBy: "router",
      note: "同意执行",
    });
    expect(JSON.parse(rows[1]!.payload_json)).toEqual({
      taskId,
      decisionId: humanRequest.id,
      requestId: "human-1",
      approve: false,
      what: "删除旧备份",
      resolvedBy: "human",
      note: null,
    });

    // Rejected resolutions (conflict / not found) never add an outbox row.
    await expect(
      decisions.resolve(routerRequest.id, { approve: false }, "router"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      decisions.resolve(routerRequest.id, { approve: false }, "human", { taskId: "other-task" }),
    ).rejects.toMatchObject({ code: "not_found" });
    const afterFailures = await ctx.app.db
      .selectFrom("outbox")
      .select("id")
      .where("topic", "=", "task.decision_resolved")
      .execute();
    expect(afterFailures).toHaveLength(2);
  });

  it("scopes resolution to a task when the controller supplies one", async () => {
    const taskA = await createTask();
    const taskB = await createTask();
    const record = await decisions.record(taskA, null, requestInput());
    await expect(
      decisions.resolve(record.id, { approve: true }, "human", { taskId: taskB }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await decisions.list(taskA))[0]).toMatchObject({ status: "pending" });
    const resolved = await decisions.resolve(record.id, { approve: true }, "human", {
      taskId: taskA,
    });
    expect(resolved.status).toBe("approved");
  });
});

describe("TaskDecisionController HTTP routes", () => {
  it("lists task decisions and resolves them as the human", async () => {
    const taskId = await createTask();
    const record = await decisions.record(taskId, null, requestInput());
    const controller = new TaskDecisionController(decisions);

    const listed = await controller.list(taskId);
    expect(listed.map((item) => item.id)).toEqual([record.id]);

    const resolved = await controller.resolve(taskId, record.id, {
      approve: true,
      note: "人工批准",
    });
    expect(resolved).toMatchObject({
      id: record.id,
      status: "approved",
      resolvedBy: "human",
      resolutionNote: "人工批准",
    });
    expect((await controller.list(taskId))[0]).toMatchObject({ status: "approved" });
  });

  it("validates the resolve body and rejects a mismatched task", async () => {
    const taskA = await createTask();
    const taskB = await createTask();
    const record = await decisions.record(taskA, null, requestInput());
    const controller = new TaskDecisionController(decisions);

    await expect(
      controller.resolve(taskA, record.id, { approve: "yes" as never }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(controller.resolve(taskB, record.id, { approve: false })).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await controller.list(taskA))[0]).toMatchObject({ status: "pending" });
  });
});
