import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  SessionJournalPage,
  WorkerEngineEvent,
  WorkerInput,
  WorkerSessionHandle,
  WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import { PI_ENGINE_VERSION, PI_SESSION_FORMAT_VERSION } from "@agent-in-box/agent-runtime";
import type { GuestHeartbeat, SupervisorVmState } from "@agent-in-box/protocol";
import { AgentProfileService } from "../agents/agent-profile.service";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { ApprovalService } from "../computer-use/approval.service";
import type { CuaBrokerService } from "../computer-use/cua-broker.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { CuaPolicyService } from "../computer-use/cua-policy.service";
import { CuaTokenService } from "../computer-use/cua-token.service";
import type { GuestService } from "../vms/guest.service";
import type { ModelBrokerService } from "../models/model-broker.service";
import type { ModelCredentialProvider } from "../models/credential-provider";
import { ModelProviderService } from "../models/model-provider.service";
import { ModelTokenService } from "../models/model-token.service";
import type { DatabaseService } from "../persistence/database.service";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskDecisionRequestRepository } from "../persistence/repositories/task-decision-request-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { RouterEventRepository } from "../persistence/repositories/router-event-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";
import type { SupervisorClient } from "../vms/supervisor.client";
import { DecisionRequestService } from "../governance/decision-request.service";
import { HandoffService } from "../governance/handoff.service";
import { RouterEventService } from "../governance/router-event.service";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { workerToolSpecs } from "../router/router-worker-tools";
import { WorkerRegistryService } from "./worker-registry.service";
import { WorkerRuntimeService, type WorkerGuestConnection } from "./worker-runtime.service";
import type {
  ActiveWorker,
  WorkerGuestTarget,
  WorkerRuntimeContext,
  WorkerSshBridge,
} from "./worker-runtime/types";

const OFFLINE_FEATURES = ["workspace_broker", "model_proxy", "journal", "local_sink"];

class FakeConnection implements WorkerGuestConnection {
  readonly specs: WorkerSessionSpec[] = [];
  startSessionCalls = 0;
  archiveCalls = 0;
  sessionId: string;

  constructor(
    private readonly options: {
      engines?: Array<{ engineType: string; engineVersion: string; sessionVersion: string }>;
      features?: string[];
    } = {},
  ) {
    this.sessionId = `session-${Math.random().toString(36).slice(2)}`;
  }

  async handshake() {
    return {
      protocolVersion: "0.1.0",
      engineType: "pi-rpc",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      compatible: true,
      ...(this.options.features ? { features: this.options.features } : {}),
      ...(this.options.engines ? { engines: this.options.engines } : {}),
    };
  }

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startSessionCalls += 1;
    this.specs.push(spec);
    return {
      sessionId: this.sessionId,
      archiveRef: `/guest/sessions/${this.sessionId}.jsonl`,
      engineVersion: spec.engineVersion ?? PI_ENGINE_VERSION,
      sessionVersion: spec.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
    };
  }

  async resume(archiveRef: string): Promise<WorkerSessionHandle & { mode: string }> {
    return {
      sessionId: this.sessionId,
      archiveRef,
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      mode: "native",
    };
  }

  async prompt(_sessionId: string, _input: WorkerInput): Promise<void> {
    void _sessionId;
    void _input;
  }
  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }
  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }
  async abort(): Promise<void> {}
  async close(): Promise<void> {}

  async archive() {
    this.archiveCalls += 1;
    return { archiveRef: `/guest/backups/${this.sessionId}.jsonl`, summary: "archived" };
  }

  async session(): Promise<unknown> {
    return { status: "active" };
  }

  subscribe(
    _sessionId: string,
    _listener: (event: WorkerEngineEvent, eventId: number | null) => void,
  ): () => void {
    void _sessionId;
    void _listener;
    return () => undefined;
  }

  async journal(): Promise<SessionJournalPage> {
    return { records: [], oldestId: 0, latestId: 0 };
  }
}

interface Harness {
  ctx: TestContext;
  service: WorkerRuntimeService;
  tasks: TaskService;
  workers: WorkerRepository;
  profiles: AgentProfileService;
  providers: ModelProviderService;
  connections: FakeConnection[];
  totalStartSessions(): number;
  detachActive(workerId: string): void;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!;
    harness.service.onModuleDestroy();
    await harness.ctx.close();
  }
});

async function createHarness(
  options: {
    withProfiles?: boolean;
    ssh?: boolean;
    handshakeEngines?: Array<{
      engineType: string;
      engineVersion: string;
      sessionVersion: string;
    }>;
    handshakeFeatures?: string[];
  } = {},
): Promise<Harness> {
  const ctx = await createTestContext();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({
      power_state: "running",
      guest_health: "healthy",
      ...(options.ssh ? { target_kind: "ssh" } : {}),
    })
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
  const providers = new ModelProviderService(ctx.app.db);
  await providers.upsert("mock", {
    baseUrl: "https://models.example.test/v1",
    api: "openai-completions",
    credentialProviderId: "mock",
    credentialCapability: "main_only",
    models: [
      { id: "mock-cua", name: "Mock CUA", input: ["text", "image"] },
      { id: "mock-cua-2", name: "Mock CUA 2", input: ["text", "image"] },
    ],
    enabled: true,
  });
  const tokens = new ModelTokenService(ctx.app.db, { ttlMs: 60_000 });
  const supervisor = {
    get: async (id: string): Promise<SupervisorVmState> =>
      ({
        id,
        powerState: "running",
        workerHostPort: 19000,
        guestHostPort: 18000,
      }) as unknown as SupervisorVmState,
  } as unknown as SupervisorClient;
  const broker = { port: 6719 } as unknown as ModelBrokerService;
  const settings = new SettingsService(ctx.app.db);
  const policies = new CuaPolicyService(ctx.app.db, settings);
  const approvals = new ApprovalService(ctx.app.db, tasks);
  const cuaTokens = new CuaTokenService(ctx.app.db, { ttlMs: 60_000 });
  const cuaGuest = {
    observe: async () => {
      throw new Error("unexpected Guest observation");
    },
  } as unknown as GuestService;
  const cua = new CuaExecutionService(
    ctx.app.db,
    cuaGuest,
    tasks,
    leaseRepository,
    policies,
    approvals,
  );
  const cuaBroker = { guestBaseUrl: () => "http://10.0.2.2:6720" } as CuaBrokerService;
  const outbox = new OutboxRepository(ctx.app.db);
  const archives = new WorkerArchiveRepository(ctx.app.db);
  const registry = new WorkerRegistryService(ctx.app.db, workers, archives, tasks, outbox);
  const guest = {
    heartbeat: async (): Promise<GuestHeartbeat> => ({
      status: "ok",
      protocolVersion: "0.1.0",
      agentVersion: "test",
      now: new Date().toISOString(),
      uptimeSeconds: 1,
      compatible: true,
      desktopAvailable: true,
      memory: {
        totalBytes: 16 * 1024 ** 3,
        availableBytes: 12 * 1024 ** 3,
        source: "global_memory_status",
      },
    }),
  } as unknown as GuestService;
  const database = {
    layout: { archives: path.join(ctx.dir, "archives") },
  } as DatabaseService;
  const profiles =
    options.withProfiles === false
      ? undefined
      : new AgentProfileService(new AgentProfileRepository(ctx.app.db), providers);

  let sshTargets: WorkerSshBridge | undefined;
  if (options.ssh) {
    sshTargets = {
      ensureRunning: async () => undefined,
      getWorkerBridgeInfo: async () => ({
        localWorkerPort: 19_001,
        storageRoot: "/tmp/ssh-target",
        tokenFile: "/tmp/ssh-target/worker-rpc.token",
        modelBrokerBaseUrl: "http://127.0.0.1:17001",
        workspaceBrokerBaseUrl: "http://127.0.0.1:17002",
        shellPath: "/bin/bash",
        offlineBudgetMs: 3_600_000,
      }),
      exec: async (_targetId, command) => {
        if (command === "id -u") return { code: 0, stdout: "1000\n", stderr: "" };
        if (command === "sudo -n true") return { code: 1, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    };
  }
  const credentials: ModelCredentialProvider = {
    getSecret: async () => "sk-test-offline-key",
  } as ModelCredentialProvider;

  const connections: FakeConnection[] = [];
  const decisionRequests = new DecisionRequestService(
    ctx.app.db,
    new TaskDecisionRequestRepository(ctx.app.db),
  );
  const handoffs = new HandoffService(ctx.app.db, new TaskHandoffRepository(ctx.app.db));
  const routerEvents = new RouterEventService(ctx.app.db, new RouterEventRepository(ctx.app.db));

  const service = new WorkerRuntimeService(
    ctx.app.db,
    workers,
    outbox,
    tasks,
    leases,
    leaseRepository,
    supervisor,
    providers,
    tokens,
    broker,
    cuaTokens,
    cua,
    cuaBroker,
    archives,
    registry,
    guest,
    database,
    settings,
    {
      connectorFactory: (_target: WorkerGuestTarget) => {
        void _target;
        const connection = new FakeConnection({
          ...(options.handshakeEngines ? { engines: options.handshakeEngines } : {}),
          ...(options.handshakeFeatures ? { features: options.handshakeFeatures } : {}),
        });
        connections.push(connection);
        return connection;
      },
      tickIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      idleCheckIntervalMs: 60_000,
      workerLifecyclePolicy: { autoArchiveEnabled: false, idleTimeoutMs: 60_000 },
      resumeContextRoot: path.join(ctx.dir, "archives", "resume-contexts"),
    },
    undefined,
    undefined,
    undefined,
    undefined,
    sshTargets as unknown as SshTargetRuntimeService | undefined,
    profiles,
    credentials,
    decisionRequests,
    handoffs,
    routerEvents,
  );
  await service.onModuleInit();
  const harness: Harness = {
    ctx,
    service,
    tasks,
    workers,
    profiles: profiles as AgentProfileService,
    providers,
    connections,
    totalStartSessions: () =>
      connections.reduce((sum, connection) => sum + connection.startSessionCalls, 0),
    detachActive: (workerId: string) => {
      const active = (service as unknown as { ctx: WorkerRuntimeContext }).ctx.state.active;
      const entry: ActiveWorker | undefined = active.get(workerId);
      entry?.unsubscribe();
      active.delete(workerId);
    },
  };
  harnesses.push(harness);
  return harness;
}

describe("Worker reuse matching engine, model and agent profile", () => {
  it("reuses an active matching Worker and creates a new one when the requested model differs", async () => {
    const h = await createHarness();
    const profile = await h.profiles.create({
      name: "Pi CUA 档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });

    const first = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      agentProfileId: profile.id,
    });
    expect(first.worker.engineType).toBe("pi-rpc");
    expect(first.worker.modelId).toBe("mock-cua");
    expect(first.worker.providerId).toBe("mock");

    const reused = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      agentProfileId: profile.id,
    });
    expect(reused.worker.id).toBe(first.worker.id);
    expect(h.totalStartSessions()).toBe(1);

    const switchedModel = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      agentProfileId: profile.id,
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(switchedModel.worker.id).not.toBe(first.worker.id);
    expect(switchedModel.worker.engineType).toBe("pi-rpc");
    expect(switchedModel.worker.modelId).toBe("mock-cua-2");
    expect(switchedModel.worker.agentProfileId).toBe(profile.id);
    expect(h.totalStartSessions()).toBe(2);
  });

  it("selects the newest matching candidate among multiple Workers and ignores non-matching inactive ones", async () => {
    const h = await createHarness();
    const common = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
    };
    const older = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua",
    });
    const newer = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua-2",
      forceNew: true,
    });
    expect(newer.worker.id).not.toBe(older.worker.id);

    // Newest row in the conversation uses mock-cua-2; request for mock-cua must
    // still find and reuse the older matching Worker.
    const reusedOlder = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua",
    });
    expect(reusedOlder.worker.id).toBe(older.worker.id);
    const reusedNewer = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(reusedNewer.worker.id).toBe(newer.worker.id);

    // Detach `older`: it is non-matching for mock-cua-2, so it neither blocks
    // nor triggers a conflict for requests that still match active `newer`.
    h.detachActive(older.worker.id);
    const stillReusesNewer = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(stillReusesNewer.worker.id).toBe(newer.worker.id);
  });

  it("raises conflict only when a matching candidate exists but has no active session", async () => {
    const h = await createHarness();
    const common = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
    };
    const created = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua",
    });
    // A non-matching model can still be created even though `created` is detached later.
    h.detachActive(created.worker.id);

    await expect(
      h.service.create({ ...common, providerId: "mock", model: "mock-cua" }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("请恢复或归档后重试"),
    });

    const otherModel = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(otherModel.worker.id).not.toBe(created.worker.id);
  });

  it("does not reuse a different engineType and reports missing engine instead of returning the old Worker", async () => {
    const h = await createHarness();
    const codexProfile = await h.profiles.create({
      name: "Codex 档案",
      engineType: "codex",
      modelSource: "follow_router",
    });
    const common = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
    };
    const piWorker = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua",
    });
    expect(piWorker.worker.engineType).toBe("pi-rpc");

    // Handshake advertises only pi-rpc: must fail with engine unavailable, never return piWorker.
    await expect(
      h.service.create({ ...common, agentProfileId: codexProfile.id }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("目标未安装该 agent 引擎：codex"),
    });
    const projectWorkers = await h.workers.listByProject(h.ctx.projectId, 50);
    expect(projectWorkers.map((worker) => worker.id)).toEqual([piWorker.worker.id]);
  });

  it("creates a codex Worker on a target advertising codex even when a pi-rpc Worker already exists", async () => {
    const h = await createHarness({
      handshakeEngines: [
        {
          engineType: "pi-rpc",
          engineVersion: PI_ENGINE_VERSION,
          sessionVersion: PI_SESSION_FORMAT_VERSION,
        },
        { engineType: "codex", engineVersion: "2.3.0", sessionVersion: "1" },
      ],
    });
    const codexProfile = await h.profiles.create({
      name: "Codex 引擎档案",
      engineType: "codex",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });
    const common = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
    };
    const piWorker = await h.service.create({
      ...common,
      agentProfileId: "pi-default",
      providerId: "mock",
      model: "mock-cua",
    });
    const codexWorker = await h.service.create({
      ...common,
      agentProfileId: codexProfile.id,
    });
    expect(codexWorker.worker.id).not.toBe(piWorker.worker.id);
    expect(codexWorker.worker.engineType).toBe("codex");
    expect(codexWorker.worker.agentProfileId).toBe(codexProfile.id);

    const reusedCodex = await h.service.create({
      ...common,
      agentProfileId: codexProfile.id,
    });
    expect(reusedCodex.worker.id).toBe(codexWorker.worker.id);
  });

  it("pins explicit agentProfileId while omitted agentProfileId matches by engine and model", async () => {
    const h = await createHarness();
    const p1 = await h.profiles.create({
      name: "档案一",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });
    const p2 = await h.profiles.create({
      name: "档案二",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });
    const common = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
    };
    const w1 = await h.service.create({ ...common, agentProfileId: p1.id });
    const w2 = await h.service.create({ ...common, agentProfileId: p2.id });
    expect(w2.worker.id).not.toBe(w1.worker.id);
    expect(w2.worker.agentProfileId).toBe(p2.id);

    const againP1 = await h.service.create({ ...common, agentProfileId: p1.id });
    expect(againP1.worker.id).toBe(w1.worker.id);

    const implicit = await h.service.create({
      ...common,
      providerId: "mock",
      model: "mock-cua",
    });
    expect([w1.worker.id, w2.worker.id]).toContain(implicit.worker.id);
  });

  it("skips candidates whose providerId/modelId are still NULL and honors forceNew", async () => {
    const h = await createHarness();
    const pending = await h.workers.createWorker({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: PI_ENGINE_VERSION,
      capabilitySet: ["computer_use"],
      agentProfileId: "pi-default",
    });
    await h.workers.updateRuntime(pending.id, { status: "idle" });
    expect(pending.providerId).toBeNull();
    expect(pending.modelId).toBeNull();

    const common = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      providerId: "mock",
      model: "mock-cua",
    };
    const created = await h.service.create(common);
    expect(created.worker.id).not.toBe(pending.id);
    expect(created.worker.modelId).toBe("mock-cua");

    const forced = await h.service.create({ ...common, forceNew: true });
    expect(forced.worker.id).not.toBe(created.worker.id);
    expect(forced.worker.modelId).toBe("mock-cua");
  });
});

describe("switchWorkerModel keeps agent profile", () => {
  it("switches to another model on the same provider while keeping profile and engine", async () => {
    const h = await createHarness();
    const profile = await h.profiles.create({
      name: "自定义切换档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });
    const created = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      agentProfileId: profile.id,
    });
    expect(created.worker.agentProfileId).toBe(profile.id);

    const switched = await h.service.switchModel(created.worker.id, {
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(switched.worker.id).not.toBe(created.worker.id);
    expect(switched.worker.agentProfileId).toBe(profile.id);
    expect(switched.worker.engineType).toBe("pi-rpc");
    expect(switched.worker.providerId).toBe("mock");
    expect(switched.worker.modelId).toBe("mock-cua-2");
    expect(h.connections.at(-1)?.specs.at(-1)?.modelBroker?.model).toBe("mock-cua-2");
    expect((await h.service.get(created.worker.id)).worker.status).toBe("archived");
    expect(switched.worker.status).toBe("idle");
  });

  it("keeps legacy null agentProfileId behavior when Worker has no profile", async () => {
    const h = await createHarness({ withProfiles: false });
    const created = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      providerId: "mock",
      model: "mock-cua",
    });
    expect(created.worker.agentProfileId).toBeNull();

    const switched = await h.service.switchModel(created.worker.id, {
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(switched.worker.id).not.toBe(created.worker.id);
    expect(switched.worker.agentProfileId).toBeNull();
    expect(switched.worker.engineType).toBe("pi-rpc");
    expect(switched.worker.modelId).toBe("mock-cua-2");
  });

  it("keeps direct profile on same-provider switch and rejects cross-provider switch without mutating profile", async () => {
    const h = await createHarness({
      ssh: true,
      handshakeFeatures: OFFLINE_FEATURES,
    });
    await h.providers.upsert("other-gw", {
      baseUrl: "https://other-gateway.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      credentialCapability: "main_only",
      models: [{ id: "other-model", name: "Other Model", input: ["text", "image"] }],
      enabled: true,
    });
    const profile = await h.profiles.create({
      name: "直连档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "direct",
      toolPolicy: "native",
    });

    const sameProviderWorker = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      agentProfileId: profile.id,
    });
    const sameProviderSwitched = await h.service.switchModel(sameProviderWorker.worker.id, {
      providerId: "mock",
      model: "mock-cua-2",
    });
    expect(sameProviderSwitched.worker.agentProfileId).toBe(profile.id);
    expect(sameProviderSwitched.worker.modelId).toBe("mock-cua-2");
    expect(sameProviderSwitched.worker.engineType).toBe("pi-rpc");

    const crossProviderSource = await h.service.create({
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      agentProfileId: profile.id,
      forceNew: true,
    });
    await expect(
      h.service.switchModel(crossProviderSource.worker.id, {
        providerId: "other-gw",
        model: "other-model",
      }),
    ).rejects.toThrow(/直连档案只能使用档案指定的网关/);

    const storedProfile = await h.profiles.get(profile.id);
    expect(storedProfile.providerId).toBe("mock");
    expect(storedProfile.modelId).toBe("mock-cua");
    expect(storedProfile.credentialMode).toBe("direct");
  });
});

describe("create_worker Router tool against real WorkerRuntimeService", () => {
  it("reuses matching Worker by default and creates a fresh one on forceNew: true", async () => {
    const h = await createHarness();
    const profile = await h.profiles.create({
      name: "Router 建 Worker 档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });
    const specs = workerToolSpecs({ profiles: h.profiles, workers: h.service });
    const spec = specs.find((candidate) => candidate.definition.name === "create_worker")!;
    expect(spec.definition.parameters).toMatchObject({
      additionalProperties: false,
      properties: { forceNew: { type: "boolean" } },
    });
    expect(spec.definition.description).toContain("forceNew");

    const toolContext = { conversationId: "router-conv" };
    const args = {
      projectId: h.ctx.projectId,
      vmId: h.ctx.vmId,
      conversationId: h.ctx.conversationId,
      agentProfileId: profile.id,
    };
    const first = (await spec.handler(args, toolContext)) as {
      id: string;
      engineType: string;
      agentProfileId: string;
    };
    const second = (await spec.handler(args, toolContext)) as { id: string };
    expect(second.id).toBe(first.id);
    expect(h.totalStartSessions()).toBe(1);

    const forced = (await spec.handler({ ...args, forceNew: true }, toolContext)) as {
      id: string;
      agentProfileId: string;
      engineType: string;
    };
    expect(forced.id).not.toBe(first.id);
    expect(forced.agentProfileId).toBe(profile.id);
    expect(forced.engineType).toBe("pi-rpc");
    expect(h.totalStartSessions()).toBe(2);
  });
});
