import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CuaCompleteRequest,
  GuestDesktopInfo,
  GuestScreenshot,
  GuestVerifyRequest,
} from "@agent-in-box/protocol";
import { HandoffService } from "../governance/handoff.service";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { PersistenceError } from "../persistence/errors";
import { SettingsService } from "../settings/settings.service";
import type { GuestService } from "../vms/guest.service";
import type { TaskFileService } from "../tasks/task-file.service";
import { ApprovalService } from "./approval.service";
import { bindCompletionHandoffs } from "./cua-execution/complete";
import { CuaExecutionService } from "./cua-execution.service";
import { CuaPolicyService } from "./cua-policy.service";
import { CuaTokenService, type CuaTokenContext } from "./cua-token.service";

class FakeGuest {
  display: GuestDesktopInfo = {
    displayServer: "x11",
    width: 1280,
    height: 720,
    dpi: 96,
    scaleFactor: 1,
  };
  screen = Buffer.from("screen-frame-1");
  inputCalls: Array<{ action: unknown; actionId?: string; timeoutMs?: number }> = [];
  verifyCalls: GuestVerifyRequest[] = [];
  verifyOk = true;
  failInput = false;
  advanceScreen = true;
  observeError: Error | null = null;
  inputError: Error | null = null;
  inputGate: Promise<void> | null = null;
  inputStarted: (() => void) | null = null;

  async observe(): Promise<{ desktop: GuestDesktopInfo; screenshot: GuestScreenshot }> {
    if (this.observeError) throw this.observeError;
    const screenshot: GuestScreenshot = {
      actionId: "guest-shot",
      width: this.display.width,
      height: this.display.height,
      capturedAt: new Date().toISOString(),
      dataBase64: this.screen.toString("base64"),
    };
    return { desktop: { ...this.display }, screenshot };
  }

  async desktop(): Promise<GuestDesktopInfo> {
    return { ...this.display };
  }

  async input(
    _vmId: string,
    request: { action: unknown; actionId?: string; timeoutMs?: number },
  ): Promise<{ actionId: string; ok: boolean; error?: string }> {
    if (this.inputError) throw this.inputError;
    this.inputCalls.push(request);
    this.inputStarted?.();
    await this.inputGate;
    if (this.failInput)
      return { actionId: request.actionId ?? "guest", ok: false, error: "fake failure" };
    if (this.advanceScreen) this.screen = Buffer.from(`screen-frame-${this.inputCalls.length + 1}`);
    return { actionId: request.actionId ?? "guest", ok: true };
  }

  async verify(_vmId: string, request: GuestVerifyRequest) {
    this.verifyCalls.push(request);
    return {
      actionId: "verify",
      ok: this.verifyOk,
      checks: request.checks.map((check) => ({
        type: check.type,
        ok: this.verifyOk,
        ...(this.verifyOk ? {} : { errorCode: "fake_failure", error: "fake verify failure" }),
        ...(check.type === "file"
          ? { path: check.path, sizeBytes: 12, sha256: "a".repeat(64) }
          : {}),
        ...(check.type === "process" ? { pids: [123] } : {}),
      })),
    };
  }
}

interface Harness {
  ctx: TestContext;
  tasks: TaskService;
  leases: LeaseService;
  workers: WorkerRepository;
  policies: CuaPolicyService;
  approvals: ApprovalService;
  cua: CuaExecutionService;
  guest: FakeGuest;
  workerId: string;
  taskId: string;
  token: CuaTokenContext;
}

async function createHarness(
  options: { screenshotCacheBytes?: number; taskFiles?: TaskFileService } = {},
): Promise<Harness> {
  const ctx = await createTestContext();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  const tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    { artifactRoot: path.join(ctx.dir, "artifacts") },
  );
  const leaseRepository = new LeaseRepository(ctx.app.db);
  const leases = new LeaseService(ctx.app.db, leaseRepository);
  const workers = new WorkerRepository(ctx.app.db);
  const worker = await workers.createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    capabilitySet: ["computer_use"],
  });
  await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    objective: "Type a report into the desktop editor",
    idempotencyKey: `cua-test-${worker.id}`,
  });
  const claimed = await tasks.claimNext(ctx.vmId, worker.id);
  if (!claimed) throw new Error("task was not claimed");
  await leases.acquire({
    vmId: ctx.vmId,
    owner: "worker",
    taskId: claimed.id,
    ttlMs: 60_000,
  });
  await workers.updateRuntime(worker.id, {
    status: "running",
    currentTaskId: claimed.id,
    currentExecutionAttempt: claimed.attemptCount,
  });

  const policies = new CuaPolicyService(ctx.app.db, new SettingsService(ctx.app.db));
  const approvals = new ApprovalService(ctx.app.db, tasks, { pollIntervalMs: 25 });
  const guest = new FakeGuest();
  const cua = new CuaExecutionService(
    ctx.app.db,
    guest as unknown as GuestService,
    tasks,
    leaseRepository,
    policies,
    approvals,
    options.screenshotCacheBytes !== undefined
      ? { screenshotCacheBytes: options.screenshotCacheBytes }
      : {},
    options.taskFiles,
  );
  await cua.startExecution({
    taskId: claimed.id,
    workerId: worker.id,
    vmId: ctx.vmId,
    executionAttempt: claimed.attemptCount,
  });
  const tokenService = new CuaTokenService(ctx.app.db, { ttlMs: 60_000 });
  const issued = await tokenService.issue({
    workerId: worker.id,
    vmId: ctx.vmId,
    sessionId: "test-session",
    taskId: claimed.id,
    executionAttempt: claimed.attemptCount,
  });
  return {
    ctx,
    tasks,
    leases,
    workers,
    policies,
    approvals,
    cua,
    guest,
    workerId: worker.id,
    taskId: claimed.id,
    token: issued.context,
  };
}

let harness: Harness | null = null;

beforeEach(async () => {
  harness = await createHarness();
});

afterEach(async () => {
  await harness?.ctx.close();
  harness = null;
});

describe("CuaExecutionService", () => {
  it("bounds the screenshot cache by bytes and skips oversized entries", async () => {
    const h = await createHarness({ screenshotCacheBytes: 10 });
    try {
      const internal = h.cua as unknown as {
        rememberScreenshot: (id: string, data: string) => void;
        screenshotCache: Map<string, unknown>;
      };
      internal.rememberScreenshot("a", "123456");
      internal.rememberScreenshot("b", "123456");
      expect(internal.screenshotCache.has("a")).toBe(false);
      expect(internal.screenshotCache.has("b")).toBe(true);

      internal.rememberScreenshot("huge", "x".repeat(20));
      expect(internal.screenshotCache.has("huge")).toBe(false);
      expect(internal.screenshotCache.has("b")).toBe(true);
    } finally {
      await h.ctx.close();
    }
  });

  it("blocks desktop Computer Use on server-edition VMs while allowing only verified file/process completion", async () => {
    const h = await createHarness();
    const observeSpy = vi.spyOn(h.guest, "observe");
    try {
      await h.ctx.app.db
        .updateTable("vm_instances")
        .set({ edition: "server" })
        .where("id", "=", h.ctx.vmId)
        .execute();
      const expected = {
        code: "desktop_unavailable",
        message: "服务器版 VM 没有桌面，Computer Use 不可用",
      };
      await expect(h.cua.observe(h.token)).rejects.toMatchObject(expected);
      await expect(
        h.cua.act(h.token, { action: { type: "click", point: { x: 10, y: 10 } } }),
      ).rejects.toMatchObject(expected);
      await expect(
        h.cua.requestHumanVerification(h.token, {
          reason: "需要人工扫码",
          screenshotId: "observation-1",
        }),
      ).rejects.toMatchObject(expected);

      // Completion is allowed, but still enforces evidence rules and refuses screen evidence.
      await expect(
        h.cua.complete(h.token, { summary: "服务器任务", evidence: [] }),
      ).rejects.toMatchObject({ code: "validation_failed" });
      await expect(
        h.cua.complete(h.token, {
          summary: "服务器任务",
          evidence: [
            { type: "screenshot", screenshotId: "observation-1" },
            { type: "process", name: "nginx" },
          ],
        }),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: expect.stringContaining("不支持截图证据"),
      });
      expect(h.guest.verifyCalls).toHaveLength(0);
      expect(observeSpy).not.toHaveBeenCalled();

      const completed = await h.cua.complete(h.token, {
        summary: "服务已写入报告并运行",
        evidence: [
          {
            type: "file",
            path: "/home/worker/workspace/report.txt",
            sha256: "A".repeat(64),
            sizeBytes: 12,
          },
          { type: "process", name: "nginx" },
        ],
      });
      expect(completed.completed).toBe(false);
      expect(completed).toMatchObject({
        awaitingAcceptance: true,
        taskStatus: "awaiting_acceptance",
      });
      expect(h.guest.verifyCalls).toHaveLength(1);
      expect(h.guest.verifyCalls[0]?.checks).toEqual([
        {
          type: "file",
          path: "/home/worker/workspace/report.txt",
          sha256: "a".repeat(64),
          sizeBytes: 12,
        },
        { type: "process", name: "nginx" },
      ]);
      expect((await h.tasks.get(h.taskId))?.status).toBe("awaiting_acceptance");
      expect((await h.cua.execution(h.taskId))?.outcome).toBe("completed");
      expect(observeSpy).not.toHaveBeenCalled();
      expect(h.guest.inputCalls).toHaveLength(0);
    } finally {
      await h.ctx.close();
    }
  });

  it("observes, executes an action through the lease and records a task/worker trace", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    expect(observation.screenshotId).toMatch(/^observation-/);
    expect(observation.width).toBe(1280);

    const result = await h.cua.act(h.token, {
      action: { type: "click", point: { x: 100, y: 50 }, screenshotId: observation.screenshotId },
    });
    expect(result.ok).toBe(true);
    expect(h.guest.inputCalls).toHaveLength(1);
    expect(h.guest.inputCalls[0]?.action).toMatchObject({
      type: "click",
      point: { x: 100, y: 50 },
    });
    const trace = await h.cua.trace(h.taskId);
    expect(trace.execution?.stepCount).toBe(2);
    expect(trace.execution?.actionCount).toBe(1);
    expect(trace.actions).toHaveLength(1);
    expect(trace.actions[0]).toMatchObject({
      taskId: h.taskId,
      workerId: h.workerId,
      vmId: h.ctx.vmId,
      type: "click",
      status: "executed",
    });
    expect(trace.actions[0]?.leaseId).toBeTruthy();
    expect(trace.screenshots.length).toBeGreaterThanOrEqual(2);
  });

  it("cancels actions left in pending_approval when the execution finishes", async () => {
    const h = harness!;
    const lease = await h.leases.getActive(h.ctx.vmId);
    if (!lease) throw new Error("missing lease");
    await h.ctx.app.db
      .insertInto("cua_actions")
      .values({
        id: "abandoned-action",
        task_id: h.taskId,
        worker_id: h.workerId,
        vm_id: h.ctx.vmId,
        execution_attempt: 1,
        lease_id: lease.id,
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
        created_at: new Date().toISOString(),
        executed_at: null,
        duration_ms: null,
      })
      .execute();

    await h.cua.finishExecution(h.taskId, "cancelled");
    const row = await h.ctx.app.db
      .selectFrom("cua_actions")
      .select(["status", "error_code"])
      .where("id", "=", "abandoned-action")
      .executeTakeFirst();
    expect(row).toMatchObject({
      status: "cancelled",
      error_code: "cancelled_while_pending_approval",
    });
  });

  it("pages trace evidence from newest backwards without dropping entries", async () => {
    const h = harness!;
    const first = await h.cua.observe(h.token);
    const second = await h.cua.observe(h.token);

    const newest = await h.cua.trace(h.taskId, { limit: 1 });
    expect(newest.screenshots).toHaveLength(1);
    expect(newest.screenshots[0]?.id).toBe(second.screenshotId);
    expect(newest.truncated).toBe(true);
    expect(newest.nextOffset).toBe(1);

    const older = await h.cua.trace(h.taskId, { limit: 1, offset: 1 });
    expect(older.screenshots).toHaveLength(1);
    expect(older.screenshots[0]?.id).toBe(first.screenshotId);
    expect(older.nextOffset).toBeNull();
  });

  it("replays a completed action ID without another Guest input", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    const input = {
      actionId: "tool-stable-action-1",
      screenshotId: observation.screenshotId,
      action: { type: "click" as const, point: { x: 100, y: 50 } },
    };
    const first = await h.cua.act(h.token, input);
    const replayed = await h.cua.act(h.token, input);
    expect(replayed).toEqual(first);
    expect(h.guest.inputCalls).toHaveLength(1);
  });

  it("does not execute a queued action after the task is cancelled", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    let releaseInput!: () => void;
    let markInputStarted!: () => void;
    const inputStarted = new Promise<void>((resolve) => {
      markInputStarted = resolve;
    });
    h.guest.inputGate = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    h.guest.inputStarted = markInputStarted;
    const first = h.cua.act(h.token, {
      screenshotId: observation.screenshotId,
      action: { type: "click", point: { x: 100, y: 50 } },
    });
    await inputStarted;
    const queued = h.cua.act(h.token, { action: { type: "wait", milliseconds: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await h.tasks.cancel(h.taskId, "cancel while another action is queued");
    releaseInput();
    await expect(queued).rejects.toMatchObject({ code: "conflict" });
    await first.catch(() => undefined);
    expect(h.guest.inputCalls).toHaveLength(1);
  });

  it("rejects actions without an observation, with a stale screenshot or without the lease", async () => {
    const h = harness!;
    await expect(
      h.cua.act(h.token, { action: { type: "click", point: { x: 10, y: 10 } } }),
    ).rejects.toMatchObject({ code: "conflict" });

    const observation = await h.cua.observe(h.token);
    const first = await h.cua.act(h.token, {
      action: { type: "click", point: { x: 10, y: 10 }, screenshotId: observation.screenshotId },
    });
    await expect(
      h.cua.act(h.token, {
        action: { type: "click", point: { x: 20, y: 20 }, screenshotId: observation.screenshotId },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(first.screenshotId).toMatch(/^after-/);

    const lease = await h.leases.getActive(h.ctx.vmId);
    await h.leases.release(h.ctx.vmId, lease!.id);
    await expect(
      h.cua.act(h.token, {
        action: { type: "click", point: { x: 20, y: 20 }, screenshotId: first.screenshotId },
      }),
    ).rejects.toBeTruthy();
  });

  it("executes Chinese typing, scrolling and normalized drags", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { approvalActionTypes: [] });
    let observation = await h.cua.observe(h.token);
    const typed = await h.cua.act(h.token, {
      action: { type: "type_text", text: "中文滚动拖拽", screenshotId: observation.screenshotId },
    });
    const scrolled = await h.cua.act(h.token, {
      action: {
        type: "scroll",
        deltaX: 0,
        deltaY: -240,
        point: { x: 320, y: 240 },
        screenshotId: typed.screenshotId,
      },
    });
    const dragged = await h.cua.act(h.token, {
      action: {
        type: "drag",
        from: { x: 0.1, y: 0.2 },
        to: { x: 0.6, y: 0.7 },
        coordinateSpace: "normalized",
        screenshotId: scrolled.screenshotId,
      },
    });
    expect(dragged.ok).toBe(true);
    expect(h.guest.inputCalls.map((call) => (call.action as { type: string }).type)).toEqual([
      "type_text",
      "scroll",
      "drag",
    ]);
    expect(h.guest.inputCalls[0]?.action).toMatchObject({ text: "中文滚动拖拽" });
    expect(h.guest.inputCalls[1]?.action).toMatchObject({
      type: "scroll",
      deltaY: -240,
      point: { x: 320, y: 240 },
    });
    expect(h.guest.inputCalls[2]?.action).toMatchObject({
      type: "drag",
      from: { x: 128, y: 144 },
      to: { x: 768, y: 504 },
    });
    observation = await h.cua.observe(h.token);
    expect(observation.width).toBe(1280);
  });

  it("rejects coordinates from a screenshot after the display resolution changed", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    h.guest.display = { ...h.guest.display, width: 1600, height: 900 };
    await expect(
      h.cua.act(h.token, {
        action: { type: "click", point: { x: 10, y: 10 }, screenshotId: observation.screenshotId },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await h.cua.execution(h.taskId))?.requiresObservation).toBe(true);
    const fresh = await h.cua.observe(h.token);
    expect(fresh.width).toBe(1600);
    const result = await h.cua.act(h.token, {
      action: {
        type: "click",
        point: { x: 0.5, y: 0.5 },
        coordinateSpace: "normalized",
        screenshotId: fresh.screenshotId,
      },
    });
    expect(result.ok).toBe(true);
    expect(h.guest.inputCalls.at(-1)?.action).toMatchObject({ point: { x: 800, y: 450 } });
  });

  it("records a multimodal human-verification request and resumes through the queue", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    const record = await h.cua.requestHumanVerification(h.token, {
      reason: "屏幕显示登录二维码，需要用户用手机微信扫码",
      screenshotId: observation.screenshotId,
    });
    expect(record).toMatchObject({
      taskId: h.taskId,
      screenshotId: observation.screenshotId,
      status: "pending",
    });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "waiting_human",
      errorCode: "human_verification_required",
    });
    expect((await h.cua.execution(h.taskId))?.outcome).toBe("waiting_human");
    const trace = await h.cua.trace(h.taskId);
    expect(trace.humanVerifications[0]).toMatchObject({
      id: record.id,
      reason: "屏幕显示登录二维码，需要用户用手机微信扫码",
      status: "pending",
    });
    const events = (await h.tasks.detail(h.taskId)).events.map((event) => event.type);
    expect(events).toEqual(expect.arrayContaining(["task.human_verification_requested"]));
    // The Worker turn must stop before resume: the runtime releases its lease.
    await expect(h.cua.observe(h.token)).rejects.toMatchObject({ code: "conflict" });
    await expect(h.tasks.resumeHumanVerification(record.id)).rejects.toMatchObject({
      code: "conflict",
    });
    const lease = await h.leases.getActive(h.ctx.vmId);
    expect(await h.leases.release(h.ctx.vmId, lease!.id)).toBe(true);

    const resumed = await h.tasks.resumeHumanVerification(
      record.id,
      "local-user",
      "已扫码并确认登录",
    );
    expect(resumed.task.status).toBe("queued");
    expect(resumed.verification).toMatchObject({
      id: record.id,
      status: "completed",
      resolvedBy: "local-user",
    });
    const after = (await h.tasks.detail(h.taskId)).events.map((event) => event.type);
    expect(after).toEqual(expect.arrayContaining(["task.human_verification_resolved"]));
  });

  it("rejects a stale screenshot or an active human console lease on verification", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    const acted = await h.cua.act(h.token, {
      action: { type: "click", point: { x: 10, y: 10 }, screenshotId: observation.screenshotId },
    });
    await expect(
      h.cua.requestHumanVerification(h.token, {
        reason: "旧截图",
        screenshotId: observation.screenshotId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const fresh = await h.cua.observe(h.token);
    const record = await h.cua.requestHumanVerification(h.token, {
      reason: "需要人工输入短信验证码",
      screenshotId: fresh.screenshotId,
    });
    await h.leases.acquire({ vmId: h.ctx.vmId, owner: "human", taskId: null });
    await expect(h.tasks.resumeHumanVerification(record.id)).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await h.tasks.get(h.taskId))?.status).toBe("waiting_human");
    expect(acted.screenshotId).toMatch(/^after-/);
  });

  it("waits for approval and executes the stored sensitive action only after approval", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { approvalActionTypes: ["type_text"] });
    const observation = await h.cua.observe(h.token);
    const pending = h.cua.act(h.token, {
      action: { type: "type_text", text: "你好，世界", screenshotId: observation.screenshotId },
    });
    let approvalId = "";
    for (let index = 0; index < 40 && !approvalId; index += 1) {
      const rows = await h.approvals.list({ taskId: h.taskId, status: "pending" });
      approvalId = rows[0]?.id ?? "";
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(approvalId).not.toBe("");
    expect((await h.tasks.get(h.taskId))?.status).toBe("waiting_approval");
    expect(h.guest.inputCalls).toHaveLength(0);
    await h.approvals.resolve(approvalId, "approved", "local-user", "允许输入");
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(h.guest.inputCalls).toHaveLength(1);
    expect(h.guest.inputCalls[0]?.action).toMatchObject({ type: "type_text", text: "你好，世界" });
    const trace = await h.cua.trace(h.taskId);
    expect(trace.approvals[0]).toMatchObject({ status: "approved", resolvedBy: "local-user" });
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");
  });

  it("rejects a denied sensitive action without executing it and records the tool result", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { approvalActionTypes: ["keypress"] });
    const observation = await h.cua.observe(h.token);
    const pending = h.cua.act(h.token, {
      action: { type: "keypress", keys: ["ctrl", "s"], screenshotId: observation.screenshotId },
    });
    let approvalId = "";
    for (let index = 0; index < 40 && !approvalId; index += 1) {
      approvalId = (await h.approvals.list({ taskId: h.taskId, status: "pending" }))[0]?.id ?? "";
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await h.approvals.resolve(approvalId, "rejected", "local-user", "不要保存");
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect(h.guest.inputCalls).toHaveLength(0);
    const trace = await h.cua.trace(h.taskId);
    expect(trace.approvals[0]?.status).toBe("rejected");
    const events = (await h.tasks.detail(h.taskId)).events.map((event) => event.type);
    expect(events).toEqual(
      expect.arrayContaining(["task.approval_requested", "task.approval_resolved"]),
    );
  });

  it("rejects an approved action if the resolution changed while waiting", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { approvalActionTypes: ["type_text"] });
    const observation = await h.cua.observe(h.token);
    const pending = h.cua.act(h.token, {
      action: { type: "type_text", text: "stale", screenshotId: observation.screenshotId },
    });
    let approvalId = "";
    for (let index = 0; index < 40 && !approvalId; index += 1) {
      approvalId = (await h.approvals.list({ taskId: h.taskId, status: "pending" }))[0]?.id ?? "";
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    h.guest.display = { ...h.guest.display, width: 1600, height: 900 };
    await h.approvals.resolve(approvalId, "approved");
    await expect(pending).rejects.toMatchObject({ code: "conflict" });
    expect(h.guest.inputCalls).toHaveLength(0);
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");
    expect((await h.cua.execution(h.taskId))?.requiresObservation).toBe(true);
  });

  it("does not block the worker heartbeat check behind a pending approval", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, {
      approvalActionTypes: ["type_text"],
      approvalTimeoutMs: 5_000,
    });
    const observation = await h.cua.observe(h.token);
    const pending = h.cua.act(h.token, {
      action: { type: "type_text", text: "pending", screenshotId: observation.screenshotId },
    });
    let approvalId = "";
    for (let index = 0; index < 40 && !approvalId; index += 1) {
      approvalId = (await h.approvals.list({ taskId: h.taskId, status: "pending" }))[0]?.id ?? "";
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const started = Date.now();
    expect(await h.cua.expireIfNeeded(h.taskId)).toBe(false);
    expect(Date.now() - started).toBeLessThan(250);
    await h.approvals.resolve(approvalId, "approved");
    await pending;
  });

  it("times out a pending approval and returns the task to running", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, {
      approvalActionTypes: ["type_text"],
      approvalTimeoutMs: 1_000,
    });
    const observation = await h.cua.observe(h.token);
    const started = Date.now();
    await expect(
      h.cua.act(h.token, {
        action: { type: "type_text", text: "late", screenshotId: observation.screenshotId },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    const approvals = await h.approvals.list({ taskId: h.taskId });
    expect(approvals[0]?.status).toBe("timed_out");
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");
    expect(h.guest.inputCalls).toHaveLength(0);
  });

  it("cancels a pending approval when the task is cancelled", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { approvalActionTypes: ["type_text"] });
    const observation = await h.cua.observe(h.token);
    const pending = h.cua.act(h.token, {
      action: { type: "type_text", text: "cancelled", screenshotId: observation.screenshotId },
    });
    let approvalId = "";
    for (let index = 0; index < 40 && !approvalId; index += 1) {
      approvalId = (await h.approvals.list({ taskId: h.taskId, status: "pending" }))[0]?.id ?? "";
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await h.tasks.cancel(h.taskId, "user cancel");
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect((await h.approvals.get(approvalId)).status).toBe("cancelled");
    expect(h.guest.inputCalls).toHaveLength(0);
  });

  it("stops a task at the configured step limit instead of clicking forever", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { maxSteps: 2, approvalActionTypes: [] });
    const observation = await h.cua.observe(h.token);
    const first = await h.cua.act(h.token, {
      action: { type: "click", point: { x: 5, y: 5 }, screenshotId: observation.screenshotId },
    });
    await expect(
      h.cua.act(h.token, {
        action: { type: "click", point: { x: 6, y: 6 }, screenshotId: first.screenshotId },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "cua_step_limit",
    });
    expect((await h.cua.execution(h.taskId))?.outcome).toBe("blocked");
  });

  it("detects repeated actions with no screen change and blocks the task", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, {
      duplicateActionLimit: 2,
      noProgressLimit: 50,
      approvalActionTypes: [],
    });
    h.guest.screen = Buffer.from("same-frame");
    h.guest.advanceScreen = false;
    const observation = await h.cua.observe(h.token);
    let screenshotId = observation.screenshotId;
    let actionError: unknown = null;
    for (let index = 0; index < 3; index += 1) {
      try {
        const result = await h.cua.act(h.token, {
          action: { type: "click", point: { x: 10, y: 10 }, screenshotId },
        });
        screenshotId = result.screenshotId;
      } catch (error) {
        actionError = error;
        break;
      }
    }
    expect(actionError).toMatchObject({ code: "conflict" });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "cua_duplicate_action",
    });
  });

  it("does not treat a screenshot alone as proof of task completion", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    await expect(
      h.cua.complete(h.token, {
        summary: "仅提供当前屏幕",
        evidence: [{ type: "screenshot", screenshotId: observation.screenshotId }],
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(h.guest.verifyCalls).toHaveLength(0);
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");
  });

  it("verifies file evidence on the guest before completing a task", async () => {
    const h = harness!;
    await h.cua.observe(h.token);
    const completed = await h.cua.complete(h.token, {
      summary: "报告已保存",
      evidence: [
        {
          type: "file",
          path: "/home/worker/workspace/report.txt",
          sha256: "a".repeat(64),
          sizeBytes: 12,
        },
      ],
    });
    expect(completed).toMatchObject({
      completed: false,
      awaitingAcceptance: true,
      taskStatus: "awaiting_acceptance",
    });
    expect(h.guest.verifyCalls).toHaveLength(1);
    expect((await h.tasks.get(h.taskId))?.status).toBe("awaiting_acceptance");
    expect((await h.cua.execution(h.taskId))?.outcome).toBe("completed");
    const events = (await h.tasks.detail(h.taskId)).events.map((event) => event.type);
    expect(events).toEqual(expect.arrayContaining(["worker.completion_verified"]));

    // Acceptance still required: only acceptTask completes and settles the task.
    const accepted = await h.tasks.acceptTask(h.taskId);
    expect(accepted.status).toBe("completed");
  });

  it("stores an optional handoff attached to vm_task_complete completion", async () => {
    const h = harness!;
    const handoffs = new HandoffService(h.ctx.app.db, new TaskHandoffRepository(h.ctx.app.db));
    const completed = await h.cua.complete(h.token, {
      summary: "报告已保存",
      evidence: [
        {
          type: "file",
          path: "/home/worker/workspace/report.txt",
          sha256: "a".repeat(64),
          sizeBytes: 12,
        },
      ],
      handoff: {
        done: "保存了报告",
        left: "还未上传",
        where: "/home/worker/workspace/report.txt",
        gotchas: "路径大小写敏感",
        next: "回传文件",
      },
    } as CuaCompleteRequest & { handoff: unknown });
    expect(completed).toMatchObject({
      completed: false,
      awaitingAcceptance: true,
      taskStatus: "awaiting_acceptance",
    });
    expect((await h.tasks.get(h.taskId))?.status).toBe("awaiting_acceptance");
    const saved = await handoffs.latest(h.taskId);
    expect(saved?.workerId).toBe(h.workerId);
    expect(saved?.content).toEqual({
      done: "保存了报告",
      left: "还未上传",
      where: "/home/worker/workspace/report.txt",
      gotchas: "路径大小写敏感",
      next: "回传文件",
    });
  });

  it("rejects an invalid vm_task_complete handoff without verifying or completing", async () => {
    const h = harness!;
    const handoffs = new HandoffService(h.ctx.app.db, new TaskHandoffRepository(h.ctx.app.db));
    const base = {
      summary: "报告已保存",
      evidence: [
        {
          type: "file" as const,
          path: "/home/worker/workspace/report.txt",
          sha256: "a".repeat(64),
          sizeBytes: 12,
        },
      ],
    };
    for (const handoff of [
      { left: "缺少 done" },
      { done: "x", left: 5 },
      { done: "x".repeat(4001) },
      { done: "x", extra: "y" },
      "not-an-object",
    ]) {
      await expect(
        h.cua.complete(h.token, { ...base, handoff } as CuaCompleteRequest & { handoff: unknown }),
      ).rejects.toMatchObject({ code: "validation_failed" });
      expect((await h.tasks.get(h.taskId))?.status).toBe("running");
    }
    expect(h.guest.verifyCalls).toHaveLength(0);
    expect(await handoffs.latest(h.taskId)).toBeNull();
  });

  it("rejects a vm_task_complete handoff containing credentials without completing", async () => {
    const h = harness!;
    const handoffs = new HandoffService(h.ctx.app.db, new TaskHandoffRepository(h.ctx.app.db));
    for (const handoff of [
      { done: "password=hunter2" },
      { done: "已完成", gotchas: "secret=hunter2" },
    ]) {
      await expect(
        h.cua.complete(h.token, {
          summary: "报告已保存",
          evidence: [
            {
              type: "file",
              path: "/home/worker/workspace/report.txt",
              sha256: "a".repeat(64),
              sizeBytes: 12,
            },
          ],
          handoff,
        } as CuaCompleteRequest & { handoff: unknown }),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: "交接内容不得包含凭据信息",
      });
      expect((await h.tasks.get(h.taskId))?.status).toBe("running");
    }
    expect(h.guest.verifyCalls).toHaveLength(0);
    expect(await handoffs.latest(h.taskId)).toBeNull();
  });

  it("completes the task even when handoff storage fails", async () => {
    const h = harness!;
    bindCompletionHandoffs(h.cua.executionDeps(), {
      upsert: async () => {
        throw new Error("handoff storage unavailable");
      },
    } as unknown as HandoffService);
    const completed = await h.cua.complete(h.token, {
      summary: "报告已保存",
      evidence: [{ type: "process", name: "worker" }],
      handoff: { done: "完成了" },
    } as CuaCompleteRequest & { handoff: unknown });
    expect(completed).toMatchObject({
      completed: false,
      awaitingAcceptance: true,
      taskStatus: "awaiting_acceptance",
    });
    expect((await h.tasks.get(h.taskId))?.status).toBe("awaiting_acceptance");
  });

  it("stages declared artifacts and places them atomically before completing", async () => {
    const content = Buffer.from("host artifact");
    const sha256 = createHash("sha256").update(content).digest("hex");
    let root = "";
    const discard = vi.fn(async () => undefined);
    const descriptor = {
      relativePath: `tasks/test/${sha256}/report.txt`,
      sha256,
      sizeBytes: content.byteLength,
      name: "report.txt",
      mediaType: "text/plain",
    };
    const stageArtifact = vi.fn(async () => ({
      descriptor,
      finalize: async () => {
        const destination = path.join(root, "artifacts", ...descriptor.relativePath.split("/"));
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, content);
        return descriptor;
      },
      discard,
    }));
    const h = await createHarness({
      taskFiles: { stageArtifact } as unknown as TaskFileService,
    });
    root = h.ctx.dir;
    try {
      await h.cua.complete(h.token, {
        summary: "报告已回传",
        evidence: [{ type: "process", name: "worker" }],
        artifacts: [
          {
            path: "/home/worker/workspace/report.txt",
            sha256,
            sizeBytes: content.byteLength,
            name: "report.txt",
          },
        ],
      });
      expect(stageArtifact).toHaveBeenCalledWith(
        h.taskId,
        expect.objectContaining({ path: "/home/worker/workspace/report.txt" }),
        expect.any(Number),
      );
      expect(discard).not.toHaveBeenCalled();
      const detail = await h.tasks.detail(h.taskId);
      expect(detail.task.status).toBe("awaiting_acceptance");
      expect(detail.artifacts).toHaveLength(1);
      expect(detail.artifacts[0]).toMatchObject({
        name: "report.txt",
        sha256,
        sizeBytes: content.byteLength,
      });
    } finally {
      await h.ctx.close();
    }
  });

  it("discards staged artifacts when completion fails after download", async () => {
    const content = Buffer.from("rejected artifact");
    const sha256 = createHash("sha256").update(content).digest("hex");
    const discard = vi.fn(async () => undefined);
    const descriptor = {
      relativePath: `tasks/test/${sha256}/report.txt`,
      sha256,
      sizeBytes: content.byteLength,
      name: "report.txt",
      mediaType: "text/plain",
    };
    const stageArtifact = vi.fn(async () => ({
      descriptor,
      finalize: async () => descriptor,
      discard,
    }));
    const h = await createHarness({
      taskFiles: { stageArtifact } as unknown as TaskFileService,
    });
    try {
      const commit = vi
        .spyOn(h.tasks, "submitForAcceptance")
        .mockRejectedValueOnce(new PersistenceError("conflict", "任务已取消"));
      await expect(
        h.cua.complete(h.token, {
          summary: "报告已回传",
          evidence: [{ type: "process", name: "worker" }],
          artifacts: [
            {
              path: "/home/worker/workspace/report.txt",
              sha256,
              sizeBytes: content.byteLength,
              name: "report.txt",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(commit).toHaveBeenCalledTimes(1);
      expect(discard).toHaveBeenCalledTimes(1);
      expect((await h.tasks.get(h.taskId))?.status).toBe("running");
    } finally {
      await h.ctx.close();
    }
  });

  it("replays a verified completion request without new evidence checks", async () => {
    const h = harness!;
    const input = {
      requestId: "tool-completion-1",
      summary: "报告已保存",
      evidence: [
        {
          type: "file" as const,
          path: "/home/worker/workspace/report.txt",
          sha256: "a".repeat(64),
          sizeBytes: 12,
        },
      ],
    };
    const first = await h.cua.complete(h.token, input);
    const replayed = await h.cua.complete(h.token, input);
    expect(replayed).toEqual(first);
    expect(h.guest.verifyCalls).toHaveLength(1);
  });

  it("accepts Windows drive-absolute file evidence", async () => {
    const h = harness!;
    const completed = await h.cua.complete(h.token, {
      summary: "Windows 报告已保存",
      evidence: [
        {
          type: "file",
          path: "C:\\Users\\aib\\AgentInBox\\workspace\\report.txt",
          sha256: "a".repeat(64),
          sizeBytes: 12,
        },
      ],
    });
    expect(completed).toMatchObject({
      completed: false,
      awaitingAcceptance: true,
      taskStatus: "awaiting_acceptance",
    });
    expect(h.guest.verifyCalls[0]?.checks[0]).toMatchObject({
      type: "file",
      path: "C:\\Users\\aib\\AgentInBox\\workspace\\report.txt",
    });
  });

  it("blocks the task after three failed completion evidence attempts", async () => {
    const h = harness!;
    h.guest.verifyOk = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        h.cua.complete(h.token, {
          summary: "尝试完成",
          evidence: [{ type: "file", path: "/home/worker/workspace/missing.txt" }],
        }),
      ).rejects.toMatchObject({ code: "validation_failed" });
    }
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "cua_completion_unverified",
    });
  });

  it("expires a task that exceeds its execution deadline", async () => {
    const h = harness!;
    await h.policies.update(h.ctx.projectId, { maxDurationMs: 1_000 });
    await h.ctx.app.db
      .updateTable("task_execution_state")
      .set({ deadline_at: new Date(Date.now() - 1_000).toISOString() })
      .where("task_id", "=", h.taskId)
      .execute();
    expect(await h.cua.expireIfNeeded(h.taskId)).toBe(true);
    expect((await h.tasks.get(h.taskId))?.errorCode).toBe("cua_execution_timeout");
  });

  it("extends the execution deadline from the later of the deadline and now", async () => {
    const h = harness!;
    const attempt = h.token.executionAttempt;
    if (attempt === null) throw new Error("missing execution attempt");
    const future = Date.now() + 100_000;
    await h.ctx.app.db
      .updateTable("task_execution_state")
      .set({ deadline_at: new Date(future).toISOString() })
      .where("task_id", "=", h.taskId)
      .execute();
    await h.cua.extendDeadline(h.taskId, attempt, 5_000);
    const extended = await h.ctx.app.db
      .selectFrom("task_execution_state")
      .select(["deadline_at"])
      .where("task_id", "=", h.taskId)
      .executeTakeFirst();
    expect(Date.parse(extended!.deadline_at)).toBe(future + 5_000);

    await h.ctx.app.db
      .updateTable("task_execution_state")
      .set({ deadline_at: new Date(Date.now() - 10_000).toISOString() })
      .where("task_id", "=", h.taskId)
      .execute();
    const before = Date.now();
    await h.cua.extendDeadline(h.taskId, attempt, 5_000);
    const after = Date.now();
    const renewed = await h.ctx.app.db
      .selectFrom("task_execution_state")
      .select(["deadline_at"])
      .where("task_id", "=", h.taskId)
      .executeTakeFirst();
    const renewedAt = Date.parse(renewed!.deadline_at);
    expect(renewedAt).toBeGreaterThanOrEqual(before + 5_000);
    expect(renewedAt).toBeLessThanOrEqual(after + 5_000);
  });

  it("ignores deadline extensions for stale generations, ended executions and missing tasks", async () => {
    const h = harness!;
    const attempt = h.token.executionAttempt;
    if (attempt === null) throw new Error("missing execution attempt");
    const original = new Date(Date.now() + 50_000).toISOString();
    await h.ctx.app.db
      .updateTable("task_execution_state")
      .set({ deadline_at: original })
      .where("task_id", "=", h.taskId)
      .execute();
    const readDeadline = async () =>
      (
        await h.ctx.app.db
          .selectFrom("task_execution_state")
          .select(["deadline_at"])
          .where("task_id", "=", h.taskId)
          .executeTakeFirst()
      )?.deadline_at;

    await h.cua.extendDeadline(h.taskId, attempt + 1, 5_000);
    expect(await readDeadline()).toBe(original);

    await h.cua.extendDeadline("missing-task", attempt, 5_000);

    await h.cua.extendDeadline(h.taskId, attempt, 0);
    await h.cua.extendDeadline(h.taskId, attempt, -1);
    expect(await readDeadline()).toBe(original);

    await h.cua.finishExecution(h.taskId, "completed");
    await h.cua.extendDeadline(h.taskId, attempt, 5_000);
    expect(await readDeadline()).toBe(original);
  });

  it("blocks Windows tasks when a lock screen or secure desktop appears", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    h.guest.inputError = new PersistenceError("conflict", "Windows secure desktop is active", {
      guestCode: "secure_desktop",
    });
    await expect(
      h.cua.act(h.token, {
        screenshotId: observation.screenshotId,
        action: { type: "click", point: { x: 20, y: 20 } },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "guest_session_locked",
    });
  });

  it("blocks the task when observation finds a locked session", async () => {
    const h = harness!;
    h.guest.observeError = new PersistenceError("conflict", "Windows session is locked", {
      guestCode: "session_locked",
    });
    await expect(h.cua.observe(h.token)).rejects.toMatchObject({ code: "conflict" });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "guest_session_locked",
    });
  });

  it("blocks the task when completion evidence observes a secure desktop", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    h.guest.observeError = new PersistenceError("conflict", "Windows secure desktop is active", {
      guestCode: "secure_desktop",
    });
    await expect(
      h.cua.complete(h.token, {
        summary: "尝试提交完成截图",
        evidence: [
          { type: "screenshot", screenshotId: observation.screenshotId },
          {
            type: "file",
            path: "/home/worker/workspace/report.txt",
            sha256: "a".repeat(64),
            sizeBytes: 12,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "guest_session_locked",
    });
  });

  it("blocks the task when the post-action screenshot finds a secure desktop", async () => {
    const h = harness!;
    const observation = await h.cua.observe(h.token);
    h.guest.observeError = new PersistenceError("conflict", "Windows secure desktop is active", {
      guestCode: "secure_desktop",
    });
    await expect(
      h.cua.act(h.token, {
        screenshotId: observation.screenshotId,
        action: { type: "click", point: { x: 20, y: 20 } },
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await h.tasks.get(h.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "guest_session_locked",
    });
  });
});

describe("CuaTokenService", () => {
  it("revokes old tokens and binds active tasks", async () => {
    const h = harness!;
    const issued = await h.ctx.app.db
      .selectFrom("cua_tokens")
      .selectAll()
      .where("worker_id", "=", h.workerId)
      .executeTakeFirst();
    expect(issued?.task_id).toBe(h.taskId);
    const service = new CuaTokenService(h.ctx.app.db, { ttlMs: 60_000 });
    await service.revokeAll("test_restart");
    const rows = await h.ctx.app.db
      .selectFrom("cua_tokens")
      .select(["revoked_at"])
      .where("worker_id", "=", h.workerId)
      .execute();
    expect(rows.every((row) => row.revoked_at !== null)).toBe(true);
  });
});
