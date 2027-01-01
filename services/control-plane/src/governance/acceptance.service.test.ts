import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskAcceptanceRepository } from "../persistence/repositories/task-acceptance-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { AcceptanceService } from "./acceptance.service";
import { HandoffService } from "./handoff.service";

let ctx: TestContext;
let tasks: TaskService;
let acceptance: AcceptanceService;
let handoffs: HandoffService;
let taskSequence = 0;

beforeEach(async () => {
  ctx = await createTestContext();
  taskSequence = 0;
  mkdirSync(path.join(ctx.dir, "artifacts"), { recursive: true });
  tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    { artifactRoot: path.join(ctx.dir, "artifacts") },
    new ConversationRepository(ctx.app.db),
  );
  acceptance = new AcceptanceService(ctx.app.db, new TaskAcceptanceRepository(ctx.app.db));
  handoffs = new HandoffService(ctx.app.db, new TaskHandoffRepository(ctx.app.db));
});

afterEach(async () => {
  await ctx.close();
});

async function createTask(): Promise<string> {
  taskSequence += 1;
  const { task } = await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective: "验收测试任务 " + taskSequence,
    idempotencyKey: "acceptance-test-" + taskSequence,
  });
  return task.id;
}

function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error("expected at least one item");
  return item;
}

function at<T>(items: T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error("expected an item at index " + index);
  return item;
}

describe("AcceptanceService criteria", () => {
  it("replaces criteria with ordinals 1..n and rejects empty or oversized lists", async () => {
    const taskId = await createTask();
    const created = await acceptance.setCriteria(taskId, [
      { statement: "构建通过", method: "command", spec: { command: "pnpm build" } },
      { statement: "截图确认", method: "screenshot", required: false },
    ]);
    expect(created.map((criterion) => criterion.ordinal)).toEqual([1, 2]);
    expect(created.map((criterion) => criterion.status)).toEqual(["pending", "pending"]);
    expect(first(created)).toMatchObject({
      taskId,
      statement: "构建通过",
      method: "command",
      spec: { command: "pnpm build" },
      required: true,
      evidence: [],
      verifiedAt: null,
    });
    expect(created[1]).toMatchObject({ spec: {}, required: false });

    const replaced = await acceptance.setCriteria(taskId, [
      { statement: "仅一条标准", method: "review" },
    ]);
    expect(replaced).toHaveLength(1);
    expect(first(replaced).ordinal).toBe(1);
    const listed = await acceptance.listCriteria(taskId);
    expect(listed.map((criterion) => criterion.id)).toEqual([first(replaced).id]);
    expect(listed.map((criterion) => criterion.ordinal)).toEqual([1]);

    await expect(acceptance.setCriteria(taskId, [])).rejects.toThrow();
    const oversized = Array.from({ length: 21 }, (_, index) => ({
      statement: "标准 " + (index + 1),
      method: "file" as const,
    }));
    await expect(acceptance.setCriteria(taskId, oversized)).rejects.toThrow();
    expect((await acceptance.listCriteria(taskId)).map((criterion) => criterion.id)).toEqual([
      first(replaced).id,
    ]);

    await expect(
      acceptance.setCriteria(taskId, [{ statement: "标准", method: "email" as never }]),
    ).rejects.toThrow();
    await expect(
      acceptance.setCriteria(taskId, [{ statement: "标准", method: "review", spec: [] as never }]),
    ).rejects.toThrow();
    await expect(
      acceptance.setCriteria(taskId, [{ statement: "s".repeat(1001), method: "review" }]),
    ).rejects.toThrow();
    await expect(
      acceptance.setCriteria("missing-task", [{ statement: "标准", method: "review" }]),
    ).rejects.toThrow();
  });

  it("records results only for criteria of the same task", async () => {
    const taskA = await createTask();
    const taskB = await createTask();
    const criterionA = first(
      await acceptance.setCriteria(taskA, [{ statement: "标准 A", method: "file" }]),
    );
    const criterionB = first(
      await acceptance.setCriteria(taskB, [{ statement: "标准 B", method: "file" }]),
    );

    await expect(
      acceptance.recordResults(taskA, [
        { id: criterionA.id, status: "passed", evidence: [{ file: "a.log" }] },
        { id: criterionB.id, status: "failed" },
      ]),
    ).rejects.toThrow();
    expect(first(await acceptance.listCriteria(taskA)).status).toBe("pending");
    expect(first(await acceptance.listCriteria(taskB)).status).toBe("pending");

    const updated = await acceptance.recordResults(taskA, [
      { id: criterionA.id, status: "passed", evidence: [{ file: "a.log" }] },
    ]);
    expect(first(updated)).toMatchObject({
      status: "passed",
      evidence: [{ file: "a.log" }],
    });
    expect(first(updated).verifiedAt).not.toBeNull();

    const reset = await acceptance.recordResults(taskA, [{ id: criterionA.id, status: "pending" }]);
    expect(first(reset).status).toBe("pending");
    expect(first(reset).verifiedAt).toBeNull();
    expect(first(reset).evidence).toEqual([]);

    const manyEvidence = Array.from({ length: 51 }, (_, index) => index);
    await expect(
      acceptance.recordResults(taskA, [
        { id: criterionA.id, status: "passed", evidence: manyEvidence },
      ]),
    ).rejects.toThrow();
  });
});

describe("AcceptanceService criteria replacement guard", () => {
  const conflict = {
    code: "conflict",
    message: "该任务已有验收结果或审查记录，不能整体替换验收标准",
  };

  it("allows the first criteria set on a task", async () => {
    const taskId = await createTask();
    const created = await acceptance.setCriteria(taskId, [
      { statement: "首次设置", method: "human" },
    ]);
    expect(first(created)).toMatchObject({ taskId, statement: "首次设置", status: "pending" });
    expect(await acceptance.listCriteria(taskId)).toHaveLength(1);
  });

  it("allows replacing criteria while every criterion is still pending", async () => {
    const taskId = await createTask();
    await acceptance.setCriteria(taskId, [{ statement: "标准 1", method: "file" }]);
    const replaced = await acceptance.setCriteria(taskId, [
      { statement: "标准 2", method: "review" },
      { statement: "标准 3", method: "command" },
    ]);
    expect(replaced.map((criterion) => criterion.statement)).toEqual(["标准 2", "标准 3"]);
    expect((await acceptance.listCriteria(taskId)).map((criterion) => criterion.statement)).toEqual(
      ["标准 2", "标准 3"],
    );
  });

  it("refuses replacement after a result was recorded and keeps the evidence", async () => {
    const taskId = await createTask();
    const criteria = await acceptance.setCriteria(taskId, [
      { statement: "标准 1", method: "file" },
      { statement: "标准 2", method: "review" },
    ]);
    await acceptance.recordResults(taskId, [
      { id: at(criteria, 0).id, status: "passed", evidence: [{ file: "a.log" }] },
    ]);

    await expect(
      acceptance.setCriteria(taskId, [{ statement: "新标准", method: "human" }]),
    ).rejects.toMatchObject(conflict);
    const listed = await acceptance.listCriteria(taskId);
    expect(listed.map((criterion) => criterion.id)).toEqual(
      criteria.map((criterion) => criterion.id),
    );
    expect(first(listed)).toMatchObject({
      status: "passed",
      evidence: [{ file: "a.log" }],
    });
  });

  it("refuses replacement after a review was recorded and keeps criteria and reviews", async () => {
    const taskId = await createTask();
    const criteria = await acceptance.setCriteria(taskId, [
      { statement: "标准 1", method: "file" },
    ]);
    await acceptance.review(taskId, {
      reviewer: "router",
      verdict: "rejected",
      gaps: [{ criterionId: first(criteria).id, reason: "证据不足" }],
    });

    await expect(
      acceptance.setCriteria(taskId, [{ statement: "新标准", method: "human" }]),
    ).rejects.toMatchObject(conflict);
    const listed = await acceptance.listCriteria(taskId);
    expect(listed.map((criterion) => criterion.id)).toEqual([first(criteria).id]);
    expect(await acceptance.listReviews(taskId)).toHaveLength(1);
    expect((await acceptance.latestReview(taskId))?.gaps).toEqual([
      { criterionId: first(criteria).id, reason: "证据不足" },
    ]);
  });
});

describe("AcceptanceService reviews and summary", () => {
  it("summarises criteria counts including requiredFailed and stores reviews newest first", async () => {
    const taskId = await createTask();
    const criteria = await acceptance.setCriteria(taskId, [
      { statement: "必须通过 1", method: "command", required: true },
      { statement: "必须通过 2", method: "file", required: true },
      { statement: "可选项失败", method: "review", required: false },
      { statement: "豁免项", method: "human", required: false },
    ]);
    expect(criteria).toHaveLength(4);

    await acceptance.recordResults(taskId, [
      { id: at(criteria, 0).id, status: "passed" },
      { id: at(criteria, 1).id, status: "failed", evidence: ["log"] },
      { id: at(criteria, 2).id, status: "failed" },
      { id: at(criteria, 3).id, status: "waived" },
    ]);

    expect(await acceptance.summary(taskId)).toEqual({
      total: 4,
      required: 2,
      passed: 1,
      failed: 2,
      pending: 0,
      waived: 1,
      requiredFailed: 1,
      completion: null,
    });

    const review = await acceptance.review(taskId, {
      reviewer: "router",
      verdict: "rejected",
      gaps: [{ criterionId: at(criteria, 1).id, reason: "缺少构建产物" }],
      notes: "需要返工",
    });
    expect(review).toMatchObject({
      taskId,
      reviewer: "router",
      verdict: "rejected",
      notes: "需要返工",
      gaps: [{ criterionId: at(criteria, 1).id, reason: "缺少构建产物" }],
    });

    const latest = await acceptance.review(taskId, {
      reviewer: "human",
      verdict: "needs_human",
    });
    expect(latest.gaps).toEqual([]);
    expect(latest.notes).toBeNull();

    const reviews = await acceptance.listReviews(taskId);
    expect(reviews.map((item) => item.id)).toEqual([latest.id, review.id]);
    expect((await acceptance.latestReview(taskId))?.id).toBe(latest.id);
    expect(await acceptance.latestReview("missing-task")).toBeNull();

    await expect(
      acceptance.review(taskId, { reviewer: "bot" as never, verdict: "accepted" }),
    ).rejects.toThrow();
    await expect(
      acceptance.review(taskId, { reviewer: "router", verdict: "maybe" as never }),
    ).rejects.toThrow();
    await expect(
      acceptance.review(taskId, {
        reviewer: "router",
        verdict: "accepted",
        gaps: Array.from({ length: 21 }, (_, index) => index),
      }),
    ).rejects.toThrow();
    await expect(
      acceptance.review(taskId, {
        reviewer: "router",
        verdict: "accepted",
        notes: "n".repeat(2001),
      }),
    ).rejects.toThrow();
    await expect(
      acceptance.review("missing-task", { reviewer: "router", verdict: "accepted" }),
    ).rejects.toThrow();
  });

  it("carries offline completion evidence into the acceptance summary and view", async () => {
    const taskId = await createTask();
    const criteria = await acceptance.setCriteria(taskId, [
      { statement: "产物存在", method: "file", required: true },
    ]);
    await acceptance.recordResults(taskId, [{ id: at(criteria, 0).id, status: "passed" }]);

    const offlineResult = {
      requestId: "req-offline-1",
      offline: true as const,
      verified: false,
      verifiedAt: "2026-01-02T03:00:00.000Z",
      detail: "远端文件实际值与断言不一致",
      evidence: [
        {
          type: "file" as const,
          verified: false,
          detail: "远端文件实际值与断言不一致",
          path: "/workspace/out.txt",
        },
      ],
      artifacts: [],
      workerId: "worker-offline",
    };
    await ctx.app.db
      .updateTable("tasks")
      .set({
        status: "awaiting_acceptance",
        latest_summary: "离线完成摘要",
        result_json: JSON.stringify(offlineResult),
      })
      .where("id", "=", taskId)
      .execute();

    const expectedCompletion = { summary: "离线完成摘要", result: offlineResult };
    expect((await acceptance.summary(taskId)).completion).toEqual(expectedCompletion);
    const view = await acceptance.view(taskId);
    expect(view.criteria).toHaveLength(1);
    expect(view.completion).toEqual(expectedCompletion);
    expect(view.summary.completion).toEqual(expectedCompletion);
    expect(view.summary).toMatchObject({ total: 1, required: 1, passed: 1 });

    // Non-offline results are ignored by the acceptance view.
    await ctx.app.db
      .updateTable("tasks")
      .set({ result_json: JSON.stringify({ evidence: [] }) })
      .where("id", "=", taskId)
      .execute();
    expect((await acceptance.view(taskId)).completion).toBeNull();
    expect((await acceptance.summary(taskId)).completion).toBeNull();
  });

  it("keeps handoff history and returns the newest handoff to readers", async () => {
    const taskId = await createTask();
    expect(await handoffs.latest(taskId)).toBeNull();

    const firstHandoff = await handoffs.upsert(taskId, null, {
      done: "完成 A",
      left: "剩余 B",
      where: "workspace",
      gotchas: "无",
      next: "继续 C",
    });
    const secondHandoff = await handoffs.upsert(taskId, null, {
      done: "完成 A+B",
      left: "",
      where: "workspace",
      gotchas: "注意锁文件",
      next: "收尾",
    });

    expect(firstHandoff.taskId).toBe(taskId);
    expect(firstHandoff.workerId).toBeNull();
    expect(secondHandoff.content).toEqual({
      done: "完成 A+B",
      left: "",
      where: "workspace",
      gotchas: "注意锁文件",
      next: "收尾",
    });
    expect(first(await handoffs.list(taskId)).id).toBe(secondHandoff.id);
    expect((await handoffs.latest(taskId))?.id).toBe(secondHandoff.id);
    const history = await handoffs.list(taskId);
    expect(history.map((item) => item.id)).toEqual([secondHandoff.id, firstHandoff.id]);

    await expect(
      handoffs.upsert(taskId, null, {
        done: "d".repeat(4001),
        left: "",
        where: "",
        gotchas: "",
        next: "",
      }),
    ).rejects.toThrow();
    await expect(
      handoffs.upsert(taskId, null, {
        done: "",
        left: "",
        where: "",
        gotchas: "",
        next: "",
      }),
    ).resolves.toBeDefined();
  });
});
