import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskReviewSubmitRequest } from "@agent-in-box/protocol";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskAcceptanceRepository } from "../persistence/repositories/task-acceptance-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { AcceptanceService, type TaskReviewSettlement } from "./acceptance.service";
import { HandoffService } from "./handoff.service";
import { TaskGovernanceController } from "./governance.controller";

let ctx: TestContext;
let tasks: TaskService;
let acceptance: AcceptanceService;
let controller: TaskGovernanceController;
let sequence = 0;

beforeEach(async () => {
  ctx = await createTestContext();
  sequence = 0;
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  mkdirSync(path.join(ctx.dir, "artifacts"), { recursive: true });
  tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    { artifactRoot: path.join(ctx.dir, "artifacts") },
    new ConversationRepository(ctx.app.db),
  );
  acceptance = new AcceptanceService(ctx.app.db, new TaskAcceptanceRepository(ctx.app.db));
  const handoffs = new HandoffService(ctx.app.db, new TaskHandoffRepository(ctx.app.db));
  controller = new TaskGovernanceController(acceptance, handoffs, tasks);
});

afterEach(async () => {
  await ctx.close();
});

async function createQueuedTask(dependsOn: string[] = []) {
  sequence += 1;
  const { task } = await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective: "评审结算任务 " + sequence,
    dependsOn,
    idempotencyKey: "review-settle-" + sequence,
  });
  return task;
}

async function createAwaitingWithPassedCriterion() {
  const task = await createQueuedTask();
  await tasks.transition(task.id, "running");
  await tasks.markAwaitingAcceptance(task.id, "已提交完成");
  const criteria = await acceptance.setCriteria(task.id, [
    { statement: "功能已实现", method: "review", required: true },
  ]);
  await acceptance.recordResults(
    task.id,
    [{ id: criteria[0]!.id, status: "passed", evidence: ["checked"] }],
    { actor: "human" },
  );
  return { taskId: task.id, criterionId: criteria[0]!.id };
}

describe("unified review settlement and human closure", () => {
  it("keeps online submission in awaiting_acceptance and unlocks dependents only on accept", async () => {
    const dependency = await createQueuedTask();
    const dependent = await createQueuedTask([dependency.id]);
    expect(dependent.status).toBe("created");
    await tasks.transition(dependency.id, "running");

    const awaiting = await tasks.submitForAcceptance(dependency.id, {
      summary: "在线 Worker 报告已完成",
      result: {
        offline: false,
        verified: true,
        verifiedAt: new Date().toISOString(),
        detail: null,
        evidence: [{ type: "process", verified: true, detail: "nginx running" }],
        artifacts: [],
        workerId: "worker-online",
      },
    });
    expect(awaiting.status).toBe("awaiting_acceptance");
    expect(awaiting.completedAt).toBeNull();
    // Dependents are NOT unlocked by worker self-report or evidence submission.
    expect((await tasks.get(dependent.id))?.status).toBe("created");

    // Baseline criteria were generated before entering acceptance.
    const baseline = await acceptance.listCriteria(dependency.id);
    expect(baseline.length).toBeGreaterThanOrEqual(2);
    expect(baseline.every((c) => c.status === "pending" && c.required)).toBe(true);

    const view = await acceptance.view(dependency.id);
    expect(view.taskStatus).toBe("awaiting_acceptance");
    expect(view.completion?.result.offline).toBe(false);
    expect(view.latestReview).toBeNull();

    // Zero-review settlement rejection on unmet baseline rolls back everything.
    await expect(
      controller.review(dependency.id, { verdict: "accepted", notes: "尝试直接通过" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await tasks.get(dependency.id))?.status).toBe("awaiting_acceptance");
    expect((await tasks.get(dependent.id))?.status).toBe("created");
    expect(await acceptance.listReviews(dependency.id)).toHaveLength(0);

    // Human marks baseline criteria passed via HTTP results endpoint, then accepts.
    const httpUpdated = await controller.recordResults(dependency.id, {
      results: baseline.map((item) => ({
        id: item.id,
        status: "passed",
        evidence: ["人工核对通过"],
      })),
    });
    expect(httpUpdated.every((item) => item.status === "passed")).toBe(true);
    const settled = await controller.review(dependency.id, {
      verdict: "accepted",
      notes: "人工验收通过",
    });
    expect(settled.task.status).toBe("completed");
    expect(settled.task.completedAt).not.toBeNull();
    expect((await tasks.get(dependent.id))?.status).toBe("queued");

    // task.status_changed outbox reflects committed states in order.
    const outbox = await ctx.app.db
      .selectFrom("outbox")
      .select(["topic", "payload_json"])
      .where("topic", "=", "task.status_changed")
      .execute();
    const transitions = outbox
      .map((row) => JSON.parse(row.payload_json) as { taskId?: string; to?: string })
      .filter((row) => row.taskId === dependency.id)
      .map((row) => row.to);
    expect(transitions.slice(-2)).toEqual(["awaiting_acceptance", "completed"]);
  });

  it("forces reviewer=human over HTTP and closes rejected needs_human with rework requeue", async () => {
    const { taskId } = await createAwaitingWithPassedCriterion();
    // Direct router needs_human review leaves the task awaiting acceptance.
    await acceptance.reviewAndSettle(tasks, taskId, {
      reviewer: "router",
      verdict: "needs_human",
      notes: "涉及外部发布，请本人拍板",
      gaps: ["外部影响需确认"],
    });
    expect((await tasks.get(taskId))?.status).toBe("awaiting_acceptance");
    const view = await controller.acceptanceView(taskId);
    expect(view.latestReview).toMatchObject({ reviewer: "router", verdict: "needs_human" });
    expect(view.taskStatus).toBe("awaiting_acceptance");

    // Human rejects via HTTP body even if body tries to spoof reviewer:"router".
    const spoofed = {
      reviewer: "router",
      verdict: "rejected",
      notes: "不允许直接发布，改成草稿",
      reworkInstruction: "改为保存草稿文件并补充证据",
    } as unknown as TaskReviewSubmitRequest;
    const result: TaskReviewSettlement = await controller.review(taskId, spoofed);
    expect(result.review.reviewer).toBe("human");
    expect(result.review.verdict).toBe("rejected");
    expect(result.task.status).toBe("queued");
    expect(result.rework).toMatchObject({ disposition: "requeued", status: "queued" });
    expect((await tasks.get(taskId))?.status).toBe("queued");

    const reviews = await acceptance.listReviews(taskId);
    expect(
      reviews.every((review) => review.reviewer !== "router" || review.verdict === "needs_human"),
    ).toBe(true);
    // Durable rework instruction and reset criteria prevent stale pass reuse.
    const criteria = await acceptance.listCriteria(taskId);
    expect(criteria.map((c) => c.status)).toEqual(["pending"]);
  });

  it("supports append criteria after needs_human review and human pass of human criteria", async () => {
    const { taskId, criterionId } = await createAwaitingWithPassedCriterion();
    await acceptance.setCriteria(
      taskId,
      [{ statement: "本人确认界面交互", method: "human", required: true }],
      { mode: "append", actor: "router" },
    );
    await acceptance.reviewAndSettle(tasks, taskId, {
      reviewer: "router",
      verdict: "needs_human",
      notes: "需要本人试用",
    });

    // Replace after review is blocked, but append after needs_human works.
    await expect(
      controller.setCriteria(taskId, {
        criteria: [{ statement: "新标准", method: "review" }],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const afterAppend = await controller.setCriteria(taskId, {
      mode: "append",
      criteria: [{ statement: "补充说明文档", method: "review", required: false }],
    });
    expect(afterAppend).toHaveLength(3);

    // Human review auto-passes human-method criterion and completes.
    const humanResults = await controller.recordResults(taskId, [
      { id: criterionId, status: "passed", evidence: ["复核"] },
    ]);
    expect(humanResults).toHaveLength(1);
    const settled = await controller.review(taskId, {
      verdict: "accepted",
      notes: "本人已试用通过",
    });
    expect(settled.task.status).toBe("completed");
    const finalCriteria = await acceptance.listCriteria(taskId);
    expect(finalCriteria.find((c) => c.method === "human")?.status).toBe("passed");
  });

  it("rolls back review row, criterion updates and status events if state transition fails", async () => {
    const { taskId, criterionId } = await createAwaitingWithPassedCriterion();
    // Add another criterion that we will waive inside the failing transaction.
    const appended = await acceptance.setCriteria(
      taskId,
      [{ statement: "附加说明", method: "review", required: false }],
      { mode: "append" },
    );
    expect(appended).toHaveLength(2);
    void criterionId;

    const outboxBefore = await ctx.app.db
      .selectFrom("outbox")
      .select("id")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    const maxOutboxId = outboxBefore?.id ?? 0;

    const failingTasks = new Proxy(tasks, {
      get(target, prop, receiver) {
        if (prop === "acceptTask") {
          return async () => {
            throw new Error("simulated failure during acceptTask");
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });

    await expect(
      acceptance.reviewAndSettle(failingTasks, taskId, {
        reviewer: "human",
        verdict: "accepted",
        notes: "这笔评审应当整体回滚",
        results: [
          {
            id: appended[1]!.id,
            status: "waived",
            evidence: ["临时豁免，随事务回滚"],
          },
        ],
      }),
    ).rejects.toThrow("simulated failure during acceptTask");

    // Nothing from the failed transaction persisted.
    expect(await acceptance.listReviews(taskId)).toHaveLength(0);
    expect((await tasks.get(taskId))?.status).toBe("awaiting_acceptance");
    const afterCriteria = await acceptance.listCriteria(taskId);
    expect(afterCriteria[1]?.status).toBe("pending");
    expect(afterCriteria[1]?.evidence).toEqual([]);
    const leakedOutbox = await ctx.app.db
      .selectFrom("outbox")
      .select("id")
      .where("id", ">", maxOutboxId)
      .execute();
    expect(leakedOutbox).toHaveLength(0);
  });

  it("blocks unreachable evidence on human HTTP review while allowing needs_human and later recovery", async () => {
    const task = await createQueuedTask();
    await tasks.transition(task.id, "running");
    const unreachableResult = {
      requestId: "req-unreachable-1",
      offline: true as const,
      verified: false,
      unreachable: true,
      verifiedAt: new Date().toISOString(),
      detail: "隧道断开",
      evidence: [],
      artifacts: [],
      artifactsPulled: false,
      artifactError: null,
      workerId: "worker-ssh",
    };
    await tasks.markAwaitingAcceptance(task.id, "离线报告完成", unreachableResult);
    const criteria = await acceptance.setCriteria(task.id, [
      { statement: "远端文件存在", method: "file", required: true },
    ]);

    for (const verdict of ["accepted", "rejected"] as const) {
      await expect(
        controller.review(task.id, { verdict, notes: "尝试结算" }),
      ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("暂不可达") });
    }
    expect((await tasks.get(task.id))?.status).toBe("awaiting_acceptance");
    expect(await acceptance.listReviews(task.id)).toHaveLength(0);

    // Background verifier later reaches the host and verifies evidence.
    await ctx.app.db
      .updateTable("tasks")
      .set({
        result_json: JSON.stringify({
          ...unreachableResult,
          verified: true,
          unreachable: false,
          detail: null,
          evidence: [{ type: "file", verified: true, detail: "ok", path: "/workspace/a" }],
        }),
      })
      .where("id", "=", task.id)
      .execute();

    await controller.recordResults(task.id, [
      { id: criteria[0]!.id, status: "passed", evidence: ["远端文件 sha256 一致"] },
    ]);
    const settled = await controller.review(task.id, {
      verdict: "accepted",
      notes: "证据恢复后人工通过",
    });
    expect(settled.task.status).toBe("completed");
  });
});
