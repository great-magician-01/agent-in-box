import { PassThrough, Writable } from "node:stream";
import type { Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  TaskArtifactRecord,
  TaskBoardSnapshot,
  TaskCreateResult,
  TaskRecord,
  WorkerRecord,
  WorkerView,
} from "@agent-in-box/protocol";
import { TaskService } from "../persistence/services/task-service";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import type { ResourceManagerService } from "../resources/resource-manager.service";
import type { SettingsService } from "../settings/settings.service";
import {
  WorkerTaskProvisioningService,
  type TaskWorkerProvisioning,
} from "../workers/worker-provisioning.service";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { TaskFileService } from "./task-file.service";
import { TaskController } from "./task.controller";

describe("TaskController artifact download", () => {
  it("destroys the artifact read stream when the client disconnects", async () => {
    const stream = new PassThrough();
    const record: TaskArtifactRecord = {
      id: "artifact-1",
      projectId: "project-1",
      taskId: "task-1",
      name: "report.txt",
      relativePath: "tasks/task-1/report.txt",
      mediaType: "text/plain",
      sizeBytes: 5,
      sha256: "a".repeat(64),
      createdAt: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    };
    const files = {
      streamArtifact: vi.fn(async () => ({ record, stream })),
    } as unknown as TaskFileService;
    const controller = new TaskController({} as TaskService, {} as ResourceManagerService, files);
    const headers = new Map<string, string>();
    const response = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }) as Writable & Response;
    response.setHeader = ((name: string, value: string) => {
      headers.set(name, value);
      return response;
    }) as Response["setHeader"];
    response.destroy = vi.fn(() => response) as Response["destroy"];

    await controller.downloadArtifact("task-1", "artifact-1", response);
    expect(headers.get("X-Agent-In-Box-Sha256")).toBe(record.sha256);
    expect(stream.destroyed).toBe(false);
    response.emit("close");
    expect(stream.destroyed).toBe(true);
  });
});

function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    projectId: "project-1",
    vmId: "vm-1",
    originConversationId: "conv-1",
    originTurnId: null,
    assignedWorkerId: null,
    targetWorkerId: null,
    parentTaskId: null,
    objective: "整理文件",
    status: "queued",
    priority: 0,
    attemptCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    latestSummary: null,
    result: null,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

describe("TaskController explicit user Worker preparation", () => {
  it("returns Worker preparation snapshot on create and kicks off non-blocking ensure", async () => {
    const task = taskRecord();
    const tasks = {
      create: vi.fn(async (): Promise<TaskCreateResult> => ({ task, created: true })),
      get: vi.fn(async () => task),
    } as unknown as TaskService;
    const provisioningSnapshot: TaskWorkerProvisioning = {
      taskId: task.id,
      state: "preparing",
      stage: "正在准备 Worker",
      message: "正在查找、恢复或创建合适的 Worker…",
      workerId: null,
      action: null,
      error: null,
      retryable: false,
      reason: null,
      updatedAt: new Date().toISOString(),
    };
    const provisioning = {
      startInBackground: vi.fn(() => provisioningSnapshot),
    } as unknown as WorkerTaskProvisioningService;
    const controller = new TaskController(
      tasks,
      {} as ResourceManagerService,
      {} as TaskFileService,
      provisioning,
    );

    const result = await controller.create(
      { projectId: "project-1", vmId: "vm-1", objective: "整理文件" },
      "idem-header-1",
    );
    expect(tasks.create).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "idem-header-1" }),
    );
    expect(result.created).toBe(true);
    expect(result.workerProvisioning?.state).toBe("preparing");
    expect(provisioning.startInBackground).toHaveBeenCalledWith(task.id, { status: "queued" });
  });

  it("keeps legacy three-argument construction working without provisioning", async () => {
    const task = taskRecord();
    const tasks = {
      create: vi.fn(async (): Promise<TaskCreateResult> => ({ task, created: true })),
      retry: vi.fn(async () => taskRecord({ status: "queued", attemptCount: 1 })),
    } as unknown as TaskService;
    const controller = new TaskController(
      tasks,
      {} as ResourceManagerService,
      {} as TaskFileService,
    );
    const created = await controller.create(
      { projectId: "project-1", vmId: "vm-1", objective: "整理文件" },
      "key",
    );
    expect(created.workerProvisioning).toBeUndefined();
    const retried = await controller.retry(task.id);
    expect(retried.id).toBe(task.id);
    expect(tasks.retry).toHaveBeenCalledWith(task.id);
  });

  it("retries failed tasks and also ensures a Worker, and retries unstarted queued tasks without tasks.retry", async () => {
    const failed = taskRecord({ id: "task-failed", status: "failed", errorMessage: "worker died" });
    const retriedFailed = taskRecord({ id: "task-failed", status: "queued" });
    const queued = taskRecord({
      id: "task-queued",
      status: "queued",
      latestSummary: "Worker 准备失败",
    });
    const tasks = {
      get: vi.fn(async (id: string) =>
        id === failed.id ? failed : id === queued.id ? queued : undefined,
      ),
      retry: vi.fn(async () => retriedFailed),
      requeue: vi.fn(async () => taskRecord({ id: "task-blocked", status: "queued" })),
    } as unknown as TaskService;
    const provisioning = {
      startInBackground: vi.fn((id: string) => ({
        taskId: id,
        state: "preparing",
      })),
    } as unknown as WorkerTaskProvisioningService;
    const controller = new TaskController(
      tasks,
      {} as ResourceManagerService,
      {} as TaskFileService,
      provisioning,
    );

    const afterFailedRetry = await controller.retry(failed.id);
    expect(afterFailedRetry.status).toBe("queued");
    expect(tasks.retry).toHaveBeenCalledTimes(1);
    expect(provisioning.startInBackground).toHaveBeenCalledWith(failed.id, { status: "queued" });

    const afterQueuedRetry = await controller.retry(queued.id);
    expect(afterQueuedRetry.id).toBe(queued.id);
    expect(tasks.retry).toHaveBeenCalledTimes(1);
    expect(provisioning.startInBackground).toHaveBeenCalledWith(queued.id, { status: "queued" });

    await controller.requeue("task-blocked");
    expect(tasks.requeue).toHaveBeenCalledWith("task-blocked");
    expect(provisioning.startInBackground).toHaveBeenCalledWith("task-blocked", {
      status: "queued",
    });
  });
});

describe("TaskController + WorkerTaskProvisioningService end-to-end (local SQLite, mocked guest)", () => {
  const contexts: TestContext[] = [];
  afterEach(async () => {
    while (contexts.length > 0) await contexts.pop()?.close();
  });

  it("first POST /tasks auto-creates exactly one Worker and idempotent retry never duplicates task or Worker", async () => {
    const ctx = await createTestContext();
    contexts.push(ctx);
    const db = ctx.app.db;
    await db
      .updateTable("vm_instances")
      .set({ power_state: "running" })
      .where("id", "=", ctx.vmId)
      .execute();
    const tasks = new TaskService(db, new TaskRepository(db), new OutboxRepository(db));
    const workerRepo = new WorkerRepository(db);
    const connected = new Set<string>();
    const toView = (worker: WorkerRecord): WorkerView => ({
      worker,
      runtime: {
        connected: connected.has(worker.id),
        protocolVersion: null,
        engineVersion: worker.engineVersion,
        sessionVersion: worker.sessionVersion,
        lastError: null,
        restoreMode: null,
        restoredAt: null,
      },
    });
    const workers = {
      list: vi.fn(async (projectId?: string) =>
        (await workerRepo.listByProject(projectId ?? "", 100)).map(toView),
      ),
      create: vi.fn(async (input: { projectId: string; vmId: string }) => {
        const created = await workerRepo.createWorker({
          projectId: input.projectId,
          vmId: input.vmId,
          conversationId: ctx.conversationId,
          engineType: "pi-rpc",
          engineVersion: "1.5.1",
          capabilitySet: [],
        });
        const updated = await workerRepo.updateRuntime(created.id, { status: "idle" });
        connected.add(created.id);
        return toView(updated ?? created);
      }),
      requestTick: vi.fn(),
    };
    const provisioning = new WorkerTaskProvisioningService(
      db,
      workers as unknown as WorkerRuntimeService,
      tasks,
      {
        resourcePolicy: async () => ({
          hostReserveBytes: 1,
          softMemoryBudgetBytes: 1,
          autoStartPolicy: "manual",
          idleSuspendEnabled: false,
          idleSuspendTimeoutMs: 60_000,
        }),
      } as unknown as SettingsService,
    );
    try {
      const controller = new TaskController(
        tasks,
        { report: async () => ({}) } as unknown as ResourceManagerService,
        {} as TaskFileService,
        provisioning,
      );
      const first = await controller.create(
        { projectId: ctx.projectId, vmId: ctx.vmId, objective: "首次创建任务自动配 Worker" },
        "same-idempotency-key",
      );
      expect(first.created).toBe(true);
      expect(first.workerProvisioning).toBeDefined();

      const second = await controller.create(
        { projectId: ctx.projectId, vmId: ctx.vmId, objective: "首次创建任务自动配 Worker" },
        "same-idempotency-key",
      );
      expect(second.created).toBe(false);
      expect(second.task.id).toBe(first.task.id);

      await vi.waitFor(() => expect(workers.create).toHaveBeenCalledTimes(1));
      await vi.waitFor(async () => {
        const detail = await tasks.detail(first.task.id);
        expect(detail.events.some((event) => event.type === "worker.provisioning_ready")).toBe(
          true,
        );
      });
      const taskCount = await db
        .selectFrom("tasks")
        .select((eb) => eb.fn.count<number>("id").as("count"))
        .where("project_id", "=", ctx.projectId)
        .executeTakeFirstOrThrow();
      const workerCount = await db
        .selectFrom("workers")
        .select((eb) => eb.fn.count<number>("id").as("count"))
        .where("project_id", "=", ctx.projectId)
        .executeTakeFirstOrThrow();
      expect(Number(taskCount.count)).toBe(1);
      expect(Number(workerCount.count)).toBe(1);
    } finally {
      provisioning.onModuleDestroy();
    }
  });
});

describe("TaskController board conversation titles", () => {
  it("fills trimmed conversation titles for snapshot workers and skips missing rows", async () => {
    const ctx = await createTestContext();
    try {
      await ctx.app.db
        .updateTable("conversations")
        .set({ title: "  整理报告  " })
        .where("id", "=", ctx.conversationId)
        .execute();
      const board: TaskBoardSnapshot = {
        tasks: [],
        projects: [],
        vms: [],
        workers: [
          { id: "worker-1", conversationId: ctx.conversationId } as unknown as WorkerRecord,
          { id: "worker-2", conversationId: "missing-conversation" } as unknown as WorkerRecord,
        ],
        snapshotAt: new Date().toISOString(),
        eventCursor: 0,
      };
      const tasks = { board: vi.fn(async () => board) } as unknown as TaskService;
      const resources = {
        report: async () => ({}),
      } as unknown as ResourceManagerService;
      const controller = new TaskController(
        tasks,
        resources,
        {} as TaskFileService,
        undefined,
        new ConversationRepository(ctx.app.db),
      );
      const snapshot = await controller.board();
      expect(snapshot.conversationTitles).toEqual({ [ctx.conversationId]: "整理报告" });
      expect(snapshot.resources).toEqual({});
    } finally {
      await ctx.close();
    }
  });
});
