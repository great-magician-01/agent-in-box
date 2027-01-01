import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { notificationForEvent } from "./notification-mapper";
import { NotificationsService } from "./notifications.service";

let ctx: TestContext;
let service: NotificationsService;
let tasks: TaskService;

beforeEach(async () => {
  ctx = await createTestContext();
  const outbox = new OutboxRepository(ctx.app.db);
  tasks = new TaskService(ctx.app.db, new TaskRepository(ctx.app.db), outbox);
  service = new NotificationsService(ctx.app.db, outbox, {
    pollIntervalMs: 60 * 60_000,
  });
  await service.onModuleInit();
});

afterEach(async () => {
  service.onModuleDestroy();
  await ctx.close();
});

async function createTask(key: string) {
  return tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective: `通知测试任务 ${key}`,
    idempotencyKey: key,
  });
}

describe("NotificationsService", () => {
  it("projects new durable events once and tracks read/dismiss state", async () => {
    await createTask("notification-task");
    expect(await service.reconcile()).toBe(1);
    expect(await service.reconcile()).toBe(0);

    const center = await service.center();
    expect(center.items).toHaveLength(1);
    expect(center.unreadCount).toBe(1);
    expect(center.items[0]?.kind).toBe("task");
    expect(center.items[0]?.title).toContain("新任务");

    const read = await service.markRead(center.items[0]!.id);
    expect(read.readAt).not.toBeNull();
    expect((await service.center()).unreadCount).toBe(0);

    await service.dismiss(center.items[0]!.id);
    expect((await service.center()).items).toHaveLength(0);
  });

  it("maps task cancellation to an actionable notification", async () => {
    const { task } = await createTask("cancel-notification");
    await service.reconcile();
    await tasks.cancel(task.id, "test cancellation");
    expect(await service.reconcile()).toBe(1);
    const center = await service.center();
    expect(center.items[0]?.title).toContain("取消");
    expect(center.items[0]?.severity).toBe("warning");
  });

  it("does not replay historical events when first started", async () => {
    const outbox = new OutboxRepository(ctx.app.db);
    await outbox.append("task.created", { task: { id: "legacy" } }, new Date().toISOString());
    const fresh = new NotificationsService(ctx.app.db, outbox, { pollIntervalMs: 60 * 60_000 });
    await fresh.onModuleInit();
    expect(await fresh.reconcile()).toBe(0);
    fresh.onModuleDestroy();
  });
});

describe("notificationForEvent", () => {
  it("requires action for approvals and reports resource pressure", () => {
    const approval = notificationForEvent(
      "task.approval_requested",
      {
        taskId: "task-1",
        actionType: "click",
        summary: "点击发送按钮",
      },
      {
        id: "task-1",
        projectId: "project-1",
        vmId: "vm-1",
        objective: "发送邮件",
        status: "waiting_approval",
        latestSummary: null,
        errorMessage: null,
      },
    );
    expect(approval?.kind).toBe("approval");
    expect(approval?.severity).toBe("warning");
    expect(approval?.projectId).toBe("project-1");

    const resource = notificationForEvent("resource.waiting_for_memory", {
      vmId: "vm-1",
      vmName: "工作 VM",
      taskIds: ["task-1", "task-2"],
      reason: "host reserve",
    });
    expect(resource?.kind).toBe("resource");
    expect(resource?.body).toContain("2 个任务");
  });

  it("maps human verification requests and resolutions", () => {
    const requested = notificationForEvent("task.human_verification_requested", {
      taskId: "task-1",
      verificationId: "verification-1",
      reason: "屏幕显示登录二维码，需要手机扫码",
    });
    expect(requested?.kind).toBe("task");
    expect(requested?.severity).toBe("warning");
    expect(requested?.title).toContain("人工处理");
    expect(requested?.body).toContain("二维码");

    const resolved = notificationForEvent("task.human_verification_resolved", {
      taskId: "task-1",
      verificationId: "verification-1",
      resolvedBy: "local-user",
      note: "已扫码",
    });
    expect(resolved?.title).toContain("人工处理已完成");
    expect(resolved?.body).toContain("已扫码");
  });

  it("maps the Router autonomy breaker trip to a warning router notification", () => {
    const notification = notificationForEvent("router.autonomy_tripped", {
      consecutiveNoOps: 2,
      maxConsecutiveNoOps: 2,
      trippedAt: "2026-01-01T00:00:00.000Z",
      resumeAt: "2026-01-01T00:30:00.000Z",
    });
    expect(notification?.kind).toBe("router");
    expect(notification?.severity).toBe("warning");
    expect(notification?.title).toContain("Router");
    expect(notification?.body).toContain("2");
    expect(notification?.body).toContain("30 分钟");
  });

  it("ignores noisy progress and unknown topics", () => {
    expect(
      notificationForEvent(
        "task.status_changed",
        { taskId: "task-1", from: "queued", to: "running" },
        {
          id: "task-1",
          projectId: "project-1",
          vmId: "vm-1",
          objective: "运行",
          status: "running",
          latestSummary: null,
          errorMessage: null,
        },
      ),
    ).toBeNull();
    expect(notificationForEvent("unknown.topic", {})).toBeNull();
  });

  it("notifies disconnected and awaiting_acceptance status changes", () => {
    const base = {
      id: "task-1",
      projectId: "project-1",
      vmId: "vm-1",
      objective: "同步云端结果",
      latestSummary: null as string | null,
      errorMessage: null as string | null,
    };
    const disconnected = notificationForEvent(
      "task.status_changed",
      { taskId: "task-1", from: "running", to: "disconnected" },
      { ...base, status: "disconnected", latestSummary: "tunnel lost" },
    );
    expect(disconnected?.kind).toBe("task");
    expect(disconnected?.severity).toBe("warning");
    expect(disconnected?.title).toContain("失联");
    expect(disconnected?.body).toContain("tunnel lost");

    const awaiting = notificationForEvent(
      "task.status_changed",
      { taskId: "task-1", from: "running", to: "awaiting_acceptance" },
      { ...base, status: "awaiting_acceptance", latestSummary: "证据已校验" },
    );
    expect(awaiting?.kind).toBe("task");
    expect(awaiting?.severity).toBe("info");
    expect(awaiting?.title).toContain("待验收");
    expect(awaiting?.body).toContain("证据已校验");
  });

  it("maps review rework/needs_human and stalled startup acceptance notifications without duplicates", () => {
    const task = {
      id: "task-1",
      projectId: "project-1",
      vmId: "vm-1",
      objective: "离线部署服务",
      status: "awaiting_acceptance" as const,
      latestSummary: null,
      errorMessage: null,
    };
    // Plain accepted/rejected status transitions already notify via task.status_changed.
    expect(
      notificationForEvent(
        "task.review_completed",
        { taskId: "task-1", verdict: "accepted" },
        task,
      ),
    ).toBeNull();

    const needsHuman = notificationForEvent(
      "task.review_completed",
      { taskId: "task-1", verdict: "needs_human", notes: "", gaps: ["缺少生产授权"] },
      task,
    );
    expect(needsHuman).toMatchObject({ kind: "task", severity: "warning", taskId: "task-1" });
    expect(needsHuman?.body).toContain("缺少生产授权");

    const requeued = notificationForEvent(
      "task.review_completed",
      {
        taskId: "task-1",
        verdict: "rejected",
        outcome: "requeued",
        reworkInstruction: "补齐远端 sha256",
      },
      task,
    );
    expect(requeued?.title).toContain("返工");
    expect(requeued?.body).toContain("补齐远端 sha256");

    const stalled = notificationForEvent(
      "router.acceptance_stalled",
      { eventId: "ev-1", taskId: "task-1", attempts: 3, error: "模型超时" },
      task,
    );
    expect(stalled).toMatchObject({ kind: "router", severity: "warning", taskId: "task-1" });
    expect(stalled?.body).toContain("3");
    expect(stalled?.body).toContain("模型超时");
  });
});
