import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerRecord, WorkerView } from "@agent-in-box/protocol";
import { AgentProfileService } from "../agents/agent-profile.service";
import { ModelProviderService } from "../models/model-provider.service";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { WorkerRegistryService } from "../workers/worker-registry.service";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";
import { RouterToolService } from "./router-tool.service";
import { workerToolSpecs } from "./router-worker-tools";

const contexts: TestContext[] = [];

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.close();
});

function makeWorkerView(overrides: Partial<WorkerRecord> = {}): WorkerView {
  const now = new Date().toISOString();
  return {
    worker: {
      id: "worker-new",
      projectId: "project-1",
      vmId: "vm-1",
      conversationId: "conv-1",
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      status: "idle",
      currentTaskId: null,
      currentExecutionAttempt: null,
      capabilitySet: ["computer_use"],
      createdAt: now,
      lastActiveAt: now,
      archivedAt: null,
      agentSessionRef: null,
      sessionVersion: "1",
      lastHeartbeatAt: null,
      archiveSummary: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      providerId: null,
      modelId: null,
      agentProfileId: null,
      ...overrides,
    },
    runtime: {
      connected: true,
      protocolVersion: "0.1.0",
      engineVersion: "1.5.1",
      sessionVersion: "1",
      lastError: null,
      restoreMode: null,
      restoredAt: null,
    },
  } as WorkerView;
}

describe("create_worker forceNew schema and pass-through", () => {
  it("declares forceNew boolean under additionalProperties: false and forwards it", async () => {
    const create = vi.fn().mockResolvedValue(makeWorkerView({ id: "w-force" }));
    const profiles = {} as AgentProfileService;
    const specs = workerToolSpecs({
      profiles,
      workers: { create } as unknown as WorkerRuntimeService,
    });
    const spec = specs.find((candidate) => candidate.definition.name === "create_worker")!;
    expect(spec.definition.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["projectId", "vmId"],
      properties: { forceNew: { type: "boolean" } },
    });
    expect(spec.definition.description).toContain("forceNew");

    const context = { conversationId: "router-conv" };
    const result = (await spec.handler(
      { projectId: "p1", vmId: "vm-1", forceNew: true },
      context,
    )) as { id: string };
    expect(result.id).toBe("w-force");
    expect(create).toHaveBeenCalledWith({ projectId: "p1", vmId: "vm-1", forceNew: true });

    create.mockClear();
    await spec.handler({ projectId: "p1", vmId: "vm-1" }, context);
    expect(create).toHaveBeenCalledWith({ projectId: "p1", vmId: "vm-1" });
  });

  it.each(["true", 1, 0, {}])("rejects non-boolean forceNew value %j", async (badValue) => {
    const create = vi.fn().mockResolvedValue(makeWorkerView());
    const specs = workerToolSpecs({
      profiles: {} as AgentProfileService,
      workers: { create } as unknown as WorkerRuntimeService,
    });
    const spec = specs.find((candidate) => candidate.definition.name === "create_worker")!;
    await expect(
      spec.handler(
        { projectId: "p1", vmId: "vm-1", forceNew: badValue },
        { conversationId: "router-conv" },
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(create).not.toHaveBeenCalled();
  });
});

interface RouterHarness {
  ctx: TestContext;
  tools: RouterToolService;
  tasks: TaskService;
  workers: WorkerRepository;
  projectId: string;
  vmId: string;
  context: { conversationId: string; toolCallId: string };
  requestTick: ReturnType<typeof vi.fn>;
  createWorker: ReturnType<typeof vi.fn>;
  secondVmId: string;
}

async function createRouterHarness(): Promise<RouterHarness> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();

  // Second VM bound to the same project (non-primary) to verify vmId derivation
  // from targetWorkerId instead of the project's primary VM.
  const catalog = new CatalogRepository(ctx.app.db);
  const image = await ctx.app.db.selectFrom("images").select("id").executeTakeFirstOrThrow();
  const vm2 = await catalog.createVm({
    name: "Secondary VM",
    imageId: image.id,
    osFamily: "linux",
    cpuCount: 2,
    memoryBytes: 2 * 1024 ** 3,
    diskBytes: 10 * 1024 ** 3,
    storageRoot: path.join(ctx.dir, "vm2"),
  });
  await catalog.bindVm({
    projectId: ctx.projectId,
    vmId: vm2.id,
    guestWorkspacePath: "/home/worker/vm2",
    isPrimary: false,
  });
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", vm2.id)
    .execute();

  const outbox = new OutboxRepository(ctx.app.db);
  const tasks = new TaskService(ctx.app.db, new TaskRepository(ctx.app.db), outbox);
  const workers = new WorkerRepository(ctx.app.db);
  const archives = new WorkerArchiveRepository(ctx.app.db);
  const registry = new WorkerRegistryService(ctx.app.db, workers, archives, tasks, outbox);
  const requestTick = vi.fn();
  const createWorker = vi.fn(async (input: { projectId: string; vmId: string }) =>
    makeWorkerView({ projectId: input.projectId, vmId: input.vmId }),
  );
  const workerRuntime = {
    requestTick,
    create: createWorker,
    steer: vi.fn(),
    followUp: vi.fn(),
  } as unknown as WorkerRuntimeService;
  const profiles = new AgentProfileService(
    new AgentProfileRepository(ctx.app.db),
    new ModelProviderService(ctx.app.db),
  );
  const tools = new RouterToolService(
    ctx.app.db,
    tasks,
    registry,
    workerRuntime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    profiles,
  );

  return {
    ctx,
    tools,
    tasks,
    workers,
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    secondVmId: vm2.id,
    context: { conversationId: ctx.conversationId, toolCallId: `call-${randomUUID()}` },
    requestTick,
    createWorker,
  };
}

async function insertWorker(
  harness: RouterHarness,
  options: { projectId?: string; vmId?: string; status?: string; archived?: boolean } = {},
): Promise<WorkerRecord> {
  const worker = await harness.workers.createWorker({
    projectId: options.projectId ?? harness.projectId,
    vmId: options.vmId ?? harness.vmId,
    conversationId: harness.ctx.conversationId,
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    capabilitySet: ["computer_use"],
  });
  if (options.status || options.archived) {
    await harness.ctx.app.db
      .updateTable("workers")
      .set({
        ...(options.status ? { status: options.status } : {}),
        ...(options.archived ? { archived_at: new Date().toISOString() } : {}),
      })
      .where("id", "=", worker.id)
      .execute();
  }
  return (await harness.workers.getWorker(worker.id))!;
}

async function taskCount(harness: RouterHarness): Promise<number> {
  const rows = await harness.ctx.app.db.selectFrom("tasks").select("id").execute();
  return rows.length;
}

describe("Router create_task with targetWorkerId and assign_task wake-up", () => {
  it("declares targetWorkerId in create_task schema while keeping additionalProperties: false", async () => {
    const h = await createRouterHarness();
    const def = h.tools.definitions().find((item) => item.name === "create_task")!;
    expect(def.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["projectId", "objective"],
      properties: { targetWorkerId: { type: "string" } },
    });
    expect(def.description).toContain("targetWorkerId");
  });

  it("targets only the specified Worker, derives vmId from the Worker and triggers requestTick", async () => {
    const h = await createRouterHarness();
    const target = await insertWorker(h, { vmId: h.secondVmId });
    const other = await insertWorker(h, { vmId: h.secondVmId });

    const result = (await h.tools.execute(
      "create_task",
      {
        projectId: h.projectId,
        objective: "只在目标 Worker 上执行的任务",
        targetWorkerId: target.id,
      },
      h.context,
    )) as {
      created: boolean;
      task: { id: string; vmId: string; status: string; targetWorkerId: string | null };
      availableWorkers: unknown[];
    };

    expect(result.created).toBe(true);
    expect(result.task.vmId).toBe(h.secondVmId);
    expect(result.task.targetWorkerId).toBe(target.id);
    expect(result.task.status).toBe("queued");
    expect(Array.isArray(result.availableWorkers)).toBe(true);

    const stored = await h.tasks.get(result.task.id);
    expect(stored?.targetWorkerId).toBe(target.id);
    expect(stored?.vmId).toBe(h.secondVmId);
    expect(stored?.status).toBe("queued");

    expect(h.requestTick).toHaveBeenCalledTimes(1);

    // Same VM queue cannot be stolen by another Worker on that VM.
    expect(await h.tasks.claimNext(h.secondVmId, other.id)).toBeNull();
  });

  it("falls back to primary VM for create_task without targetWorkerId and does not require requestTick", async () => {
    const h = await createRouterHarness();
    const result = (await h.tools.execute(
      "create_task",
      { projectId: h.projectId, objective: "普通任务" },
      h.context,
    )) as { task: { vmId: string; targetWorkerId: string | null } };
    expect(result.task.vmId).toBe(h.vmId);
    expect(result.task.targetWorkerId).toBeNull();
    expect(h.requestTick).not.toHaveBeenCalled();
  });

  it("rejects mismatched project, mismatched vmId, archived or missing target Worker without creating tasks", async () => {
    const h = await createRouterHarness();
    const catalog = new CatalogRepository(h.ctx.app.db);
    const otherProject = await catalog.createProject({
      name: "Other project for targeting",
      description: "Second project",
    });
    const workerOnSecondVm = await insertWorker(h, { vmId: h.secondVmId });
    const foreignWorker = await insertWorker(h, { projectId: otherProject.id });
    const archivedWorker = await insertWorker(h, {
      status: "archived",
      archived: true,
    });

    const before = await taskCount(h);
    await expect(
      h.tools.execute(
        "create_task",
        {
          projectId: h.projectId,
          objective: "跨项目目标 Worker 应拒绝",
          targetWorkerId: foreignWorker.id,
        },
        h.context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });

    await expect(
      h.tools.execute(
        "create_task",
        {
          projectId: h.projectId,
          vmId: h.vmId,
          objective: "显式 vmId 与目标 Worker 不一致",
          targetWorkerId: workerOnSecondVm.id,
        },
        h.context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });

    await expect(
      h.tools.execute(
        "create_task",
        {
          projectId: h.projectId,
          objective: "已归档 Worker 应拒绝",
          targetWorkerId: archivedWorker.id,
        },
        h.context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    const archivedAtOnlyWorker = await insertWorker(h, { archived: true });
    await expect(
      h.tools.execute(
        "create_task",
        {
          projectId: h.projectId,
          objective: "archived_at 非空 Worker 应拒绝",
          targetWorkerId: archivedAtOnlyWorker.id,
        },
        h.context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      h.tools.execute(
        "create_task",
        {
          projectId: h.projectId,
          objective: "不存在的 Worker 应拒绝",
          targetWorkerId: `missing-${randomUUID()}`,
        },
        h.context,
      ),
    ).rejects.toMatchObject({ code: "not_found" });

    await expect(
      h.tools.execute(
        "create_task",
        { projectId: h.projectId, objective: "非法 targetWorkerId", targetWorkerId: 123 },
        h.context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });

    expect(await taskCount(h)).toBe(before);
    expect(h.requestTick).not.toHaveBeenCalled();
  });

  it("default idempotency hash distinguishes targetWorkerId and wakes scheduler on queued idempotent hits", async () => {
    const h = await createRouterHarness();
    const workerB = await insertWorker(h);
    const workerC = await insertWorker(h);
    const fixedContext = {
      conversationId: h.ctx.conversationId,
      toolCallId: "fixed-tool-call-id",
    };
    const baseArgs = {
      projectId: h.projectId,
      objective: "相同目标文本",
    };

    const forB = (await h.tools.execute(
      "create_task",
      { ...baseArgs, targetWorkerId: workerB.id },
      fixedContext,
    )) as { created: boolean; task: { id: string; targetWorkerId: string } };
    const forC = (await h.tools.execute(
      "create_task",
      { ...baseArgs, targetWorkerId: workerC.id },
      fixedContext,
    )) as { created: boolean; task: { id: string; targetWorkerId: string } };
    const untargeted = (await h.tools.execute("create_task", { ...baseArgs }, fixedContext)) as {
      created: boolean;
      task: { id: string };
    };

    expect(forB.created).toBe(true);
    expect(forC.created).toBe(true);
    expect(untargeted.created).toBe(true);
    expect(new Set([forB.task.id, forC.task.id, untargeted.task.id]).size).toBe(3);

    // Exact repeat with same toolCallId hits idempotency, still queued -> requestTick again.
    h.requestTick.mockClear();
    const repeatB = (await h.tools.execute(
      "create_task",
      { ...baseArgs, targetWorkerId: workerB.id },
      fixedContext,
    )) as { created: boolean; task: { id: string } };
    expect(repeatB.created).toBe(false);
    expect(repeatB.task.id).toBe(forB.task.id);
    expect(h.requestTick).toHaveBeenCalledTimes(1);
  });

  it("assign_task triggers requestTick and pins targetWorkerId", async () => {
    const h = await createRouterHarness();
    const target = await insertWorker(h);
    const result = (await h.tools.execute(
      "assign_task",
      { workerId: target.id, objective: "分派给指定 Worker" },
      h.context,
    )) as { created: boolean; task: { id: string } };
    expect(result.created).toBe(true);
    expect(h.requestTick).toHaveBeenCalledTimes(1);
    const stored = await h.tasks.get(result.task.id);
    expect(stored?.targetWorkerId).toBe(target.id);
  });
});

describe("targetWorkerId claim guarantee with real TaskService (in-memory SQLite)", () => {
  it("prevents Worker A from stealing B's task, survives releaseClaim rollback, and keeps untargeted rollback behavior", async () => {
    const h = await createRouterHarness();
    const workerA = await insertWorker(h, { status: "idle" });
    const workerB = await insertWorker(h, { status: "idle" });

    // 1. Task targeted to B cannot be claimed by A, can be claimed by B.
    const targeted = await h.tasks.create({
      projectId: h.projectId,
      vmId: h.vmId,
      objective: "专属 B 的任务",
      targetWorkerId: workerB.id,
      idempotencyKey: randomUUID(),
    });
    expect(targeted.task.status).toBe("queued");
    expect(await h.tasks.claimNext(h.vmId, workerA.id)).toBeNull();

    const claimedByB = await h.tasks.claimNext(h.vmId, workerB.id);
    expect(claimedByB).not.toBeNull();
    expect(claimedByB!.id).toBe(targeted.task.id);
    expect(claimedByB!.assignedWorkerId).toBe(workerB.id);
    expect(claimedByB!.targetWorkerId).toBe(workerB.id);

    // 2. Roll back B's claim (lease_conflict path): targetWorkerId must survive.
    const released = await h.tasks.releaseClaim(claimedByB!.id, workerB.id);
    expect(released.status).toBe("queued");
    expect(released.assignedWorkerId).toBeNull();
    expect(released.targetWorkerId).toBe(workerB.id);

    const persisted = await h.tasks.get(targeted.task.id);
    expect(persisted?.status).toBe("queued");
    expect(persisted?.targetWorkerId).toBe(workerB.id);

    // A still cannot claim it after rollback; B can claim it again.
    expect(await h.tasks.claimNext(h.vmId, workerA.id)).toBeNull();
    const reclaimedByB = await h.tasks.claimNext(h.vmId, workerB.id);
    expect(reclaimedByB?.id).toBe(targeted.task.id);
    expect(reclaimedByB?.assignedWorkerId).toBe(workerB.id);
    expect(reclaimedByB?.targetWorkerId).toBe(workerB.id);

    // Non-owner releaseClaim is a no-op.
    const noopRelease = await h.tasks.releaseClaim(reclaimedByB!.id, workerA.id);
    expect(noopRelease.status).toBe("running");
    expect(noopRelease.assignedWorkerId).toBe(workerB.id);
    expect(noopRelease.targetWorkerId).toBe(workerB.id);

    // 3. Ordinary task with targetWorkerId = null keeps original rollback semantics
    // (run on a clean second VM queue so leftover targeted tasks do not compete).
    const workerC = await insertWorker(h, { vmId: h.secondVmId, status: "idle" });
    const workerD = await insertWorker(h, { vmId: h.secondVmId, status: "idle" });
    const untargeted = await h.tasks.create({
      projectId: h.projectId,
      vmId: h.secondVmId,
      objective: "无指定认领者的普通任务",
      idempotencyKey: randomUUID(),
    });
    expect(untargeted.task.targetWorkerId).toBeNull();
    const claimedByC = await h.tasks.claimNext(h.secondVmId, workerC.id);
    expect(claimedByC?.id).toBe(untargeted.task.id);
    expect(claimedByC?.assignedWorkerId).toBe(workerC.id);

    const releasedUntargeted = await h.tasks.releaseClaim(claimedByC!.id, workerC.id);
    expect(releasedUntargeted.status).toBe("queued");
    expect(releasedUntargeted.assignedWorkerId).toBeNull();
    expect(releasedUntargeted.targetWorkerId).toBeNull();

    const claimedByD = await h.tasks.claimNext(h.secondVmId, workerD.id);
    expect(claimedByD?.id).toBe(untargeted.task.id);
    expect(claimedByD?.assignedWorkerId).toBe(workerD.id);
  });
});
