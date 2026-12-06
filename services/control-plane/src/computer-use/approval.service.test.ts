import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { nowIso } from "../persistence/time";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { ApprovalService } from "./approval.service";

let ctx: TestContext;
let approvals: ApprovalService;
let taskId: string;
let workerId: string;
let leaseId: string;

async function setup(): Promise<void> {
  ctx = await createTestContext();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  const tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
  );
  const workers = new WorkerRepository(ctx.app.db);
  const worker = await workers.createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    capabilitySet: ["computer_use"],
  });
  workerId = worker.id;
  await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    objective: "Approve a sensitive desktop action",
    idempotencyKey: "approval-wait-test",
  });
  const claimed = await tasks.claimNext(ctx.vmId, worker.id);
  if (!claimed) throw new Error("task was not claimed");
  taskId = claimed.id;
  await tasks.transition(taskId, "waiting_approval", { summary: "等待审批" });
  const leases = new LeaseService(ctx.app.db, new LeaseRepository(ctx.app.db));
  leaseId = (await leases.acquire({ vmId: ctx.vmId, owner: "worker", taskId })).id;
  // A one-second fallback poll proves the assertions below are driven by the
  // waiter registry, not by polling.
  approvals = new ApprovalService(ctx.app.db, tasks, { pollIntervalMs: 1000 });
}

/** cua_approvals.action_id is a foreign key to cua_actions. */
async function insertAction(actionId: string): Promise<void> {
  await ctx.app.db
    .insertInto("cua_actions")
    .values({
      id: actionId,
      task_id: taskId,
      worker_id: workerId,
      vm_id: ctx.vmId,
      execution_attempt: 1,
      lease_id: leaseId,
      action_type: "click",
      action_json: JSON.stringify({ type: "click", point: { x: 1, y: 1 } }),
      source_screenshot_id: null,
      before_screenshot_id: null,
      after_screenshot_id: null,
      display_json: JSON.stringify({ width: 1280, height: 720, dpi: 96, scaleFactor: 1 }),
      status: "pending_approval",
      result_json: null,
      error_code: null,
      error_message: null,
      approval_id: null,
      created_at: nowIso(),
      executed_at: null,
      duration_ms: null,
    })
    .execute();
}

async function requestApproval(timeoutMs = 5000) {
  const actionId = `action-${Math.random().toString(36).slice(2)}`;
  await insertAction(actionId);
  return approvals.request({
    taskId,
    workerId,
    actionId,
    actionType: "click",
    executionAttempt: 1,
    action: { type: "click", point: { x: 1, y: 1 } },
    contextSummary: "点击下载按钮",
    timeoutMs,
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

beforeEach(async () => {
  await setup();
});

afterEach(async () => {
  await ctx.close();
});

describe("ApprovalService waitForResolution", () => {
  it("wakes immediately when the approval is resolved during the wait", async () => {
    const pending = await requestApproval(5000);
    const started = Date.now();
    const waiting = approvals.waitForResolution(pending.id, 5000);
    await delay(40);
    await approvals.resolve(pending.id, "approved", "local-user", "ok");
    const resolved = await waiting;
    expect(resolved.status).toBe("approved");
    // The fallback poll is 1s; an event-driven wake returns far sooner.
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("expires into timed_out when the deadline passes", async () => {
    const pending = await requestApproval(80);
    const resolved = await approvals.waitForResolution(pending.id, 80);
    expect(resolved.status).toBe("timed_out");
    expect(resolved.resolvedBy).toBe("system");
  });

  it("cancels the approval when the task is no longer active", async () => {
    const pending = await requestApproval(5000);
    const resolved = await approvals.waitForResolution(
      pending.id,
      5000,
      undefined,
      async () => false,
    );
    expect(resolved.status).toBe("cancelled");
    expect(resolved.resolutionNote).toBe("任务已离开运行状态");
  });

  it("cancels the approval when the client disconnects", async () => {
    const pending = await requestApproval(5000);
    const controller = new AbortController();
    const waiting = approvals.waitForResolution(pending.id, 5000, controller.signal);
    await delay(40);
    const started = Date.now();
    controller.abort();
    const resolved = await waiting;
    expect(resolved.status).toBe("cancelled");
    expect(resolved.resolutionNote).toBe("Computer Use 请求已断开");
    expect(Date.now() - started).toBeLessThan(900);
  });
});
