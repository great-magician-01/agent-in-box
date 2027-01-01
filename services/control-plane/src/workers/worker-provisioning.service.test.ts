import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentProfileRecord,
  WorkerCreateRequest,
  WorkerRecord,
  WorkerResumeResult,
  WorkerView,
} from "@agent-in-box/protocol";
import { AppDatabase } from "../persistence/database";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import type { SettingsService } from "../settings/settings.service";
import type { AgentProfileService } from "../agents/agent-profile.service";
import { PersistenceError } from "../persistence/errors";
import { ResourceManagerService } from "../resources/resource-manager.service";
import type { SupervisorClient } from "../vms/supervisor.client";
import type { LeaseService } from "../persistence/services/lease-service";
import { TaskController } from "../tasks/task.controller";
import type { ResourceManagerService as ResourceManagerType } from "../resources/resource-manager.service";
import type { TaskFileService } from "../tasks/task-file.service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { PROVISIONING_EVENTS, WorkerTaskProvisioningService } from "./worker-provisioning.service";
import type { WorkerRuntimeService } from "./worker-runtime.service";

function viewOf(worker: WorkerRecord, connected: boolean): WorkerView {
  return {
    worker,
    runtime: {
      connected,
      protocolVersion: null,
      engineVersion: worker.engineVersion,
      sessionVersion: worker.sessionVersion,
      lastError: worker.lastErrorMessage,
      restoreMode: null,
      restoredAt: null,
    },
  };
}

function makeProfile(id: string, overrides: Partial<AgentProfileRecord> = {}): AgentProfileRecord {
  return {
    id,
    name: id,
    engineType: "pi-rpc",
    enabled: true,
    modelSource: "follow_router",
    providerId: null,
    modelId: null,
    credentialMode: "broker",
    toolPolicy: "brokered",
    credentialRef: null,
    capabilities: [],
    costTier: null,
    memoryEstimateBytes: 0,
    description: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

interface Harness {
  ctx: TestContext;
  db: AppDatabase["db"];
  tasks: TaskService;
  workerRepo: WorkerRepository;
  service: WorkerTaskProvisioningService;
  workersMock: {
    list: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    requestTick: ReturnType<typeof vi.fn>;
  };
  profilesMock: { get: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> };
  settingsMock: { resourcePolicy: ReturnType<typeof vi.fn> };
  connected: Set<string>;
  setPolicy(policy: "manual" | "when_needed"): void;
  setBudgetGb(budgetGb: number): void;
}

const contexts: TestContext[] = [];
const services: WorkerTaskProvisioningService[] = [];

afterEach(async () => {
  while (services.length > 0) services.pop()?.onModuleDestroy();
  while (contexts.length > 0) {
    const ctx = contexts.pop();
    if (ctx) await ctx.close();
  }
});

async function createHarness(
  options: {
    powerState?: string;
    targetKind?: "vm" | "ssh";
    autoStartPolicy?: "manual" | "when_needed";
    profiles?: AgentProfileService;
  } = {},
): Promise<Harness> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  const db = ctx.app.db;
  let policy = options.autoStartPolicy ?? "manual";
  let budgetGb = 8;
  if (options.targetKind === "ssh") {
    await db
      .updateTable("vm_instances")
      .set({
        target_kind: "ssh",
        power_state: options.powerState ?? "running",
      })
      .where("id", "=", ctx.vmId)
      .execute();
  } else {
    await db
      .updateTable("vm_instances")
      .set({ power_state: options.powerState ?? "running" })
      .where("id", "=", ctx.vmId)
      .execute();
  }
  const taskRepo = new TaskRepository(db);
  const tasks = new TaskService(db, taskRepo, new OutboxRepository(db));
  const workerRepo = new WorkerRepository(db);
  const connected = new Set<string>();

  async function listWorkers(projectId?: string): Promise<WorkerView[]> {
    const records = projectId
      ? await workerRepo.listByProject(projectId, 100)
      : await workerRepo.listActive(undefined, 100);
    return records.map((record) => viewOf(record, connected.has(record.id)));
  }

  const workersMock = {
    list: vi.fn(listWorkers),
    get: vi.fn(async (id: string) => {
      const worker = await workerRepo.getWorker(id);
      if (!worker) throw new PersistenceError("not_found", "Worker 不存在");
      return viewOf(worker, connected.has(id));
    }),
    create: vi.fn(async (input: WorkerCreateRequest): Promise<WorkerView> => {
      const conversationId =
        input.conversationId ??
        (
          await db
            .selectFrom("conversations")
            .select("id")
            .where("project_id", "=", input.projectId)
            .limit(1)
            .executeTakeFirstOrThrow()
        ).id;
      const created = await workerRepo.createWorker({
        projectId: input.projectId,
        vmId: input.vmId,
        conversationId,
        engineType: "pi-rpc",
        engineVersion: "1.5.1",
        capabilitySet: [],
        ...(input.agentProfileId !== undefined ? { agentProfileId: input.agentProfileId } : {}),
      });
      const updated = await workerRepo.updateRuntime(created.id, {
        status: "idle",
        agentSessionRef: "sess-" + created.id.slice(0, 8),
        lastHeartbeatAt: new Date().toISOString(),
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      connected.add(created.id);
      return viewOf(updated ?? created, true);
    }),
    resume: vi.fn(async (workerId: string): Promise<WorkerResumeResult> => {
      const current = await workerRepo.getWorker(workerId);
      if (!current) throw new PersistenceError("not_found", "Worker 不存在");
      await db
        .updateTable("workers")
        .set({ archived_at: null })
        .where("id", "=", workerId)
        .execute();
      const updated = await workerRepo.updateRuntime(workerId, {
        status: "idle",
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      connected.add(workerId);
      return {
        worker: viewOf(updated ?? current, true),
        restoreMode: "native",
        context: {} as WorkerResumeResult["context"],
        notice: null,
      };
    }),
    requestTick: vi.fn(),
  };

  const settingsMock = {
    resourcePolicy: vi.fn(async () => ({
      hostReserveBytes: 512 * 1024 ** 2,
      softMemoryBudgetBytes: budgetGb * 1024 ** 3,
      autoStartPolicy: policy,
      idleSuspendEnabled: false,
      idleSuspendTimeoutMs: 60 * 60_000,
    })),
  };
  const defaultProfile = makeProfile("pi-default");
  const profilesMock = options.profiles
    ? { get: vi.fn(options.profiles.get), list: vi.fn(options.profiles.list) }
    : { get: vi.fn(async () => defaultProfile), list: vi.fn(async () => [defaultProfile]) };

  const service = new WorkerTaskProvisioningService(
    db,
    workersMock as unknown as WorkerRuntimeService,
    tasks,
    settingsMock as unknown as SettingsService,
    profilesMock as unknown as AgentProfileService,
    { totalMemoryBytes: 16 * 1024 * 1024 * 1024 },
  );
  services.push(service);

  return {
    ctx,
    db,
    tasks,
    workerRepo,
    service,
    workersMock,
    profilesMock,
    settingsMock,
    connected,
    setPolicy(next) {
      policy = next;
    },
    setBudgetGb(next) {
      budgetGb = next;
    },
  };
}

describe("WorkerTaskProvisioningService", () => {
  it("auto-creates a Worker on first user task creation without duplicating on concurrent or repeated ensures", async () => {
    const h = await createHarness();
    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "整理桌面文件",
      idempotencyKey: "user-1",
    });
    expect(created.task.status).toBe("queued");

    const [first, second] = await Promise.all([
      h.service.ensure(created.task.id, { manual: true }),
      h.service.ensure(created.task.id, { manual: true }),
    ]);
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);
    expect(first.workerId).toBe(second.workerId);

    // Idempotent re-submission with the same key returns the same task row.
    const replay = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "整理桌面文件",
      idempotencyKey: "user-1",
    });
    expect(replay.created).toBe(false);
    expect(replay.task.id).toBe(created.task.id);

    await h.service.ensure(created.task.id, { manual: true });
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);
    expect(h.workersMock.requestTick).toHaveBeenCalled();

    const events = await h.db
      .selectFrom("task_events")
      .select("type")
      .where("task_id", "=", created.task.id)
      .execute();
    const types = events.map((event) => event.type);
    expect(types.filter((type) => type === PROVISIONING_EVENTS.requested)).toHaveLength(1);
    expect(types).toContain(PROVISIONING_EVENTS.started);
    expect(types).toContain(PROVISIONING_EVENTS.ready);
  });

  it("resumes a failed Worker session instead of creating a new one when suitable", async () => {
    const h = await createHarness();
    const stale = await h.workerRepo.createWorker({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    await h.workerRepo.updateRuntime(stale.id, {
      status: "failed",
      agentSessionRef: "native-ref-1",
      lastErrorCode: "worker_rpc_disconnected",
      lastErrorMessage: "rpc lost",
    });

    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      originConversationId: h.ctx.conversationId,
      objective: "继续之前的工作",
      idempotencyKey: "user-resume-1",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("ready");
    expect(result.action).toBe("resumed");
    expect(result.workerId).toBe(stale.id);
    expect(h.workersMock.resume).toHaveBeenCalledWith(stale.id, { mode: "auto" });
    expect(h.workersMock.create).not.toHaveBeenCalled();
  });

  it("reuses a connected idle Worker without creating or resuming another session", async () => {
    const h = await createHarness();
    const existing = await h.workerRepo.createWorker({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    await h.workerRepo.updateRuntime(existing.id, { status: "idle" });
    h.connected.add(existing.id);

    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "复用现有空闲 Worker",
      idempotencyKey: "user-reuse-1",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("ready");
    expect(result.action).toBe("reused");
    expect(result.workerId).toBe(existing.id);
    expect(h.workersMock.create).not.toHaveBeenCalled();
    expect(h.workersMock.resume).not.toHaveBeenCalled();
    expect(h.workersMock.requestTick).toHaveBeenCalled();
  });

  it("respects manual VM start policy and automatically prepares a Worker once the user starts the VM", async () => {
    const h = await createHarness({ powerState: "stopped", autoStartPolicy: "manual" });
    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "在停止的虚拟机上执行任务",
      idempotencyKey: "user-vm-manual",
    });
    expect(created.task.status).toBe("waiting_vm");

    const first = await h.service.ensure(created.task.id, { manual: true });
    expect(first.state).toBe("waiting_vm");
    expect(first.reason).toBe("manual_vm_start");
    expect(first.retryable).toBe(true);
    expect(h.workersMock.create).not.toHaveBeenCalled();

    // Background sweep keeps waiting without failing the task or retrying RPCs.
    await h.service.sweep();
    const stillWaiting = await h.tasks.get(created.task.id);
    expect(stillWaiting?.status).toBe("waiting_vm");
    expect(stillWaiting?.latestSummary).toContain("手动启动策略");

    // User starts VM manually: sweep sees running VM and prepares the Worker.
    await h.db
      .updateTable("vm_instances")
      .set({ power_state: "running" })
      .where("id", "=", h.ctx.vmId)
      .execute();
    await h.service.sweep();
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);
    const after = await h.tasks.get(created.task.id);
    expect(after?.status).not.toBe("waiting_vm");
  });

  it("leaves when_needed VM auto-start scheduling to ResourceManager and prepares Worker once VM runs", async () => {
    const h = await createHarness({ powerState: "stopped", autoStartPolicy: "when_needed" });
    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "按需启动虚拟机",
      idempotencyKey: "user-vm-when-needed",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("waiting_vm");
    expect(result.reason).toBe("auto_vm_start");
    expect(h.workersMock.create).not.toHaveBeenCalled();
    // Task stays waiting_vm until ResourceManager's own reconcile transitions it.
    expect((await h.tasks.get(created.task.id))?.status).toBe("waiting_vm");

    // ResourceManager starts the VM and reconciles queue status.
    await h.db
      .updateTable("vm_instances")
      .set({ power_state: "running" })
      .where("id", "=", h.ctx.vmId)
      .execute();
    await h.tasks.reconcileVm(h.ctx.vmId);
    await h.service.sweep();
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);
  });

  it("does not race explicit resources.reconcile transition results (phase 9 smoke regression, simulated)", async () => {
    const h = await createHarness({ powerState: "stopped", autoStartPolicy: "when_needed" });
    const gib = 1024 ** 3;
    await h.db
      .updateTable("vm_instances")
      .set({ memory_bytes: 4 * gib })
      .where("id", "=", h.ctx.vmId)
      .execute();
    h.setBudgetGb(2);
    const startCalls: string[] = [];
    const supervisor = {
      start: vi.fn(async (vmId: string) => {
        startCalls.push(vmId);
        return { powerState: "running" };
      }),
      resume: vi.fn(async (vmId: string) => {
        startCalls.push(vmId);
        return { powerState: "running" };
      }),
    };
    const resources = new ResourceManagerService(
      h.db,
      h.settingsMock as unknown as SettingsService,
      supervisor as unknown as SupervisorClient,
      h.tasks,
      new OutboxRepository(h.db),
      {} as unknown as LeaseService,
      {
        autoTick: false,
        totalMemoryBytes: () => 16 * gib,
        freeMemoryBytes: () => 12 * gib,
      },
    );
    // Fake supervisor has no Guest Worker RPC port, like phase 9 smoke.
    h.workersMock.create.mockRejectedValue(
      new PersistenceError("unavailable", "该 VM 没有分配 Guest Worker RPC 回环端口"),
    );
    const controller = new TaskController(
      h.tasks,
      resources as unknown as ResourceManagerType,
      {} as TaskFileService,
      h.service,
    );
    try {
      const created = await controller.create(
        { projectId: h.ctx.projectId, vmId: h.ctx.vmId, objective: "Phase 9 auto start task" },
        "phase9:auto-start",
      );
      // Drain the background Worker preparation triggered by task creation.
      await h.service.ensure(created.task.id, { manual: true });
      // Provisioning must not have run resources.reconcile or changed queue status.
      expect((await h.tasks.get(created.task.id))?.status).toBe("waiting_vm");
      expect(startCalls).toEqual([]);

      const blocked = await resources.reconcile();
      expect(blocked.waitingTaskIds).toContain(created.task.id);
      expect((await h.tasks.get(created.task.id))?.status).toBe("waiting_resources");
      expect(blocked.report.blockedAutoStarts.some((item) => item.vmId === h.ctx.vmId)).toBe(true);
      expect(startCalls).toEqual([]);

      h.setBudgetGb(6);
      const started = await resources.reconcile();
      expect(started.startedVmIds).toContain(h.ctx.vmId);
      expect(startCalls).toContain(h.ctx.vmId);
      expect((await h.tasks.get(created.task.id))?.status).toBe("queued");

      // Task on a running VM also stays queued with no active Worker rows when
      // Worker RPC port is absent (phase 9 sharing check).
      const shared = await controller.create(
        { projectId: h.ctx.projectId, vmId: h.ctx.vmId, objective: "Phase 9 shared queue task" },
        "phase9:shared",
      );
      await h.service.ensure(shared.task.id, { manual: true });
      expect((await h.tasks.get(shared.task.id))?.status).toBe("queued");
      const activeWorkers = await h.db
        .selectFrom("workers")
        .select((eb) => eb.fn.count<number>("id").as("count"))
        .where("status", "not in", ["archived", "failed"])
        .executeTakeFirstOrThrow();
      expect(Number(activeWorkers.count)).toBe(0);
    } finally {
      resources.onModuleDestroy();
    }
  });

  it("respects explicit SSH disconnect (desired_state=disconnected) instead of auto-connecting", async () => {
    const h = await createHarness({
      powerState: "stopped",
      targetKind: "ssh",
      autoStartPolicy: "when_needed",
    });
    const now = new Date().toISOString();
    await h.db
      .insertInto("ssh_target_configs")
      .values({
        vm_id: h.ctx.vmId,
        profile_id: null,
        host: "127.0.0.1",
        port: 2222,
        username: "worker",
        default_workspace_path: "/home/worker",
        remote_runtime_root: null,
        additional_allowed_roots_json: "[]",
        max_tool_calls: 50,
        max_duration_ms: 600000,
        max_transfer_bytes: 1048576,
        desired_state: "disconnected",
        created_at: now,
        updated_at: now,
      })
      .execute();

    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "SSH 已手动断开任务",
      idempotencyKey: "user-ssh-disconnected",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("waiting_vm");
    expect(result.reason).toBe("manual_ssh_connect");
    expect(h.workersMock.create).not.toHaveBeenCalled();
  });

  it("surfaces failure without failing the task row, skips auto-retry loops, and allows manual retry", async () => {
    const h = await createHarness();
    h.workersMock.create.mockRejectedValueOnce(
      new PersistenceError("unavailable", "无法连接 Guest Worker RPC：ECONNREFUSED"),
    );
    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "失败后重试 Worker",
      idempotencyKey: "user-fail-retry",
    });

    const failed = await h.service.ensure(created.task.id, { manual: true });
    expect(failed.state).toBe("failed");
    expect(failed.retryable).toBe(true);
    expect(failed.error).toContain("ECONNREFUSED");

    const taskAfterFailure = await h.tasks.get(created.task.id);
    expect(taskAfterFailure?.status).toBe("queued");
    expect(taskAfterFailure?.errorMessage).toBeNull();
    expect(taskAfterFailure?.latestSummary).toContain("Worker 准备失败");

    // Automatic sweep must not loop on a failed startup.
    await h.service.sweep();
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);

    // Manual retry re-runs and recovers; a fresh ready event follows the failure.
    const retried = await h.service.ensure(created.task.id, { manual: true });
    expect(retried.state).toBe("ready");
    expect(h.workersMock.create).toHaveBeenCalledTimes(2);
    const failedEvents = await h.db
      .selectFrom("task_events")
      .select("type")
      .where("task_id", "=", created.task.id)
      .where("type", "in", [PROVISIONING_EVENTS.failed, PROVISIONING_EVENTS.ready])
      .orderBy("id", "asc")
      .execute();
    expect(failedEvents.map((row) => row.type)).toEqual([
      PROVISIONING_EVENTS.failed,
      PROVISIONING_EVENTS.ready,
    ]);
  });

  it("falls back to creating a fresh Worker when resume is not possible", async () => {
    const h = await createHarness();
    const failedWorker = await h.workerRepo.createWorker({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    await h.workerRepo.updateRuntime(failedWorker.id, {
      status: "failed",
      agentSessionRef: "broken-ref",
    });
    h.workersMock.resume.mockRejectedValueOnce(
      new PersistenceError("conflict", "Worker 没有可恢复的会话引用或摘要"),
    );

    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "恢复原会话失败后新建",
      idempotencyKey: "user-resume-fallback",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("ready");
    expect(result.action).toBe("created");
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);
  });

  it("enforces brokered profile authorization and never passes explicit model overrides", async () => {
    const directProfile = makeProfile("direct-prof", {
      credentialMode: "direct",
      toolPolicy: "native",
    });
    const brokerProfile = makeProfile("broker-prof", { name: "broker-prof" });
    const fakeProfiles = {
      get: async (id: string) => (id === "pi-default" ? directProfile : brokerProfile),
      list: async () => [directProfile, brokerProfile],
    } as unknown as AgentProfileService;
    const h = await createHarness({ profiles: fakeProfiles });
    const now = new Date().toISOString();
    await h.db
      .insertInto("agent_profiles")
      .values({
        id: brokerProfile.id,
        name: brokerProfile.name,
        engine_type: brokerProfile.engineType,
        enabled: 1,
        model_source: brokerProfile.modelSource,
        credential_mode: brokerProfile.credentialMode,
        tool_policy: brokerProfile.toolPolicy,
        capabilities_json: "[]",
        memory_estimate_bytes: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();

    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "受管授权检查",
      idempotencyKey: "user-broker-auth",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("ready");
    expect(h.workersMock.create).toHaveBeenCalledTimes(1);
    const createInput = h.workersMock.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(createInput.agentProfileId).toBe("broker-prof");
    expect("providerId" in createInput).toBe(false);
    expect("model" in createInput).toBe(false);
    expect("developmentMode" in createInput).toBe(false);
  });

  it("fails closed with a retryable error when no brokered profile exists for auto-provisioning", async () => {
    const directProfile = makeProfile("direct-prof", {
      credentialMode: "direct",
      toolPolicy: "native",
    });
    const fakeProfiles = {
      get: async () => directProfile,
      list: async () => [directProfile],
    } as unknown as AgentProfileService;
    const h = await createHarness({ profiles: fakeProfiles });
    const created = await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "仅直连档案时不自动创建离线会话",
      idempotencyKey: "user-direct-only",
    });
    const result = await h.service.ensure(created.task.id, { manual: true });
    expect(result.state).toBe("failed");
    expect(result.error).toContain("受管");
    expect(h.workersMock.create).not.toHaveBeenCalled();
  });

  it("does not sweep tasks that were not marked by an explicit user request", async () => {
    const h = await createHarness();
    await h.tasks.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      objective: "Router 创建的任务由 Router 自己管理 Worker",
      idempotencyKey: "router-task-no-marker",
    });
    await h.service.sweep();
    expect(h.workersMock.create).not.toHaveBeenCalled();
    expect(h.workersMock.resume).not.toHaveBeenCalled();
  });
});
