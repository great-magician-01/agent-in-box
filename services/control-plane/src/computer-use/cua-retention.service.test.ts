import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { CuaRetentionService } from "./cua-retention.service";

const DAY = 24 * 60 * 60 * 1000;

let ctx: TestContext;
let tasks: TaskService;
let workers: WorkerRepository;
let leases: LeaseService;
let directory: string;
let workerId: string;

async function createTask(status: "queued" | "running" | "completed"): Promise<string> {
  await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    objective: `Task ${Math.random()}`,
    idempotencyKey: `retention-${Math.random()}`,
  });
  const claimed = await tasks.claimNext(ctx.vmId, workerId);
  if (!claimed) throw new Error("task was not claimed");
  // claimNext moves the task to running; ageTask() is what makes it terminal in
  // the retention tests, so no completion transition (and its evidence rules)
  // is needed here.
  void status;
  return claimed.id;
}

async function ageTask(taskId: string, days = 120): Promise<void> {
  const at = new Date(Date.now() - days * DAY).toISOString();
  await ctx.app.db
    .updateTable("tasks")
    .set({ status: "completed", completed_at: at, updated_at: at })
    .where("id", "=", taskId)
    .execute();
}

async function insertScreenshot(taskId: string, kind = "observation"): Promise<string> {
  const id = `shot-${Math.random().toString(36).slice(2)}`;
  const file = path.join(directory, `${id}.png`);
  await writeFile(file, Buffer.from("png"));
  await ctx.app.db
    .insertInto("cua_screenshots")
    .values({
      id,
      task_id: taskId,
      worker_id: workerId,
      vm_id: ctx.vmId,
      execution_attempt: 1,
      kind,
      width: 1280,
      height: 720,
      dpi: 96,
      scale_factor: 1,
      sha256: "a".repeat(64),
      file_path: file,
      size_bytes: 3,
      captured_at: new Date(Date.now() - 120 * DAY).toISOString(),
    })
    .execute();
  return id;
}

async function insertAction(
  taskId: string,
  screenshotId: string | null,
): Promise<{ id: string; leaseId: string }> {
  const lease = await leases.acquire({ vmId: ctx.vmId, owner: "worker", taskId });
  const id = `act-${Math.random().toString(36).slice(2)}`;
  await ctx.app.db
    .insertInto("cua_actions")
    .values({
      id,
      task_id: taskId,
      worker_id: workerId,
      vm_id: ctx.vmId,
      execution_attempt: 1,
      lease_id: lease.id,
      action_type: "click",
      action_json: JSON.stringify({ type: "click", point: { x: 1, y: 1 } }),
      source_screenshot_id: screenshotId,
      before_screenshot_id: screenshotId,
      after_screenshot_id: null,
      display_json: JSON.stringify({ width: 1280, height: 720, dpi: 96, scaleFactor: 1 }),
      status: "executed",
      result_json: null,
      error_code: null,
      error_message: null,
      approval_id: null,
      created_at: new Date(Date.now() - 120 * DAY).toISOString(),
      executed_at: null,
      duration_ms: null,
    })
    .execute();
  return { id, leaseId: lease.id };
}

beforeEach(async () => {
  ctx = await createTestContext();
  directory = await mkdtemp(path.join(os.tmpdir(), "cua-retention-"));
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
  );
  workers = new WorkerRepository(ctx.app.db);
  workerId = (
    await workers.createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    })
  ).id;
  leases = new LeaseService(ctx.app.db, new LeaseRepository(ctx.app.db));
});

afterEach(async () => {
  await ctx.close();
  await rm(directory, { recursive: true, force: true });
});

describe("CuaRetentionService", () => {
  it("prunes history of a terminal task whose terminal time is past the window", async () => {
    const taskId = await createTask("completed");
    const screenshotId = await insertScreenshot(taskId);
    const action = await insertAction(taskId, screenshotId);
    await ctx.app.db
      .insertInto("cua_approvals")
      .values({
        id: "approval-old",
        task_id: taskId,
        worker_id: workerId,
        action_id: action.id,
        execution_attempt: 1,
        action_type: "click",
        action_json: JSON.stringify({ type: "click" }),
        context_summary: "old",
        status: "approved",
        requested_at: new Date(Date.now() - 120 * DAY).toISOString(),
        expires_at: new Date(Date.now() - 119 * DAY).toISOString(),
        resolved_at: new Date(Date.now() - 119 * DAY).toISOString(),
        resolved_by: "local-user",
        resolution_note: null,
      })
      .execute();
    await ctx.app.db
      .insertInto("human_verifications")
      .values({
        id: "verification-old",
        task_id: taskId,
        worker_id: workerId,
        vm_id: ctx.vmId,
        execution_attempt: 1,
        reason: "old",
        screenshot_id: screenshotId,
        status: "cancelled",
        requested_at: new Date(Date.now() - 119 * DAY).toISOString(),
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      })
      .execute();
    await ageTask(taskId);

    const service = new CuaRetentionService(ctx.app.db);
    const result = await service.runOnce();

    expect(result.actions).toBe(1);
    expect(result.approvals).toBe(1);
    expect(result.humanVerifications).toBe(1);
    expect(result.screenshots).toBe(1);
    expect(await ctx.app.db.selectFrom("cua_actions").selectAll().execute()).toHaveLength(0);
    expect(await ctx.app.db.selectFrom("cua_approvals").selectAll().execute()).toHaveLength(0);
    expect(await ctx.app.db.selectFrom("human_verifications").selectAll().execute()).toHaveLength(
      0,
    );
    expect(await ctx.app.db.selectFrom("cua_screenshots").selectAll().execute()).toHaveLength(0);
    await expect(
      rm(path.join(directory, `${screenshotId}.png`), { force: false }),
    ).rejects.toBeTruthy();
  });

  it("keeps every row of a task that is not terminal", async () => {
    const taskId = await createTask("running");
    const screenshotId = await insertScreenshot(taskId);
    await insertAction(taskId, screenshotId);

    const service = new CuaRetentionService(ctx.app.db);
    const result = await service.runOnce();

    expect(result.tasks).toBe(0);
    expect(await ctx.app.db.selectFrom("cua_actions").selectAll().execute()).toHaveLength(1);
    expect(await ctx.app.db.selectFrom("cua_screenshots").selectAll().execute()).toHaveLength(1);
  });

  it("never removes a pending approval or a screenshot referenced by completion evidence", async () => {
    const taskId = await createTask("completed");
    const evidenceShot = await insertScreenshot(taskId, "completion");
    const action = await insertAction(taskId, null);
    await ctx.app.db
      .insertInto("cua_approvals")
      .values({
        id: "approval-pending",
        task_id: taskId,
        worker_id: workerId,
        action_id: action.id,
        execution_attempt: 1,
        action_type: "click",
        action_json: JSON.stringify({ type: "click" }),
        context_summary: "still waiting",
        status: "pending",
        requested_at: new Date(Date.now() - 120 * DAY).toISOString(),
        expires_at: new Date(Date.now() + DAY).toISOString(),
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      })
      .execute();
    await ctx.app.db
      .updateTable("tasks")
      .set({
        result_json: JSON.stringify({
          evidence: [{ type: "screenshot", verified: true, screenshotId: evidenceShot }],
        }),
      })
      .where("id", "=", taskId)
      .execute();
    await ageTask(taskId);

    const service = new CuaRetentionService(ctx.app.db);
    await service.runOnce();

    const approvals = await ctx.app.db.selectFrom("cua_approvals").selectAll().execute();
    expect(approvals.map((row) => row.id)).toEqual(["approval-pending"]);
    const screenshots = await ctx.app.db.selectFrom("cua_screenshots").selectAll().execute();
    expect(screenshots.map((row) => row.id)).toEqual([evidenceShot]);
  });
});
