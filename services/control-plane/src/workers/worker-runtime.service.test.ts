import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SessionJournalPage,
  SessionJournalRecord,
  WorkerEngineEvent,
  WorkerInput,
  WorkerSessionHandle,
  WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import {
  isOfflineCompletionResult,
  type GuestHeartbeat,
  type SupervisorVmState,
} from "@agent-in-box/protocol";
import type { ModelBrokerService } from "../models/model-broker.service";
import type { ModelCredentialProvider } from "../models/credential-provider";
import { ModelProviderService } from "../models/model-provider.service";
import { ModelTokenService } from "../models/model-token.service";
import { ApprovalService } from "../computer-use/approval.service";
import type { CuaBrokerService } from "../computer-use/cua-broker.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { CuaPolicyService } from "../computer-use/cua-policy.service";
import { CuaTokenService } from "../computer-use/cua-token.service";
import { SettingsService } from "../settings/settings.service";
import { AgentProfileService } from "../agents/agent-profile.service";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import type { GuestService } from "../vms/guest.service";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { PersistenceError } from "../persistence/errors";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { DatabaseService } from "../persistence/database.service";
import type { SupervisorClient } from "../vms/supervisor.client";
import type { TaskFileService } from "../tasks/task-file.service";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { WorkerRegistryService } from "./worker-registry.service";
import { DecisionRequestService } from "../governance/decision-request.service";
import { HandoffService } from "../governance/handoff.service";
import { RouterEventService } from "../governance/router-event.service";
import { RouterEventRepository } from "../persistence/repositories/router-event-repository";
import { TaskDecisionRequestRepository } from "../persistence/repositories/task-decision-request-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { WorkerRuntimeService, type WorkerGuestConnection } from "./worker-runtime.service";
import { DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES } from "./worker-runtime/admission";
import { tick as runWorkerTick, tickOfflineOutbox } from "./worker-runtime/claim";
import type {
  ActiveWorker,
  OfflineCompletionVerifier,
  WorkerGuestTarget,
  WorkerRuntimeContext,
  WorkerSshBridge,
} from "./worker-runtime/types";

class FakeConnection implements WorkerGuestConnection {
  readonly prompts: string[] = [];
  readonly promptImages: Array<WorkerInput["images"]> = [];
  readonly promptAttachments: Array<WorkerInput["attachments"]> = [];
  readonly specs: WorkerSessionSpec[] = [];
  subscribedSessionId: string | null = null;
  abortCalls = 0;
  closeCalls = 0;
  archiveCalls = 0;
  afterArchive?: () => void;
  startSessionCalls = 0;
  resumeCalls: string[] = [];
  resumeError: Error | null = null;
  promptError: Error | null = null;
  features?: string[] | undefined;
  startSessionError: Error | null = null;
  sessionError: Error | null = null;
  sessionCalls = 0;
  unsubscribedCalls = 0;
  subscribeOptions: Array<{ after?: number }> = [];
  journalRecords: SessionJournalRecord[] = [];
  journalCalls: Array<{ sessionId: string; after?: number; limit?: number }> = [];
  readonly promptTurns: Array<WorkerInput["turn"]> = [];
  readonly followUpCalls: string[] = [];
  readonly followUpTurns: Array<WorkerInput["turn"]> = [];
  holdNextPrompt = false;
  onSubscribe?: (sessionId: string, options: { after?: number }) => void;
  private listener: ((event: WorkerEngineEvent, eventId: number | null) => void) | null = null;
  private nextEventId = 1;
  private hold = false;
  private turnActiveFlag = false;
  readonly grantDecisionCalls: Array<{
    requestId: string;
    options?: { allowContinuation?: boolean };
  }> = [];
  private turn: WorkerInput["turn"];

  constructor(
    readonly sessionId = "fake-session",
    readonly engineVersion = "1.5.1",
    readonly sessionVersion = "1",
    readonly engines?: Array<{ engineType: string; engineVersion: string; sessionVersion: string }>,
  ) {}

  async handshake() {
    return {
      protocolVersion: "0.1.0",
      engineType: "pi-rpc",
      engineVersion: this.engineVersion,
      sessionVersion: this.sessionVersion,
      compatible: true,
      ...(this.features ? { features: this.features } : {}),
      ...(this.engines ? { engines: this.engines } : {}),
    };
  }

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startSessionCalls += 1;
    this.specs.push(spec);
    if (this.startSessionError) throw this.startSessionError;
    return {
      sessionId: this.sessionId,
      archiveRef: `/guest/sessions/${this.sessionId}.jsonl`,
      engineVersion: this.engineVersion,
      sessionVersion: this.sessionVersion,
    };
  }

  async resume(archiveRef: string, spec: WorkerSessionSpec) {
    this.resumeCalls.push(archiveRef);
    this.specs.push(spec);
    if (this.resumeError) throw this.resumeError;
    return {
      sessionId: "resumed-session",
      archiveRef: "/guest/sessions/resumed-session.jsonl",
      engineVersion: this.engineVersion,
      sessionVersion: this.sessionVersion,
      mode: "native" as const,
    };
  }

  async prompt(_sessionId: string, input: WorkerInput) {
    this.prompts.push(input.text);
    this.promptImages.push(input.images);
    this.promptAttachments.push(input.attachments);
    this.promptTurns.push(input.turn);
    this.turn = input.turn;
    this.turnActiveFlag = true;
    this.hold = this.holdNextPrompt || input.text.startsWith("[hold]");
    this.holdNextPrompt = false;
    this.emit({ type: "text_delta", delta: "working" });
    this.emit({ type: "tool_started", toolName: "vm_screenshot", input: {} });
    if (this.promptError) {
      this.hold = true;
      throw this.promptError;
    }
    if (!this.hold) {
      this.emit({ type: "tool_finished", toolName: "vm_screenshot", output: {}, isError: false });
      setTimeout(() => this.emit({ type: "turn_finished" }), 10);
    }
  }

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(_sessionId: string, input: WorkerInput): Promise<"queued" | "handled"> {
    this.followUpCalls.push(input.text);
    this.followUpTurns.push(input.turn);
    return "queued";
  }

  abortError: Error | null = null;

  async abort(): Promise<void> {
    this.abortCalls += 1;
    if (this.abortError) throw this.abortError;
    this.emit({ type: "tool_finished", toolName: "vm_screenshot", output: {}, isError: true });
    this.emit({ type: "turn_finished" });
    this.turn = undefined;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.listener = null;
    this.turn = undefined;
  }

  async archive() {
    this.archiveCalls += 1;
    this.afterArchive?.();
    return { archiveRef: "/guest/backups/fake.jsonl", summary: "archived" };
  }

  async session(sessionId?: string): Promise<unknown> {
    this.sessionCalls += 1;
    if (this.sessionError) throw this.sessionError;
    return {
      status: "active",
      turnActive: this.turnActiveFlag,
      ...(sessionId ? { sessionId } : {}),
    };
  }

  async grantDecision(
    _sessionId: string,
    requestId: string,
    options?: { allowContinuation?: boolean },
  ): Promise<{ granted: boolean; mode: string }> {
    this.grantDecisionCalls.push({
      requestId,
      ...(options ? { options } : {}),
    });
    return { granted: true, mode: "action" };
  }

  subscribe(
    sessionId: string,
    listener: (event: WorkerEngineEvent, eventId: number | null) => void,
    options: { after?: number } = {},
  ): () => void {
    this.subscribedSessionId = sessionId;
    this.subscribeOptions.push(options);
    this.listener = listener;
    this.onSubscribe?.(sessionId, options);
    return () => {
      this.listener = null;
      this.unsubscribedCalls += 1;
    };
  }

  async journal(sessionId: string, after = 0, limit = 200): Promise<SessionJournalPage> {
    this.journalCalls.push({ sessionId, after, limit });
    const sorted = [...this.journalRecords].sort((left, right) => left.id - right.id);
    const records = sorted.filter((record) => record.id > after).slice(0, limit);
    return {
      records,
      oldestId: sorted[0]?.id ?? 0,
      latestId: sorted.at(-1)?.id ?? 0,
    };
  }

  emit(event: WorkerEngineEvent, eventId?: number | null): void {
    if (event.type === "turn_finished" || event.type === "session_ended") {
      this.turnActiveFlag = false;
    }
    this.listener?.(
      { ...event, ...(this.turn ? { turn: this.turn } : {}) },
      eventId === undefined ? this.nextEventId++ : eventId,
    );
  }
}

interface Harness {
  ctx: TestContext;
  service: WorkerRuntimeService;
  tasks: TaskService;
  leases: LeaseService;
  workers: WorkerRepository;
  tokens: ModelTokenService;
  providers: ModelProviderService;
  connection: FakeConnection;
  storageRoot: string;
  archives: WorkerArchiveRepository;
  registry: WorkerRegistryService;
  outbox: OutboxRepository;
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BGDs0ABwABf/9WlFTKAAAAAElFTkSuQmCC",
  "base64",
);

async function createHarness(
  options: {
    connection?: FakeConnection;
    ctx?: TestContext;
    lifecyclePolicy?: { autoArchiveEnabled: boolean; idleTimeoutMs: number };
    heartbeatIntervalMs?: number;
    taskFiles?: TaskFileService;
    profiles?: AgentProfileService;
    sshTargets?: WorkerSshBridge;
    credentials?: ModelCredentialProvider;
    guestHeartbeat?: (vmId: string) => Promise<GuestHeartbeat>;
    connectorFactory?: (target: WorkerGuestTarget) => WorkerGuestConnection;
    offlineVerifier?: OfflineCompletionVerifier;
    offlineTickIntervalMs?: number;
    offlineVerificationRetryMs?: number;
    decisionPauseTimeoutMs?: number;
    heartbeatFailureThreshold?: number;
  } = {},
): Promise<Harness> {
  const ctx = options.ctx ?? (await createTestContext());
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  const storageRoot = ctx.dir;
  const connection = options.connection ?? new FakeConnection();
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
    models: [{ id: "mock-cua", name: "Mock CUA" }],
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
      throw new Error("unexpected Guest observation in Worker runtime test");
    },
    desktop: async () => {
      throw new Error("unexpected Guest desktop call in Worker runtime test");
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
  const cuaBroker = {
    guestBaseUrl: () => "http://10.0.2.2:6720",
  } as CuaBrokerService;
  const outbox = new OutboxRepository(ctx.app.db);
  const archives = new WorkerArchiveRepository(ctx.app.db);
  const registry = new WorkerRegistryService(ctx.app.db, workers, archives, tasks, outbox);
  const guest = {
    heartbeat: async (vmId: string): Promise<GuestHeartbeat> => {
      if (options.guestHeartbeat) return options.guestHeartbeat(vmId);
      throw new Error("unexpected Guest heartbeat call in Worker runtime test");
    },
    observe: async () => ({
      desktop: { width: 64, height: 48, dpi: 96, scaleFactor: 1 },
      screenshot: {
        actionId: "resume-shot",
        width: 64,
        height: 48,
        capturedAt: new Date().toISOString(),
        dataBase64: PNG.toString("base64"),
      },
    }),
    desktop: async () => {
      throw new Error("unexpected Guest desktop call in Worker runtime test");
    },
  } as unknown as GuestService;
  const database = {
    layout: { archives: path.join(ctx.dir, "archives") },
  } as DatabaseService;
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
      connectorFactory: options.connectorFactory ?? (() => connection),
      tickIntervalMs: 300,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5000,
      ...(options.heartbeatFailureThreshold !== undefined
        ? { heartbeatFailureThreshold: options.heartbeatFailureThreshold }
        : {}),
      ...(options.offlineTickIntervalMs !== undefined
        ? { offlineTickIntervalMs: options.offlineTickIntervalMs }
        : {}),
      ...(options.decisionPauseTimeoutMs !== undefined
        ? { decisionPauseTimeoutMs: options.decisionPauseTimeoutMs }
        : {}),
      ...(options.offlineVerifier ? { offlineVerifier: options.offlineVerifier } : {}),
      ...(options.offlineVerificationRetryMs !== undefined
        ? { offlineVerificationRetryMs: options.offlineVerificationRetryMs }
        : {}),
      idleCheckIntervalMs: 1000,
      workerLifecyclePolicy: options.lifecyclePolicy ?? {
        autoArchiveEnabled: false,
        idleTimeoutMs: 60_000,
      },
      resumeContextRoot: path.join(ctx.dir, "archives", "resume-contexts"),
    },
    undefined,
    undefined,
    undefined,
    options.taskFiles,
    options.sshTargets as unknown as SshTargetRuntimeService | undefined,
    options.profiles,
    options.credentials,
    decisionRequests,
    handoffs,
    routerEvents,
  );
  await service.onModuleInit();
  return {
    ctx,
    service,
    tasks,
    leases,
    workers,
    tokens,
    providers,
    connection,
    storageRoot,
    archives,
    registry,
    outbox,
  };
}

async function waitFor(predicate: () => Promise<boolean> | boolean, label: string): Promise<void> {
  const deadline = Date.now() + 6000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function runtimeContext(harness: Harness): WorkerRuntimeContext {
  return (harness.service as unknown as { ctx: WorkerRuntimeContext }).ctx;
}

function activeOf(harness: Harness, workerId: string): ActiveWorker | undefined {
  return runtimeContext(harness).state.active.get(workerId);
}

function loggerOf(harness: Harness): {
  warn: (message: string) => void;
  error: (message: string) => void;
} {
  return (
    harness.service as unknown as {
      logger: { warn: (message: string) => void; error: (message: string) => void };
    }
  ).logger;
}

async function startOfflineTask(
  ctx: TestContext,
  harness: Harness,
  profile: { id: string },
  text = "[hold] Offline task",
): Promise<{ workerId: string; taskId: string }> {
  const created = await harness.service.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    agentProfileId: profile.id,
  });
  const prompted = await harness.service.prompt(created.worker.id, { text });
  await waitFor(
    async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
    "running offline task",
  );
  return { workerId: created.worker.id, taskId: prompted.taskId };
}

async function insertSshTargetConfig(ctx: TestContext, offlineBudgetMs: number): Promise<void> {
  const now = new Date().toISOString();
  await ctx.app.db
    .insertInto("ssh_target_configs")
    .values({
      vm_id: ctx.vmId,
      profile_id: null,
      host: "10.0.0.5",
      port: 22,
      username: "worker",
      default_workspace_path: null,
      remote_runtime_root: null,
      additional_allowed_roots_json: "[]",
      max_tool_calls: 100,
      max_duration_ms: 1_800_000,
      max_transfer_bytes: 100_000_000,
      offline_budget_ms: offlineBudgetMs,
      remote_worker_port: null,
      local_worker_port: null,
      remote_model_port: null,
      remote_workspace_port: null,
      installed_bundle_sha256: null,
      desired_state: "connected",
      last_connected_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
}

async function disconnectOffline(
  ctx: TestContext,
  harness: Harness,
  taskId: string,
): Promise<void> {
  await harness.outbox.append(
    "ssh.offline_disconnected",
    { targetId: ctx.vmId },
    new Date().toISOString(),
  );
  await waitFor(
    async () => (await harness.tasks.get(taskId))?.status === "disconnected",
    "disconnected offline task",
  );
}

let active: Harness | null = null;

afterEach(async () => {
  active?.service.onModuleDestroy();
  await active?.ctx.close();
  active = null;
});

describe("WorkerRuntimeService", () => {
  it("stages task files before prompting with Guest paths and image attachments", async () => {
    const stageAttachments = vi.fn(async (taskId: string) => ({
      outputDirectory: `/home/worker/workspace/.agent-in-box/tasks/${taskId}/outputs`,
      attachments: [
        {
          taskId,
          inboxFileId: "inbox-image",
          name: "input.png",
          mediaType: "application/octet-stream",
          sizeBytes: 4,
          sha256: "a".repeat(64),
          guestPath: `/home/worker/workspace/.agent-in-box/tasks/${taskId}/inputs/0.png`,
          createdAt: new Date().toISOString(),
        },
        {
          taskId,
          inboxFileId: "oversized-image",
          name: "large.png",
          mediaType: "application/octet-stream",
          sizeBytes: 20 * 1024 * 1024 + 1,
          sha256: "b".repeat(64),
          guestPath: `/home/worker/workspace/.agent-in-box/tasks/${taskId}/inputs/1.png`,
          createdAt: new Date().toISOString(),
        },
      ],
    }));
    const harness = await createHarness({
      taskFiles: { stageAttachments } as unknown as TaskFileService,
    });
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "Inspect the attachment",
    });
    await waitFor(() => harness.connection.prompts.length === 1, "attachment prompt");
    expect(stageAttachments).toHaveBeenCalledWith(prompted.taskId);
    expect(harness.connection.prompts[0]).toContain("input.png =>");
    expect(harness.connection.prompts[0]).toContain("large.png =>");
    expect(harness.connection.prompts[0]).toContain("/outputs");
    expect(harness.connection.promptImages[0]).toBeUndefined();
    // Images above Pi's 20 MiB limit stay regular Guest files instead of
    // failing the Worker turn as image inputs.
    expect(harness.connection.promptAttachments[0]).toEqual([
      `/home/worker/workspace/.agent-in-box/tasks/${prompted.taskId}/inputs/0.png`,
    ]);
  });

  it("starts its tick timer lazily and skips database work when no Worker is attached", async () => {
    const harness = await createHarness();
    active = harness;
    const runtime = harness.service as unknown as {
      tickTask: { snapshot: () => { active: boolean } };
      tick: () => Promise<void>;
    };
    expect(runtime.tickTask.snapshot().active).toBe(false);
    const listSpy = vi.spyOn(harness.workers, "listForTick");
    await runtime.tick();
    expect(listSpy).not.toHaveBeenCalled();
    expect(runtime.tickTask.snapshot().active).toBe(false);

    await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    expect(runtime.tickTask.snapshot().active).toBe(true);
    await runtime.tick();
    expect(listSpy).toHaveBeenCalled();
  });

  it("creates a Worker, runs a task turn and persists trace, message and blocked status", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    expect(created.runtime.connected).toBe(true);
    expect(created.worker.providerId).toBe("mock");
    expect(created.worker.modelId).toBe("mock-cua");
    expect(harness.connection.specs[0]?.mcpEnabled).toBe(false);

    const prompted = await harness.service.prompt(created.worker.id, {
      text: "Open the file manager",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "blocked",
      "blocked task",
    );
    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({ status: "blocked", errorCode: "awaiting_verification" });
    expect(harness.connection.prompts).toHaveLength(1);
    expect(harness.connection.prompts[0]).toContain("Open the file manager");
    expect(harness.connection.prompts[0]).toContain("vm_task_complete");

    const detail = await harness.tasks.detail(prompted.taskId);
    expect(detail.events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "task.created",
        "task.status_changed",
        "worker.turn_started",
        "worker.tool_started",
        "worker.tool_finished",
        "worker.turn_finished",
      ]),
    );
    const messages = await harness.service.messages(created.worker.id);
    expect(messages.map((message) => `${message.role}:${message.content}`)).toEqual([
      "user:Open the file manager",
      "assistant:working",
    ]);
    await expect(harness.leases.getActive(harness.ctx.vmId)).resolves.toBeUndefined();
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker).toMatchObject({ status: "idle", currentTaskId: null });
    const tokenRows = await harness.ctx.app.db.selectFrom("model_tokens").selectAll().execute();
    expect(tokenRows).toHaveLength(1);
    expect(tokenRows[0]).toMatchObject({ session_id: "fake-session", task_id: null });
    const cuaRows = await harness.ctx.app.db.selectFrom("cua_tokens").selectAll().execute();
    expect(cuaRows).toHaveLength(1);
    expect(cuaRows[0]).toMatchObject({ session_id: "fake-session", task_id: null });
    expect(harness.connection.specs[0]?.computerUse).toMatchObject({
      baseUrl: "http://10.0.2.2:6720",
    });
    expect(harness.connection.specs[0]?.computerUse?.token).toBeTruthy();
    expect(harness.connection.specs[0]?.computerUse?.token).not.toBe(
      (tokenRows[0] as { token_hash?: string })?.token_hash,
    );
    const execution = await harness.ctx.app.db
      .selectFrom("task_execution_state")
      .selectAll()
      .where("task_id", "=", prompted.taskId)
      .executeTakeFirst();
    expect(execution).toMatchObject({ worker_id: created.worker.id, requires_observation: 1 });
  });

  it("batches VM and queue prechecks for idle Workers on the same VM", async () => {
    const harness = await createHarness();
    active = harness;
    await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      forceNew: true,
    });
    const runtime = harness.service as unknown as {
      tickTask: { stop: () => void };
      ticking: boolean;
      tick: () => Promise<void>;
    };
    runtime.tickTask.stop();
    await waitFor(() => !runtime.ticking, "initial worker ticks");

    const claimIdle = vi.spyOn(harness.workers, "claimIdle");
    const executor = harness.ctx.app.db.getExecutor() as unknown as {
      executeQuery: (...args: unknown[]) => Promise<unknown>;
    };
    const querySpy = vi.spyOn(executor, "executeQuery");
    querySpy.mockClear();
    await runtime.tick();

    const sql = querySpy.mock.calls.map(([query]) => (query as { sql: string }).sql);
    expect(
      sql.filter(
        (statement) => statement.includes('from "vm_instances"') && statement.includes('"id" in'),
      ),
    ).toHaveLength(1);
    expect(
      sql.filter(
        (statement) => statement.includes('from "tasks"') && statement.includes('group by "vm_id"'),
      ),
    ).toHaveLength(1);
    expect(
      sql.some(
        (statement) =>
          statement.includes('from "vm_instances"') && statement.includes('where "id" = ?'),
      ),
    ).toBe(false);
    expect(claimIdle).not.toHaveBeenCalled();
  });

  it("does not write the Worker row while the VM queue is empty", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const claimIdle = vi.spyOn(harness.workers, "claimIdle");
    const releaseClaim = vi.spyOn(harness.workers, "releaseClaim");
    // Several ticks at 300ms: an idle Worker with nothing queued must stay
    // completely read-only.
    await delay(800);
    expect(claimIdle).not.toHaveBeenCalled();
    expect(releaseClaim).not.toHaveBeenCalled();

    // The read-only gate must not block a real claim: prompt() enqueues a task
    // and claims it through the same path.
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "queued after the gate",
    });
    await waitFor(
      async () =>
        (await harness.workers.getWorker(created.worker.id))?.currentTaskId === prompted.taskId,
      "worker claim",
    );
    expect(claimIdle).toHaveBeenCalled();
  }, 20_000);

  it("reuses the task and the user message when a prompt idempotency key is retried", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const first = await harness.service.prompt(
      created.worker.id,
      { text: "只发送一次" },
      "retry-key-1",
    );
    await waitFor(
      async () => (await harness.workers.getWorker(created.worker.id))?.status === "idle",
      "idle worker",
    );
    const second = await harness.service.prompt(
      created.worker.id,
      { text: "只发送一次" },
      "retry-key-1",
    );

    expect(second.taskId).toBe(first.taskId);
    const users = (await harness.service.messages(created.worker.id)).filter(
      (message) => message.role === "user",
    );
    expect(users.map((message) => message.content)).toEqual(["只发送一次"]);
    const tasks = await harness.ctx.app.db.selectFrom("tasks").select("id").execute();
    expect(tasks).toHaveLength(1);
  });

  it("backfills the missing user message when the task exists but the message write was lost", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    // Simulates a crash after task creation but before the message was written:
    // the same idempotency key is retried through prompt().
    await harness.tasks.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      originConversationId: created.worker.conversationId,
      objective: "补写消息",
      idempotencyKey: `worker:${created.worker.id}:crash-key`,
    });
    const prompted = await harness.service.prompt(
      created.worker.id,
      { text: "补写消息" },
      "crash-key",
    );
    await waitFor(
      async () =>
        (await harness.service.messages(created.worker.id)).some(
          (message) => message.role === "user",
        ),
      "backfilled user message",
    );
    const users = (await harness.service.messages(created.worker.id)).filter(
      (message) => message.role === "user",
    );
    expect(users.map((message) => message.content)).toEqual(["补写消息"]);
    const task = await harness.tasks.get(prompted.taskId);
    expect(task?.objective).toBe("补写消息");
  });

  it("renews the execution lease while tool events keep the RPC heartbeat fresh", async () => {
    // A busy turn emits tool/text events continuously. Those events refresh the
    // RPC heartbeat timestamp, but must not starve the 30s execution lease.
    const harness = await createHarness({ heartbeatIntervalMs: 60_000 });
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, { text: "[hold]" });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    const lease = await harness.leases.getActive(harness.ctx.vmId);
    expect(lease).toBeTruthy();
    const runtime = (
      harness.service as unknown as {
        active: Map<string, { lastHeartbeatAt: number; lastLeaseRenewAt: number }>;
      }
    ).active.get(created.worker.id);
    expect(runtime).toBeTruthy();
    // Simulate continuous events and a renewal that is already due.
    runtime!.lastHeartbeatAt = Date.now();
    runtime!.lastLeaseRenewAt = Date.now() - 11_000;
    await waitFor(async () => {
      const current = await harness.leases.getActive(harness.ctx.vmId);
      return Boolean(current && current.expiresAt > lease!.expiresAt);
    }, "renewed lease");
    await harness.service.abort(created.worker.id, "test cleanup");
  });

  it("closes a Worker session when prompt acceptance is unknown", async () => {
    const connection = new FakeConnection();
    connection.promptError = new Error("response lost after prompt acceptance");
    const harness = await createHarness({ connection });
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "Task whose prompt response is lost",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "failed",
      "failed task after unknown prompt result",
    );
    expect(connection.closeCalls).toBe(1);
    expect((await harness.workers.getWorker(created.worker.id))?.status).toBe("failed");
    const promptCount = connection.prompts.length;
    await expect(
      harness.service.prompt(created.worker.id, { text: "must not reuse the old session" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(connection.prompts).toHaveLength(promptCount);
  });

  it("steers a running turn, maps Abort to a stopped task and releases the lease", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Long desktop task",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    await expect(
      harness.service.steer(created.worker.id, { text: "Use the terminal" }),
    ).resolves.toMatchObject({
      disposition: "queued",
      taskId: prompted.taskId,
    });
    const before = await harness.tasks.detail(prompted.taskId);
    expect(before.events.map((event) => event.type)).toContain("worker.steer");

    const aborted = await harness.service.abort(created.worker.id, "用户中止");
    expect(aborted.worker.status).toBe("idle");
    expect(harness.connection.abortCalls).toBe(1);
    expect(harness.connection.closeCalls).toBe(0);
    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({ status: "blocked", errorCode: "worker_aborted" });
    await expect(harness.leases.getActive(harness.ctx.vmId)).resolves.toBeUndefined();
    const messages = await harness.service.messages(created.worker.id);
    expect(messages.at(-1)?.content).toBe("working");
  });

  it("fails and closes the Worker session when the abort RPC cannot be confirmed", async () => {
    const connection = new FakeConnection();
    const harness = await createHarness({ connection });
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Unconfirmed abort",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    connection.abortError = new Error("abort timed out");
    const aborted = await harness.service.abort(created.worker.id, "用户中止");
    expect(aborted.worker.status).toBe("failed");
    expect(connection.closeCalls).toBe(1);
    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({ status: "blocked", errorCode: "worker_aborted" });
  });

  it("maps an externally cancelled task to an RPC Abort without overwriting the cancelled state", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Another long task",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    await harness.tasks.cancel(prompted.taskId, "用户取消");
    await waitFor(() => harness.connection.abortCalls === 1, "worker abort");
    const task = await harness.tasks.get(prompted.taskId);
    expect(task?.status).toBe("cancelled");
    await expect(harness.leases.getActive(harness.ctx.vmId)).resolves.toBeUndefined();
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.status).toBe("idle");
  });

  it("stops the Worker turn and releases the lease when a task waits for human verification", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Human verification task",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    const record = await harness.tasks.beginHumanVerification({
      taskId: prompted.taskId,
      workerId: created.worker.id,
      vmId: harness.ctx.vmId,
      executionAttempt: (await harness.tasks.get(prompted.taskId))!.attemptCount,
      reason: "屏幕出现登录二维码，需要用户手机扫码",
      screenshotId: "observation-test",
    });
    expect(record.status).toBe("pending");
    await waitFor(() => harness.connection.abortCalls === 1, "worker abort");
    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({
      status: "waiting_human",
      errorCode: "human_verification_required",
    });
    await expect(harness.leases.getActive(harness.ctx.vmId)).resolves.toBeUndefined();
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.status).toBe("idle");
  });

  it("fails the task and revokes the broker token on RPC disconnect", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Disconnect task",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    harness.connection.emit({ type: "session_failed", message: "Pi process crashed" });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "failed",
      "failed task",
    );
    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({ status: "failed", errorCode: "worker_rpc_failed" });
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker).toMatchObject({ status: "failed", lastErrorCode: "worker_rpc_failed" });
    expect(worker?.agentSessionRef).toContain("fake-session");
    const tokenRows = await harness.ctx.app.db
      .selectFrom("model_tokens")
      .selectAll()
      .where("worker_id", "=", created.worker.id)
      .execute();
    expect(tokenRows.every((row) => row.revoked_at !== null)).toBe(true);
    await expect(harness.leases.getActive(harness.ctx.vmId)).resolves.toBeUndefined();
  });

  it("blocks the task instead of replaying actions when the VM stops", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] VM stop task",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "stopped" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "blocked",
      "blocked task",
    );
    expect((await harness.tasks.get(prompted.taskId))?.errorCode).toBe("worker_vm_stopped");
    expect((await harness.workers.getWorker(created.worker.id))?.status).toBe("failed");
    await expect(harness.leases.getActive(harness.ctx.vmId)).resolves.toBeUndefined();
    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "running" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    const requeued = await harness.tasks.requeue(prompted.taskId);
    expect(requeued.status).toBe("queued");
  });

  it("reconciles a control-plane restart without losing the Worker binding and can resume", async () => {
    const harness = await createHarness();
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Restart task",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    harness.service.onModuleDestroy();

    await harness.ctx.app.db
      .updateTable("projects")
      .set({ agent_config_json: JSON.stringify({ mcpEnabled: true }) })
      .where("id", "=", harness.ctx.projectId)
      .execute();
    const restarted = await createHarness({ connection: harness.connection, ctx: harness.ctx });
    active = restarted;
    const resumed = await restarted.service.resume(created.worker.id);
    expect(resumed.worker.runtime.connected).toBe(true);
    expect(resumed.restoreMode).toBe("native");
    expect(resumed.context.screenshot?.sha256 ?? "").toHaveLength(64);
    expect(restarted.connection.resumeCalls).toEqual(["/guest/sessions/fake-session.jsonl"]);
    expect(restarted.connection.specs.at(-1)?.mcpEnabled).toBe(true);
    await waitFor(
      async () => (await restarted.service.get(created.worker.id)).worker.status === "idle",
      "resumed worker idle",
    );

    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({ status: "failed", errorCode: "worker_runtime_restarted" });
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.agentSessionRef).toContain("resumed-session");
  });

  it("archives an idle Worker into the registry without stopping the VM", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const runtime = harness.service as unknown as {
      active: Map<string, unknown>;
      lastTouchAt: Map<string, number>;
      touchWorker: (workerId: string, force?: boolean) => Promise<void>;
    };
    await runtime.touchWorker(created.worker.id, true);
    expect(runtime.lastTouchAt.has(created.worker.id)).toBe(true);
    const archived = await harness.service.archive(created.worker.id);
    expect(archived.worker.status).toBe("archived");
    expect(archived.worker.archivedAt).toBeTruthy();
    expect(harness.connection.archiveCalls).toBe(1);
    expect(runtime.active.has(created.worker.id)).toBe(false);
    expect(runtime.lastTouchAt.has(created.worker.id)).toBe(false);
    expect(harness.connection.closeCalls).toBe(0);

    const records = await harness.archives.listForWorker(created.worker.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ source: "manual", status: "available" });
    expect(records[0]?.summary).toContain("archived");
    await expect(harness.registry.activeRoster(harness.ctx.projectId)).resolves.toMatchObject({
      workers: [],
    });
    const search = await harness.registry.searchArchives({ query: "archived" });
    expect(search.items.map((item) => item.id)).toContain(records[0]?.id);

    const vm = await harness.ctx.app.db
      .selectFrom("vm_instances")
      .select("power_state")
      .where("id", "=", harness.ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(vm.power_state).toBe("running");
    const tokens = await harness.ctx.app.db.selectFrom("model_tokens").selectAll().execute();
    expect(tokens.every((token) => token.revoked_at !== null)).toBe(true);
  });

  it("detaches the stopped session when archive is aborted after the RPC succeeds", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    const controller = new AbortController();
    harness.connection.afterArchive = () => controller.abort();
    const runtime = harness.service as unknown as { active: Map<string, unknown> };

    await expect(
      harness.service.archive(created.worker.id, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(runtime.active.has(created.worker.id)).toBe(false);
    expect(harness.connection.closeCalls).toBe(0);
    await expect(harness.workers.getWorker(created.worker.id)).resolves.toMatchObject({
      status: "failed",
      lastErrorCode: "worker_archive_persist_failed",
    });
  });

  it("auto-archives an idle Worker after the configured timeout", async () => {
    const harness = await createHarness({
      lifecyclePolicy: { autoArchiveEnabled: true, idleTimeoutMs: 1 },
    });
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await waitFor(
      async () => (await harness.workers.getWorker(created.worker.id))?.status === "archived",
      "idle worker auto archive",
    );
    expect(harness.connection.archiveCalls).toBe(1);
    const records = await harness.archives.listForWorker(created.worker.id);
    expect(records[0]).toMatchObject({ source: "auto" });
  }, 10_000);

  it("does not auto-archive a Worker with queued follow-up input", async () => {
    const harness = await createHarness({
      lifecyclePolicy: { autoArchiveEnabled: true, idleTimeoutMs: 1 },
    });
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await harness.service.followUp(created.worker.id, { text: "do this next" });
    await delay(1800);
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.status).toBe("idle");
    expect(harness.connection.archiveCalls).toBe(0);
    const inputs = await harness.ctx.app.db
      .selectFrom("worker_inputs")
      .selectAll()
      .where("worker_id", "=", created.worker.id)
      .execute();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.status).toBe("pending");
  }, 10_000);

  it("falls back to a labelled summary restore when native resume fails", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await harness.service.archive(created.worker.id);
    const catalog = new CatalogRepository(harness.ctx.app.db);
    const other = await catalog.createProject({ name: "Shared VM neighbour" });
    await catalog.bindVm({
      projectId: other.id,
      vmId: harness.ctx.vmId,
      guestWorkspacePath: "/home/worker/neighbour",
      isPrimary: true,
    });
    await harness.ctx.app.db
      .insertInto("project_activities")
      .values({
        project_id: other.id,
        type: "task.status_changed",
        payload_json: "{}",
        created_at: new Date(Date.now() + 5_000).toISOString(),
      })
      .execute();
    harness.connection.resumeError = new Error(
      "Incompatible Worker Engine/Session version 1.5.1/1",
    );
    const startsBefore = harness.connection.startSessionCalls;
    const resumed = await harness.service.resume(created.worker.id, { mode: "auto" });
    expect(resumed.restoreMode).toBe("summary");
    expect(resumed.notice).toContain("原生会话恢复失败");
    expect(resumed.context.environment.sharedVm).toBe(true);
    expect(resumed.context.environment.sharedProjects.map((project) => project.name)).toEqual([
      "Shared VM neighbour",
    ]);
    expect(resumed.context.environment.changesSinceArchive.join("\n")).toContain(
      "Shared VM neighbour",
    );
    expect(harness.connection.startSessionCalls).toBe(startsBefore + 1);
    expect(harness.connection.specs.at(-1)?.systemPrompt).toContain(
      "Archived Worker session summary",
    );
    await waitFor(
      async () => (await harness.service.get(created.worker.id)).worker.status === "idle",
      "summary-restored worker idle",
    );
  }, 10_000);

  it("creates and resumes a server-edition Worker with filesystem/shell capabilities and a completion-only CUA channel", async () => {
    const harness = await createHarness();
    active = harness;
    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "running", edition: "server" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    await harness.providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [
        { id: "mock-cua", name: "Mock CUA" },
        { id: "mock-text", name: "Mock Text", input: ["text"] },
      ],
      enabled: true,
    });

    // A text-only model is valid for a headless Worker.
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-text",
    });
    expect(created.worker.capabilitySet).toEqual(["filesystem", "shell"]);
    const createSpec = harness.connection.specs.at(-1);
    expect(createSpec?.capabilities).toEqual(["filesystem", "shell"]);
    expect(createSpec?.modelBroker?.input).toEqual(["text"]);
    expect(createSpec?.computerUse).toMatchObject({
      baseUrl: expect.any(String),
      token: expect.any(String),
      completionOnly: true,
    });
    expect(createSpec?.systemPrompt).toContain("server edition guest");
    expect(createSpec?.systemPrompt).toContain("filesystem and shell");
    expect(createSpec?.systemPrompt).toContain("vm_task_complete");
    expect(createSpec?.systemPrompt).not.toContain("vm_screenshot");
    expect(createSpec?.systemPrompt).not.toContain("vm_request_human_verification");
    expect(createSpec?.systemPrompt).not.toContain("Computer Use tools when");
    const createCuaToken = await runtimeContext(harness).cuaTokens.findForWorker(created.worker.id);
    expect(createCuaToken).not.toBeNull();
    expect(createCuaToken?.audience).toBe("cua");

    await harness.service.archive(created.worker.id);
    const resumed = await harness.service.resume(created.worker.id, { mode: "auto" });
    expect(resumed.restoreMode).toBe("native");
    expect(resumed.context.screenshot).toBeNull();
    const resumeSpec = harness.connection.specs.at(-1);
    expect(resumeSpec?.capabilities).toEqual(["filesystem", "shell"]);
    expect(resumeSpec?.computerUse).toMatchObject({
      baseUrl: expect.any(String),
      token: expect.any(String),
      completionOnly: true,
    });
    expect(resumeSpec?.systemPrompt).toContain("server edition guest");
    expect(resumeSpec?.systemPrompt).toContain("filesystem and shell");
    expect(resumeSpec?.systemPrompt).toContain("vm_task_complete");
    expect(resumeSpec?.systemPrompt).not.toContain("vm_screenshot");
    expect(resumeSpec?.systemPrompt).not.toContain("vm_request_human_verification");
    expect(resumeSpec?.systemPrompt).not.toContain("Computer Use tools when");
    const brief = harness.connection.prompts.at(-1) ?? "";
    expect(brief).toContain("server-edition VM without a desktop");
    expect(brief).not.toContain("vm_screenshot");
    expect(await runtimeContext(harness).cuaTokens.findForWorker(created.worker.id)).not.toBeNull();
    await waitFor(
      async () => (await harness.service.get(created.worker.id)).worker.status === "idle",
      "resumed headless worker idle",
    );
  }, 10_000);

  it("passes model metadata and token limits to modelBroker on create and resume", async () => {
    const harness = await createHarness();
    active = harness;
    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "running", edition: "server" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    await harness.providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [
        {
          id: "mock-limits",
          name: "Mock Limits",
          reasoning: true,
          input: ["text"],
          contextWindow: 200_000,
          maxTokens: 16_384,
        },
        { id: "mock-legacy" },
      ],
      enabled: true,
    });
    const legacy = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-legacy",
    });
    const legacyBroker = harness.connection.specs.at(-1)?.modelBroker;
    expect(legacyBroker).toMatchObject({
      model: "mock-legacy",
      input: ["text", "image"],
      reasoning: false,
    });
    expect(legacyBroker).not.toHaveProperty("name");
    expect(legacyBroker).not.toHaveProperty("contextWindow");
    expect(legacyBroker).not.toHaveProperty("maxTokens");
    await harness.service.archive(legacy.worker.id);

    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-limits",
      forceNew: true,
    });
    const createBroker = harness.connection.specs.at(-1)?.modelBroker;
    expect(createBroker).toMatchObject({
      model: "mock-limits",
      name: "Mock Limits",
      reasoning: true,
      input: ["text"],
      contextWindow: 200_000,
      maxTokens: 16_384,
    });

    await harness.service.archive(created.worker.id);
    await harness.service.resume(created.worker.id, { mode: "auto" });
    const resumeBroker = harness.connection.specs.at(-1)?.modelBroker;
    expect(resumeBroker).toMatchObject({
      model: "mock-limits",
      name: "Mock Limits",
      reasoning: true,
      input: ["text"],
      contextWindow: 200_000,
      maxTokens: 16_384,
    });
  }, 15_000);

  it("allows a server-edition Worker to switch to a text-only model", async () => {
    const harness = await createHarness();
    active = harness;
    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "running", edition: "server" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    await harness.providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [
        { id: "mock-cua", name: "Mock CUA" },
        { id: "mock-text", name: "Mock Text", input: ["text"] },
      ],
      enabled: true,
    });
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-cua",
    });
    expect(created.worker.modelId).toBe("mock-cua");

    const switched = await harness.service.switchModel(created.worker.id, {
      providerId: "mock",
      model: "mock-text",
    });
    expect(switched.worker.id).not.toBe(created.worker.id);
    expect(switched.worker.modelId).toBe("mock-text");
    expect(harness.connection.archiveCalls).toBe(1);
    expect((await harness.service.get(created.worker.id)).worker.status).toBe("archived");
    expect((await harness.service.get(switched.worker.id)).worker.status).toBe("idle");
  }, 10_000);

  it("still rejects switching a desktop Worker to a text-only model", async () => {
    const harness = await createHarness();
    active = harness;
    await harness.providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [
        { id: "mock-cua", name: "Mock CUA" },
        { id: "mock-text", name: "Mock Text", input: ["text"] },
      ],
      enabled: true,
    });
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-cua",
    });

    await expect(
      harness.service.switchModel(created.worker.id, {
        providerId: "mock",
        model: "mock-text",
      }),
    ).rejects.toThrow(/多模态/);
    expect(harness.connection.archiveCalls).toBe(0);
    expect((await harness.service.get(created.worker.id)).worker.status).toBe("idle");
  }, 10_000);

  it("creates a new Worker from an archive summary with a fresh environment observation", async () => {
    const harness = await createHarness();
    active = harness;
    const source = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await harness.service.archive(source.worker.id);
    const archive = (await harness.archives.listForWorker(source.worker.id))[0]!;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      restoreArchiveId: archive.id,
    });
    expect(created.worker.id).not.toBe(source.worker.id);
    expect(created.runtime.restoreMode).toBe("summary");
    expect(harness.connection.specs.at(-1)?.systemPrompt).toContain(
      "Archived Worker session summary",
    );
    const contexts = await harness.ctx.app.db
      .selectFrom("worker_resume_contexts")
      .selectAll()
      .where("worker_id", "=", created.worker.id)
      .execute();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({ restore_mode: "summary" });
  }, 10_000);
});

describe("WorkerRuntimeService agent profiles", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;

  function profileService(ctx: TestContext): AgentProfileService {
    return new AgentProfileService(
      new AgentProfileRepository(ctx.app.db),
      new ModelProviderService(ctx.app.db),
    );
  }

  async function setup(
    options: {
      connection?: FakeConnection;
      guestHeartbeat?: (vmId: string) => Promise<GuestHeartbeat>;
      withProfiles?: boolean;
    } = {},
  ): Promise<{
    ctx: TestContext;
    profiles: AgentProfileService;
    harness: Harness;
  }> {
    const ctx = await createTestContext();
    const profiles = profileService(ctx);
    const harness = await createHarness({
      ctx,
      ...(options.connection ? { connection: options.connection } : {}),
      ...(options.guestHeartbeat ? { guestHeartbeat: options.guestHeartbeat } : {}),
      ...(options.withProfiles === false ? {} : { profiles }),
    });
    active = harness;
    return { ctx, profiles, harness };
  }

  function heartbeat(memory?: {
    totalBytes: number;
    availableBytes: number;
    source: "proc_meminfo" | "global_memory_status" | "unavailable";
  }): GuestHeartbeat {
    return {
      status: "ok",
      protocolVersion: "0.1.0",
      agentVersion: "test",
      now: new Date().toISOString(),
      uptimeSeconds: 1,
      compatible: true,
      desktopAvailable: true,
      ...(memory ? { memory } : {}),
    };
  }

  it("creates a Worker from the default profile, persists the profile and keeps Pi", async () => {
    const { ctx, harness } = await setup();
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
    });
    expect(created.worker.engineType).toBe("pi-rpc");
    expect(created.worker.engineVersion).toBe("1.5.1");
    expect(created.worker.agentProfileId).toBe("pi-default");
    const row = await ctx.app.db
      .selectFrom("workers")
      .select(["agent_profile_id", "engine_type", "engine_version"])
      .where("id", "=", created.worker.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      agent_profile_id: "pi-default",
      engine_type: "pi-rpc",
      engine_version: "1.5.1",
    });
  });

  it("refuses a non-Pi profile when the target only advertises pi-rpc", async () => {
    const { ctx, profiles, harness } = await setup();
    const profile = await profiles.create({
      name: "Codex 档案",
      engineType: "codex",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("目标未安装该 agent 引擎：codex（可用：pi-rpc）"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses a Claude Code profile outside a direct cloud-offline session", async () => {
    const { ctx, profiles, harness } = await setup();
    const profile = await profiles.create({
      name: "Claude Code 档案",
      engineType: "claude-code",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("Claude Code 引擎目前只支持直连（云端离线）会话"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("uses the advertised engine entry versions when the target supports the profile engine", async () => {
    const connection = new FakeConnection("fake-session", "1.5.1", "1", [
      { engineType: "pi-rpc", engineVersion: "1.5.1", sessionVersion: "1" },
      { engineType: "codex", engineVersion: "2.3.4", sessionVersion: "7" },
    ]);
    const { ctx, profiles, harness } = await setup({ connection });
    const profile = await profiles.create({
      name: "Codex 档案",
      engineType: "codex",
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(created.worker.engineType).toBe("codex");
    expect(created.worker.engineVersion).toBe("2.3.4");
    expect(created.worker.agentProfileId).toBe(profile.id);
    expect(connection.specs[0]).toMatchObject({
      engineType: "codex",
      engineVersion: "2.3.4",
      sessionVersion: "7",
    });
    const row = await ctx.app.db
      .selectFrom("workers")
      .select(["engine_type", "engine_version", "agent_profile_id"])
      .where("id", "=", created.worker.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      engine_type: "codex",
      engine_version: "2.3.4",
      agent_profile_id: profile.id,
    });
  });

  it("refuses a pi-rpc engine entry with a stale version", async () => {
    const connection = new FakeConnection("fake-session", "1.5.1", "1", [
      { engineType: "pi-rpc", engineVersion: "1.4.0", sessionVersion: "1" },
    ]);
    const { ctx, harness } = await setup({ connection });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Worker 版本不兼容：要求 Pi 1.5.1 / Session 1，Guest 为 1.4.0 / 1",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("accepts a pi-rpc engine entry pinned to the current Pi versions", async () => {
    const connection = new FakeConnection("fake-session", "1.5.1", "1", [
      { engineType: "pi-rpc", engineVersion: "1.5.1", sessionVersion: "1" },
    ]);
    const { ctx, harness } = await setup({ connection });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
    });
    expect(created.worker.engineType).toBe("pi-rpc");
    expect(created.worker.engineVersion).toBe("1.5.1");
    expect(connection.specs[0]).toMatchObject({
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      sessionVersion: "1",
    });
  });

  it("refuses a disabled agent profile", async () => {
    const { ctx, profiles, harness } = await setup();
    const profile = await profiles.create({
      name: "停用档案",
      engineType: "pi-rpc",
      enabled: false,
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "该 agent 档案已停用：停用档案",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses profiles that enable only one offline mode", async () => {
    const { ctx, profiles, harness } = await setup();
    const direct = await profiles.create({
      name: "直连档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "direct",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: direct.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "云端离线模式需要同时开启直连凭据与原生工具",
    });
    const native = await profiles.create({
      name: "原生工具档案",
      engineType: "pi-rpc",
      toolPolicy: "native",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: native.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "云端离线模式需要同时开启直连凭据与原生工具",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("lets an explicit provider and model override the profile", async () => {
    const { ctx, profiles, harness } = await setup();
    await harness.providers.upsert("alt", {
      baseUrl: "https://alt.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "alt",
      models: [{ id: "alt-model", name: "Alt Model" }],
      enabled: true,
    });
    const profile = await profiles.create({
      name: "自定义模型档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
      providerId: "alt",
      model: "alt-model",
    });
    expect(created.worker.providerId).toBe("alt");
    expect(created.worker.modelId).toBe("alt-model");
    expect(connectionSpec(harness)).toMatchObject({ provider: "alt", model: "alt-model" });
  });

  it("refuses to start when the target reports too little free memory", async () => {
    const { ctx, profiles, harness } = await setup({
      guestHeartbeat: async () =>
        heartbeat({ totalBytes: 4 * GiB, availableBytes: 512 * MiB, source: "proc_meminfo" }),
    });
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: 256 * MiB })
      .where("id", "=", ctx.vmId)
      .execute();
    const profile = await profiles.create({
      name: "重型档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 1 * GiB,
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("目标可用内存不足"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("allows creation when memory telemetry is absent", async () => {
    const { ctx, profiles, harness } = await setup({
      guestHeartbeat: async () => heartbeat(),
    });
    const profile = await profiles.create({
      name: "普通档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 1 * GiB,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(created.worker.agentProfileId).toBe(profile.id);
  });

  it("allows creation when Guest memory telemetry is unavailable", async () => {
    const { ctx, profiles, harness } = await setup({
      guestHeartbeat: async () =>
        heartbeat({ totalBytes: 0, availableBytes: 0, source: "unavailable" }),
    });
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: 256 * MiB })
      .where("id", "=", ctx.vmId)
      .execute();
    const profile = await profiles.create({
      name: "普通档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 1 * GiB,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(created.worker.agentProfileId).toBe(profile.id);
  });

  it("allows creation when the target has enough usable memory", async () => {
    const { ctx, profiles, harness } = await setup({
      guestHeartbeat: async () =>
        heartbeat({ totalBytes: 8 * GiB, availableBytes: 4 * GiB, source: "proc_meminfo" }),
    });
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: 512 * MiB })
      .where("id", "=", ctx.vmId)
      .execute();
    const profile = await profiles.create({
      name: "普通档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 1 * GiB,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(created.worker.agentProfileId).toBe(profile.id);
  });

  it("treats a heartbeat failure as absent telemetry", async () => {
    const { ctx, profiles, harness } = await setup({
      guestHeartbeat: async () => {
        throw new Error("guest unreachable");
      },
    });
    const profile = await profiles.create({
      name: "普通档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 1 * GiB,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(created.worker.agentProfileId).toBe(profile.id);
  });
});

describe("WorkerRuntimeService cloud-offline mode", () => {
  type ExecResult = { code: number; stdout: string; stderr: string };
  type PreflightOverrides = Partial<
    Record<"uid" | "groups" | "sudo" | "dir" | "write" | "outside", ExecResult>
  >;
  const OFFLINE_FEATURES = ["workspace_broker", "model_proxy", "journal", "local_sink"];
  const OFFLINE_CAPS = ["remote_workspace", "shell", "filesystem", "offline"];
  const SECRET = "sk-offline-secret-123";

  function preflightExec(overrides: PreflightOverrides = {}): (command: string) => ExecResult {
    return (command) => {
      if (command === "id -u") return overrides.uid ?? { code: 0, stdout: "1000\n", stderr: "" };
      if (command === "id -nG") {
        return overrides.groups ?? { code: 0, stdout: "users\n", stderr: "" };
      }
      if (command === "sudo -n true") {
        return overrides.sudo ?? { code: 1, stdout: "", stderr: "password required\n" };
      }
      if (command.startsWith("test -d ")) {
        return overrides.dir ?? { code: 0, stdout: "", stderr: "" };
      }
      if (command.startsWith("test -w ")) {
        return overrides.write ?? { code: 0, stdout: "", stderr: "" };
      }
      if (command.startsWith("for p in ")) {
        return overrides.outside ?? { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected preflight command: ${command}`);
    };
  }

  function makeBridge(
    execImpl: (command: string) => ExecResult | Promise<ExecResult>,
    options: { exec?: boolean; offlineBudgetMs?: number } = {},
  ): { bridge: WorkerSshBridge; commands: string[] } {
    const commands: string[] = [];
    const bridge: WorkerSshBridge = {
      ensureRunning: async () => undefined,
      getWorkerBridgeInfo: async () => ({
        localWorkerPort: 19_001,
        storageRoot: "/tmp/ssh-target",
        tokenFile: "/tmp/ssh-target/worker-rpc.token",
        modelBrokerBaseUrl: "http://127.0.0.1:17001",
        workspaceBrokerBaseUrl: "http://127.0.0.1:17002",
        shellPath: "/bin/bash",
        offlineBudgetMs: options.offlineBudgetMs ?? 3_600_000,
      }),
    };
    if (options.exec !== false) {
      bridge.exec = async (_targetId, command) => {
        commands.push(command);
        return execImpl(command);
      };
    }
    return { bridge, commands };
  }

  async function setupSsh(
    options: {
      exec?: (command: string) => ExecResult | Promise<ExecResult>;
      execEnabled?: boolean;
      features?: string[];
      credentials?: ModelCredentialProvider | null;
      credentialRef?: string;
      providerBaseUrl?: string;
      connection?: FakeConnection;
      connectorFactory?: (target: WorkerGuestTarget) => WorkerGuestConnection;
      offlineVerifier?: OfflineCompletionVerifier;
      offlineTickIntervalMs?: number;
      offlineVerificationRetryMs?: number;
      decisionPauseTimeoutMs?: number;
      heartbeatIntervalMs?: number;
      heartbeatFailureThreshold?: number;
    } = {},
  ) {
    const ctx = await createTestContext();
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ target_kind: "ssh" })
      .where("id", "=", ctx.vmId)
      .execute();
    const profiles = new AgentProfileService(
      new AgentProfileRepository(ctx.app.db),
      new ModelProviderService(ctx.app.db),
    );
    const connection = options.connection ?? new FakeConnection();
    connection.features = options.features ?? OFFLINE_FEATURES;
    const credentials =
      options.credentials === undefined ? { getSecret: async () => SECRET } : options.credentials;
    const { bridge, commands } = makeBridge(options.exec ?? preflightExec(), {
      exec: options.execEnabled !== false,
    });
    const harness = await createHarness({
      ctx,
      connection,
      profiles,
      sshTargets: bridge,
      ...(credentials ? { credentials } : {}),
      ...(options.connectorFactory ? { connectorFactory: options.connectorFactory } : {}),
      ...(options.offlineVerifier ? { offlineVerifier: options.offlineVerifier } : {}),
      ...(options.offlineTickIntervalMs !== undefined
        ? { offlineTickIntervalMs: options.offlineTickIntervalMs }
        : {}),
      ...(options.decisionPauseTimeoutMs !== undefined
        ? { decisionPauseTimeoutMs: options.decisionPauseTimeoutMs }
        : {}),
      ...(options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
        : {}),
      ...(options.heartbeatFailureThreshold !== undefined
        ? { heartbeatFailureThreshold: options.heartbeatFailureThreshold }
        : {}),
      ...(options.offlineVerificationRetryMs !== undefined
        ? { offlineVerificationRetryMs: options.offlineVerificationRetryMs }
        : {}),
    });
    if (options.providerBaseUrl) {
      await harness.providers.upsert("mock", {
        baseUrl: options.providerBaseUrl,
        api: "openai-completions",
        credentialProviderId: "mock",
        models: [{ id: "mock-cua", name: "Mock CUA" }],
        enabled: true,
      });
    }
    const profile = await profiles.create({
      name: "云端离线档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "direct",
      toolPolicy: "native",
      ...(options.credentialRef ? { credentialRef: options.credentialRef } : {}),
    });
    active = harness;
    return { ctx, profiles, harness, connection, profile, commands, bridge };
  }

  it("forwards model metadata and token limits on modelDirect for direct SSH Workers", async () => {
    const { ctx, harness, connection, profile } = await setupSsh();
    await harness.providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [
        {
          id: "mock-cua",
          name: "Direct Configured CUA",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 200_000,
          maxTokens: 16_384,
        },
      ],
      enabled: true,
    });
    await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(connection.specs[0]?.modelDirect).toEqual({
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      provider: "mock",
      model: "mock-cua",
      credential: SECRET,
      name: "Direct Configured CUA",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 16_384,
    });
  });

  it("passes model metadata and token limits to brokered modelBroker on SSH", async () => {
    const { ctx, profiles, harness, connection } = await setupSsh();
    await harness.providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [
        {
          id: "mock-cua",
          name: "SSH Brokered CUA",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 64_000,
          maxTokens: 4_096,
        },
      ],
      enabled: true,
    });
    const profile = await profiles.create({
      name: "SSH 隧道档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "broker",
      toolPolicy: "brokered",
    });
    await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(connection.specs.at(-1)?.modelBroker).toMatchObject({
      baseUrl: "http://127.0.0.1:17001",
      provider: "mock",
      model: "mock-cua",
      name: "SSH Brokered CUA",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 64_000,
      maxTokens: 4_096,
    });
    expect(connection.specs.at(-1)?.modelDirect).toBeUndefined();
  });

  it("creates an offline session with modelDirect, native capabilities and no brokers", async () => {
    const { ctx, harness, connection, profile, commands } = await setupSsh();
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(commands).toEqual([
      "id -u",
      "id -nG",
      "sudo -n true",
      "test -d '/home/worker/workspace'",
      "test -w '/home/worker/workspace'",
      expect.stringMatching(/^for p in /),
    ]);
    expect(connection.specs[0]?.mcpEnabled).toBe(false);
    expect(created.worker.capabilitySet).toEqual(OFFLINE_CAPS);
    const spec = connection.specs[0];
    expect(spec).toBeDefined();
    expect(spec?.capabilities).toEqual(OFFLINE_CAPS);
    expect(spec?.modelDirect).toEqual({
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      provider: "mock",
      model: "mock-cua",
      credential: SECRET,
      name: "Mock CUA",
      reasoning: false,
      input: ["text", "image"],
    });
    expect(spec?.offline).toEqual({ budgetMs: 3_600_000 });
    expect(spec?.modelBroker).toBeUndefined();
    expect(spec?.workspaceBroker).toBeUndefined();
    expect(spec?.computerUse).toBeUndefined();
    expect(spec?.systemPrompt).toContain("cloud-offline Worker");
    expect(spec?.systemPrompt).toContain("/home/worker/workspace");
    const row = await ctx.app.db
      .selectFrom("workers")
      .selectAll()
      .where("id", "=", created.worker.id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.capability_set)).toEqual(OFFLINE_CAPS);
    expect(JSON.stringify(row)).not.toContain(SECRET);
  });

  it("uses the profile sub-key for direct credentials and records its source", async () => {
    const SUB_KEY = "sk-profile-sub-key-456";
    const getSecret = vi.fn(async () => SECRET);
    const getProfileSecret = vi.fn(async (ref: string) => {
      expect(ref).toBe("work-key");
      return SUB_KEY;
    });
    const { ctx, harness, connection, profile } = await setupSsh({
      credentials: { getSecret, getProfileSecret },
      credentialRef: "work-key",
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(profile.credentialRef).toBe("work-key");
    expect(getProfileSecret).toHaveBeenCalledWith("work-key");
    expect(getSecret).not.toHaveBeenCalled();
    expect(connection.specs[0]?.modelDirect?.credential).toBe(SUB_KEY);

    const events = await ctx.app.db
      .selectFrom("outbox")
      .selectAll()
      .where("topic", "=", "worker.offline_credential_source")
      .execute();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload_json)).toEqual({
      workerId: created.worker.id,
      source: "profile_sub_key",
      credentialRef: "work-key",
      providerId: "mock",
    });
    const rows = await ctx.app.db.selectFrom("workers").selectAll().execute();
    expect(JSON.stringify(rows)).not.toContain(SUB_KEY);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain(SUB_KEY);
  });

  it("records the offline credential source on the task timeline", async () => {
    const SUB_KEY = "sk-profile-sub-key-789";
    const { ctx, harness, profile } = await setupSsh({
      credentials: { getSecret: async () => SECRET, getProfileSecret: async () => SUB_KEY },
      credentialRef: "work-key",
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const events = await ctx.app.db
      .selectFrom("task_events")
      .select(["type", "payload_json"])
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.offline_credential_source")
      .execute();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload_json)).toMatchObject({
      taskId,
      workerId,
      source: "profile_sub_key",
      credentialRef: "work-key",
      providerId: "mock",
    });
    expect(JSON.stringify(events)).not.toContain(SUB_KEY);
  });

  it("records provider_main_key when the profile has no sub-key", async () => {
    const { ctx, harness, connection, profile } = await setupSsh();
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(profile.credentialRef).toBeNull();
    expect(connection.specs[0]?.modelDirect?.credential).toBe(SECRET);
    const events = await ctx.app.db
      .selectFrom("outbox")
      .selectAll()
      .where("topic", "=", "worker.offline_credential_source")
      .execute();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload_json)).toEqual({
      workerId: created.worker.id,
      source: "provider_main_key",
      credentialRef: null,
      providerId: "mock",
    });
    const outboxRows = await ctx.app.db.selectFrom("outbox").selectAll().execute();
    expect(JSON.stringify(outboxRows)).not.toContain(SECRET);
  });

  it("refuses a profile sub-key when the credential provider cannot read one", async () => {
    const { ctx, harness, profile } = await setupSsh({
      credentials: { getSecret: async () => SECRET },
      credentialRef: "work-key",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "宿主未配置档案子密钥读取",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("preserves not_found when the profile sub-key is missing from the bridge", async () => {
    const { ctx, harness, profile } = await setupSsh({
      credentials: {
        getSecret: async () => SECRET,
        getProfileSecret: async (ref) => {
          throw new PersistenceError("not_found", `档案子密钥不存在：${ref}`);
        },
      },
      credentialRef: "missing-key",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      message: "档案子密钥不存在：missing-key",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses credentialCapability=none for direct Workers before preflight or reading any key", async () => {
    const getSecret = vi.fn(async () => SECRET);
    const getProfileSecret = vi.fn(async () => "sk-sub-key-should-not-be-read");
    const { ctx, harness, profile, commands, connection } = await setupSsh({
      credentials: { getSecret, getProfileSecret },
      credentialRef: "work-key",
    });
    // Simulate the provider becoming no-auth after the direct profile was saved.
    await harness.providers.upsert("mock", {
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      credentialCapability: "none",
      models: [{ id: "mock-cua", name: "Mock CUA" }],
      enabled: true,
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        harness.service.create({
          projectId: ctx.projectId,
          vmId: ctx.vmId,
          agentProfileId: profile.id,
        }),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: expect.stringMatching(/无鉴权.*只支持隧道.*禁止/),
      });
      // Second pass exercises credentialRef=null (provider main-key lookup path).
      await ctx.app.db
        .updateTable("agent_profiles")
        .set({ credential_ref: null })
        .where("id", "=", profile.id)
        .execute();
    }
    expect(getSecret).not.toHaveBeenCalled();
    expect(getProfileSecret).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(connection.startSessionCalls).toBe(0);
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("allows credentialCapability=none providers over the host tunnel", async () => {
    const { ctx, profiles, harness, connection } = await setupSsh();
    await harness.providers.upsert("mock", {
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      credentialCapability: "none",
      models: [{ id: "mock-cua", name: "Mock CUA" }],
      enabled: true,
    });
    const tunnelProfile = await profiles.create({
      name: "无鉴权隧道档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "broker",
      toolPolicy: "brokered",
    });
    await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: tunnelProfile.id,
    });
    const spec = connection.specs[0];
    expect(spec?.modelDirect).toBeUndefined();
    expect(spec?.modelBroker).toMatchObject({
      provider: "mock",
      model: "mock-cua",
      api: "openai-completions",
    });
    expect(JSON.stringify(spec)).not.toContain(SECRET);
  });

  it("refuses an explicit model override that leaves the direct profile's gateway", async () => {
    const { ctx, harness, profiles } = await setupSsh();
    await harness.providers.upsert("alt", {
      baseUrl: "https://alt.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "alt",
      models: [{ id: "alt-model", name: "Alt Model" }],
      enabled: true,
    });
    const profile = await profiles.create({
      name: "直连固定网关档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "direct",
      toolPolicy: "native",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
        providerId: "alt",
        model: "alt-model",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "直连档案只能使用档案指定的网关",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses to resume a direct (offline) Worker instead of downgrading to the broker", async () => {
    const { ctx, harness, profile } = await setupSsh();
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    await harness.service.archive(created.worker.id);
    await expect(harness.service.resume(created.worker.id, { mode: "auto" })).rejects.toMatchObject(
      {
        code: "unavailable",
        message: "云端离线 Worker 不支持恢复会话；请新建 Worker",
      },
    );
  });

  it("writes the offline credential source task event at most once per task", async () => {
    const SUB_KEY = "sk-profile-sub-key-999";
    const { ctx, harness, profile } = await setupSsh({
      credentials: { getSecret: async () => SECRET, getProfileSecret: async () => SUB_KEY },
      credentialRef: "work-key",
    });
    const created = await harness.tasks.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      originConversationId: ctx.conversationId,
      objective: "[hold] Offline dedupe",
      idempotencyKey: "offline-dedupe",
    });
    const taskId = created.task.id;
    await ctx.app.db
      .insertInto("task_events")
      .values({
        task_id: taskId,
        type: "worker.offline_credential_source",
        payload_json: JSON.stringify({ seeded: true }),
        created_at: new Date().toISOString(),
      })
      .execute();
    await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "running",
      "running offline task",
    );
    const events = await ctx.app.db
      .selectFrom("task_events")
      .select(["payload_json"])
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.offline_credential_source")
      .execute();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload_json)).toEqual({ seeded: true });
  });

  it.each([
    ["root user", { uid: { code: 0, stdout: "0\n", stderr: "" } }, "当前用户为 root"],
    ["non-numeric uid", { uid: { code: 0, stdout: "abc\n", stderr: "" } }, "非数字 UID"],
    ["shared nobody", { uid: { code: 0, stdout: "65534\n", stderr: "" } }, "nobody"],
    ["sudo group", { groups: { code: 0, stdout: "users sudo\n", stderr: "" } }, "sudo/wheel"],
    ["wheel group", { groups: { code: 0, stdout: "wheel\n", stderr: "" } }, "sudo/wheel"],
    ["passwordless sudo", { sudo: { code: 0, stdout: "", stderr: "" } }, "当前用户可免密 sudo"],
    ["missing workspace", { dir: { code: 1, stdout: "", stderr: "" } }, "工作目录不存在"],
    ["unwritable workspace", { write: { code: 1, stdout: "", stderr: "" } }, "工作目录不可写"],
    [
      "outside writable",
      { outside: { code: 0, stdout: "/etc ", stderr: "" } },
      "工作区外系统目录可写",
    ],
    [
      "outside probe failed",
      { outside: { code: 1, stdout: "", stderr: "" } },
      "无法检查工作区外目录写权限",
    ],
  ] as Array<[string, PreflightOverrides, string]>)(
    "refuses offline creation when preflight fails: %s",
    async (_label, overrides, detail) => {
      const { ctx, harness, profile } = await setupSsh({ exec: preflightExec(overrides) });
      await expect(
        harness.service.create({
          projectId: ctx.projectId,
          vmId: ctx.vmId,
          agentProfileId: profile.id,
        }),
      ).rejects.toMatchObject({
        code: "unavailable",
        message: expect.stringContaining(detail),
      });
      expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
    },
  );

  it("includes every failed preflight check in the refusal", async () => {
    const { ctx, harness, profile } = await setupSsh({
      exec: preflightExec({
        uid: { code: 0, stdout: "0\n", stderr: "" },
        dir: { code: 1, stdout: "", stderr: "" },
      }),
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/专用用户预检未通过：.*root.*工作目录不存在/),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses offline mode when the SSH bridge cannot exec", async () => {
    const { ctx, harness, profile } = await setupSsh({ execEnabled: false });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("不支持远程命令执行"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it.each([
    "https://127.0.0.1:8443/v1",
    "https://localhost/v1",
    "https://[::1]/v1",
    "https://0.0.0.0/v1",
  ])("refuses a loopback model gateway: %s", async (providerBaseUrl) => {
    const { ctx, harness, profile } = await setupSsh({ providerBaseUrl });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "直连模式要求网关可从云端访问；本机回环网关只能走宿主隧道",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses offline mode when the credential provider is missing", async () => {
    const { ctx, harness, profile } = await setupSsh({ credentials: null });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("模型凭据服务不可用"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses offline mode when the credential cannot be read", async () => {
    const { ctx, harness, profile } = await setupSsh({
      credentials: {
        getSecret: async () => {
          throw new Error("vault unavailable");
        },
      },
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("vault unavailable"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses offline mode when the remote runtime lacks offline features", async () => {
    const { ctx, harness, profile } = await setupSsh({ features: ["workspace_broker"] });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "远端运行时版本过旧，不支持云端离线模式",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("refuses offline profiles on VM targets", async () => {
    const ctx = await createTestContext();
    const profiles = new AgentProfileService(
      new AgentProfileRepository(ctx.app.db),
      new ModelProviderService(ctx.app.db),
    );
    const harness = await createHarness({ ctx, profiles });
    active = harness;
    const profile = await profiles.create({
      name: "云端离线档案",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "mock",
      modelId: "mock-cua",
      credentialMode: "direct",
      toolPolicy: "native",
    });
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: "云端离线模式仅适用于 SSH 远程目标",
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);
  });

  it("keeps the direct credential out of startup errors and persisted state", async () => {
    const connection = new FakeConnection();
    connection.startSessionError = new Error(`upstream rejected ${SECRET}`);
    const { ctx, harness, profile } = await setupSsh({ connection });
    let caught: { code?: string; message: string } | undefined;
    try {
      await harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
      });
    } catch (error) {
      caught = error as { code?: string; message: string };
    }
    expect(caught?.code).toBe("unavailable");
    expect(caught?.message).toContain("Worker 会话启动失败");
    expect(caught?.message).not.toContain(SECRET);
    expect(caught?.message).toContain("[REDACTED]");
    const rows = await ctx.app.db.selectFrom("workers").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.last_error_message).toContain("[REDACTED]");
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  it("verifies an offline completion, stores the evidence result and moves the task to awaiting acceptance", async () => {
    const verifyCalls: Array<Parameters<OfflineCompletionVerifier["verify"]>[0]> = [];
    const verifiedHandoff = {
      done: "verified-done",
      left: "l",
      where: "w",
      gotchas: "g",
      next: "n",
    };
    const verifiedArtifact = {
      path: "/home/worker/workspace/out/report.txt",
      sha256: "a".repeat(64),
      sizeBytes: 12,
      name: "report.txt",
    };
    const verifier: OfflineCompletionVerifier = {
      verify: async (input) => {
        verifyCalls.push(input);
        return {
          summary: "evidence ok",
          evidence: [{ type: "process", verified: true, detail: "tests passed" }],
          handoff: verifiedHandoff,
          artifacts: [verifiedArtifact],
          artifactsPulled: true,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline completion",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-1",
        summary: "migrated the service",
        evidence: [{ type: "process", name: "tests" }],
        handoff: { done: "raw-done", left: "raw", where: "raw", gotchas: "raw", next: "raw" },
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance task",
    );
    const task = await harness.tasks.get(prompted.taskId);
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]).toMatchObject({
      workerId: created.worker.id,
      vmId: ctx.vmId,
      sessionId: "fake-session",
      taskId: prompted.taskId,
      executionAttempt: 1,
      request: { requestId: "complete-1" },
    });
    expect(isOfflineCompletionResult(task?.result)).toBe(true);
    expect(task?.result).toMatchObject({
      requestId: "complete-1",
      offline: true,
      verified: true,
      detail: null,
      evidence: [{ type: "process", verified: true, detail: "tests passed" }],
      artifacts: [verifiedArtifact],
      artifactsPulled: true,
      artifactError: null,
      workerId: created.worker.id,
    });
    const handoff = await ctx.app.db
      .selectFrom("task_handoffs")
      .selectAll()
      .where("task_id", "=", prompted.taskId)
      .executeTakeFirst();
    expect(handoff?.worker_id).toBe(created.worker.id);
    // The host writes the handoff it validated, never the raw Worker payload.
    expect(JSON.parse(handoff!.content_json)).toEqual(verifiedHandoff);
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.workers.getWorker(created.worker.id))?.status === "idle",
      "worker idle after completion turn",
    );
    expect((await harness.tasks.get(prompted.taskId))?.status).toBe("awaiting_acceptance");
    const detail = await harness.tasks.detail(prompted.taskId);
    expect(detail.events.map((event) => event.type)).toContain("worker.offline_completion");
  });

  it("keeps awaiting acceptance with verified false when no offline verifier is registered", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline completion without verifier",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-missing-verifier",
        summary: "done",
        evidence: [{ type: "process", name: "tests" }],
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance task",
    );
    const result = (await harness.tasks.get(prompted.taskId))?.result as {
      verified?: boolean;
      evidence?: unknown[];
      detail?: string | null;
      artifacts?: unknown[];
      artifactsPulled?: boolean;
      artifactError?: string | null;
    };
    expect(result.verified).toBe(false);
    expect(result.evidence).toEqual([]);
    expect(result.artifacts).toEqual([]);
    expect(result.artifactsPulled).toBe(false);
    expect(result.artifactError).toBeNull();
    expect(result.detail).toContain("核验器");
  });

  it("keeps awaiting acceptance with verified false when the offline verifier throws", async () => {
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        throw new Error("verifier unavailable");
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline completion verifier throws",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-verifier-throws",
        summary: "done",
        evidence: [{ type: "process", name: "tests" }],
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance task",
    );
    const result = (await harness.tasks.get(prompted.taskId))?.result as {
      verified?: boolean;
      evidence?: unknown[];
      detail?: string | null;
      artifacts?: unknown[];
      artifactsPulled?: boolean;
      artifactError?: string | null;
    };
    expect(result.verified).toBe(false);
    expect(result.evidence).toEqual([]);
    expect(result.artifacts).toEqual([]);
    expect(result.artifactsPulled).toBe(false);
    expect(result.artifactError).toBeNull();
    expect(result.detail).toContain("verifier unavailable");
  });

  it("records an offline decision request and enqueues a decision_requested Router event", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline decision",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-1",
        what: "Deploy to staging or production",
        why: "Both targets are available",
        impact: "Changes the release channel",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision request row",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(decision).toMatchObject({
      task_id: prompted.taskId,
      worker_id: created.worker.id,
      request_id: "decision-1",
      status: "pending",
    });
    const routerEvents = await ctx.app.db.selectFrom("router_events").selectAll().execute();
    expect(routerEvents).toHaveLength(1);
    expect(routerEvents[0]?.kind).toBe("decision_requested");
    expect(JSON.parse(routerEvents[0]!.payload_json)).toMatchObject({
      taskId: prompted.taskId,
      workerId: created.worker.id,
      decisionRequestId: decision.id,
      requestId: "decision-1",
      what: "Deploy to staging or production",
      why: "Both targets are available",
      impact: "Changes the release channel",
    });
    await waitFor(
      async () =>
        (await harness.tasks.detail(prompted.taskId)).events.some(
          (event) => event.type === "worker.decision_requested",
        ),
      "decision worker event",
    );
  });

  it("backfills missed journal events on stream_gap and applies a completion only once", async () => {
    let verifyCalls = 0;
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        return {
          summary: "evidence ok",
          evidence: [{ type: "process", verified: true, detail: "tests passed" }],
          handoff: null,
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline journal gap",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    const at = new Date().toISOString();
    connection.journalRecords = [
      { id: 98, at, sessionId: "fake-session", kind: "completion", data: {} },
      {
        id: 99,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: {
          type: "completion_requested",
          request: {
            requestId: "complete-gap",
            summary: "done via journal",
            evidence: [{ type: "process", name: "tests" }],
          },
        },
      },
    ];
    connection.emit({ type: "stream_gap", oldestEventId: 98, latestEventId: 99 }, 97);
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance after journal backfill",
    );
    expect(verifyCalls).toBe(1);
    expect(connection.journalCalls).toHaveLength(1);
    expect(connection.journalCalls[0]).toMatchObject({
      sessionId: "fake-session",
      after: 97,
      limit: 500,
    });
    connection.emit({ type: "stream_gap", oldestEventId: 98, latestEventId: 99 }, 97);
    await delay(50);
    expect(verifyCalls).toBe(1);
    expect(connection.journalCalls).toHaveLength(1);
    expect((await harness.tasks.get(prompted.taskId))?.status).toBe("awaiting_acceptance");
  });

  it("marks an offline task disconnected on ssh.offline_disconnected without failing the Worker", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline disconnect",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    await harness.outbox.append(
      "ssh.offline_disconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "disconnected",
      "disconnected task",
    );
    const task = await harness.tasks.get(prompted.taskId);
    expect(task).toMatchObject({ status: "disconnected", errorCode: "host_disconnected" });
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.status).toBe("running");
    expect(connection.unsubscribedCalls).toBeGreaterThanOrEqual(1);
  });

  it("treats repeated offline heartbeat failures as a disconnect instead of failing the Worker", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineTickIntervalMs: 60_000,
      heartbeatIntervalMs: 1000,
      heartbeatFailureThreshold: 1,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline heartbeat failure",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    connection.sessionError = new Error("ssh tunnel down");
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "disconnected",
      "disconnected task",
    );
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.status).toBe("running");
    expect(worker?.lastErrorCode).toBeNull();
  });

  it("re-subscribes an offline Worker from its event cursor on reconnect and resumes the task", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 20,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline reconnect",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    await harness.outbox.append(
      "ssh.offline_disconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "disconnected",
      "disconnected task",
    );
    const at = new Date().toISOString();
    reconnected.journalRecords = [
      {
        id: 10,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: {
          type: "decision_requested",
          request: {
            requestId: "reconnect-1",
            what: "Continue?",
            why: "Reconnected",
            impact: "Resume plan",
          },
        },
      },
    ];
    queue.push(reconnected);
    await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "journal backfill after reconnect",
    );
    expect((await harness.tasks.get(prompted.taskId))?.status).toBe("running");
    expect(reconnected.sessionCalls).toBeGreaterThanOrEqual(1);
    expect(reconnected.subscribedSessionId).toBe("fake-session");
    expect(reconnected.subscribeOptions[0]).toEqual({ after: 2 });
    expect(reconnected.journalCalls[0]).toMatchObject({ sessionId: "fake-session", after: 2 });
    const worker = await harness.workers.getWorker(created.worker.id);
    expect(worker?.status).toBe("running");
  });

  it("reconciles an offline Worker after a host restart and blocks the task when the session is gone", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const prompted = await harness.service.prompt(created.worker.id, {
      text: "[hold] Offline restart",
    });
    await waitFor(
      async () => (await harness.tasks.get(prompted.taskId))?.status === "running",
      "running task",
    );
    harness.service.onModuleDestroy();
    const gone = new FakeConnection();
    gone.sessionError = new Error("session not found");
    const restartedBridge = makeBridge(preflightExec()).bridge;
    const restarted = await createHarness({
      ctx,
      connection: gone,
      connectorFactory: () => gone,
      sshTargets: restartedBridge,
      offlineTickIntervalMs: 20,
    });
    active = restarted;
    await waitFor(
      async () => (await restarted.tasks.get(prompted.taskId))?.status === "blocked",
      "blocked offline task after restart",
    );
    const task = await restarted.tasks.get(prompted.taskId);
    expect(task).toMatchObject({
      status: "blocked",
      errorCode: "offline_session_lost",
      errorMessage: "宿主恢复后无法接回远端离线会话，任务需要重新派发",
    });
    const worker = await restarted.workers.getWorker(created.worker.id);
    expect(worker).toMatchObject({ status: "failed", lastErrorCode: "offline_session_lost" });
  });

  it("pages journal backfill past one page and applies a trailing completion", async () => {
    let verifyCalls = 0;
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        return {
          summary: "evidence ok",
          evidence: [{ type: "process", verified: true, detail: "tests passed" }],
          handoff: null,
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    const at = new Date().toISOString();
    const records: SessionJournalRecord[] = [];
    for (let id = 4; id <= 503; id += 1) {
      records.push({
        id,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "text_delta", delta: "x" },
      });
    }
    records.push({
      id: 504,
      at,
      sessionId: "fake-session",
      kind: "event",
      data: {
        type: "completion_requested",
        request: {
          requestId: "complete-paged",
          summary: "done after paging",
          evidence: [{ type: "process", name: "tests" }],
        },
      },
    });
    connection.journalRecords = records;
    connection.emit({ type: "stream_gap", oldestEventId: 4, latestEventId: 504 });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance after paged backfill",
    );
    expect(verifyCalls).toBe(1);
    expect(connection.journalCalls.map((call) => call.after)).toEqual([3, 503]);
  });

  it("warns about a rotated journal range and continues from the oldest retained event", async () => {
    let verifyCalls = 0;
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        return {
          summary: "evidence ok",
          evidence: [{ type: "process", verified: true, detail: "tests passed" }],
          handoff: null,
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    const warn = vi.spyOn(loggerOf(harness), "warn");
    const at = new Date().toISOString();
    connection.journalRecords = [
      {
        id: 20,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "text_delta", delta: "rotated" },
      },
      {
        id: 21,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: {
          type: "completion_requested",
          request: {
            requestId: "complete-rotated",
            summary: "done",
            evidence: [{ type: "process", name: "tests" }],
          },
        },
      },
    ];
    connection.emit({ type: "stream_gap", oldestEventId: 20, latestEventId: 21 });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance after rotated backfill",
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("会话日志已轮转"));
    expect(verifyCalls).toBe(1);
    expect(connection.journalCalls).toHaveLength(1);
  });

  it("keeps tool events missed during an in-process disconnect on reconnect", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 20,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const before = activeOf(harness, workerId);
    expect(before?.turnId).toBeTruthy();
    const turn = {
      turnId: before!.turnId!,
      taskId,
      executionAttempt: before!.executionAttempt!,
    };
    await disconnectOffline(ctx, harness, taskId);
    const at = new Date().toISOString();
    reconnected.journalRecords = [
      {
        id: 3,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "tool_started", toolName: "vm_click", input: {}, turn },
      },
      {
        id: 4,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "tool_finished", toolName: "vm_click", output: {}, isError: false, turn },
      },
    ];
    queue.push(reconnected);
    await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(async () => {
      const rows = await ctx.app.db
        .selectFrom("task_events")
        .select(["type", "payload_json"])
        .where("task_id", "=", taskId)
        .where("type", "in", ["worker.tool_started", "worker.tool_finished"])
        .execute();
      return rows.filter((row) => row.payload_json.includes("vm_click")).length === 2;
    }, "missed tool events after reconnect");
    const after = activeOf(harness, workerId);
    expect(after?.recovering).toBe(false);
    expect(after?.disconnected).toBe(false);
    expect(after?.connection).toBe(reconnected);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
  });

  it("retries a failed reconnect on a later tick without advancing the outbox cursor", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    let attempts = 0;
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => {
        attempts += 1;
        if (attempts === 1) return initial;
        if (attempts === 2) throw new Error("bridge temporarily down");
        return reconnected;
      },
      offlineTickIntervalMs: 20,
    });
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    await disconnectOffline(ctx, harness, taskId);
    const warn = vi.spyOn(loggerOf(harness), "warn");
    const at = new Date().toISOString();
    reconnected.journalRecords = [
      {
        id: 10,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: {
          type: "decision_requested",
          request: {
            requestId: "retry-decision",
            what: "Continue?",
            why: "Reconnected",
            impact: "Resume plan",
          },
        },
      },
    ];
    const messageId = await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      at,
    );
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision request after retry",
    );
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("处理 ssh.offline_reconnected"));
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxCursor >= messageId,
      "outbox cursor advanced after retry",
    );
  });

  it("re-acquires an expired lease and re-signs revoked tokens on reconnect", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 20,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const before = activeOf(harness, workerId)!;
    const oldLeaseId = before.leaseId!;
    const oldTokenId = before.tokenId;
    // Offline (SSH) Workers always hold a workspace-scoped CUA token.
    const oldCuaTokenId = before.cuaTokenId!;
    expect(oldLeaseId).toBeTruthy();
    await disconnectOffline(ctx, harness, taskId);
    await harness.leases.release(ctx.vmId, oldLeaseId);
    await harness.tokens.revoke(oldTokenId, "test_revoked");
    await runtimeContext(harness).cuaTokens.revoke(oldCuaTokenId, "test_revoked");
    queue.push(reconnected);
    await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(() => {
      const current = activeOf(harness, workerId);
      return Boolean(current && !current.disconnected && current.tokenId !== oldTokenId);
    }, "reconnected worker with re-signed tokens");
    const active = activeOf(harness, workerId)!;
    expect(active.leaseId).not.toBe(oldLeaseId);
    expect(active.leaseId).not.toBeNull();
    expect(active.tokenId).not.toBe(oldTokenId);
    expect(active.cuaTokenId).not.toBe(oldCuaTokenId);
    expect(await harness.workers.brokerTokenId(workerId)).toBe(active.tokenId);
    const lease = await ctx.app.db
      .selectFrom("vm_leases")
      .selectAll()
      .where("id", "=", active.leaseId!)
      .executeTakeFirstOrThrow();
    expect(lease).toMatchObject({ vm_id: ctx.vmId, owner: "worker", task_id: taskId });
    expect(new Date(lease.expires_at).getTime() - Date.now()).toBeGreaterThan(3_600_000);
    const modelRow = await ctx.app.db
      .selectFrom("model_tokens")
      .selectAll()
      .where("id", "=", active.tokenId)
      .executeTakeFirstOrThrow();
    expect(modelRow).toMatchObject({
      session_id: "fake-session",
      task_id: taskId,
      execution_attempt: 1,
      revoked_at: null,
    });
    const oldModelRow = await ctx.app.db
      .selectFrom("model_tokens")
      .selectAll()
      .where("id", "=", oldTokenId)
      .executeTakeFirstOrThrow();
    expect(oldModelRow.revoked_at).not.toBeNull();
    const cuaRow = await ctx.app.db
      .selectFrom("cua_tokens")
      .selectAll()
      .where("id", "=", active.cuaTokenId)
      .executeTakeFirstOrThrow();
    expect(cuaRow).toMatchObject({
      session_id: "fake-session",
      task_id: taskId,
      execution_attempt: 1,
      audience: "workspace",
      revoked_at: null,
    });
    const oldCuaRow = await ctx.app.db
      .selectFrom("cua_tokens")
      .selectAll()
      .where("id", "=", oldCuaTokenId)
      .executeTakeFirstOrThrow();
    expect(oldCuaRow.revoked_at).not.toBeNull();
  });

  it("blocks an offline task when another owner holds the target lease", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 20,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const leaseId = activeOf(harness, workerId)?.leaseId;
    expect(leaseId).toBeTruthy();
    await disconnectOffline(ctx, harness, taskId);
    await harness.leases.release(ctx.vmId, leaseId!);
    await harness.leases.acquire({ vmId: ctx.vmId, owner: "human", taskId: null });
    queue.push(reconnected);
    await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "blocked",
      "blocked task after lease conflict",
    );
    expect(await harness.tasks.get(taskId)).toMatchObject({
      status: "blocked",
      errorCode: "offline_lease_lost",
      errorMessage: "目标已被其他任务占用，离线回合无法继续对账",
    });
    const worker = await harness.workers.getWorker(workerId);
    expect(worker).toMatchObject({ status: "failed", lastErrorCode: "offline_lease_lost" });
    expect(activeOf(harness, workerId)).toBeUndefined();
    expect(reconnected.sessionCalls).toBe(0);
  });

  it("does not write a handoff when verification fails or returns no validated handoff", async () => {
    let mode: "denied" | "unvalidated" = "denied";
    const handoffContent = { done: "d", left: "l", where: "w", gotchas: "g", next: "n" };
    const verifier: OfflineCompletionVerifier = {
      verify: async () =>
        mode === "denied"
          ? {
              summary: "证据不足",
              evidence: [{ type: "process", verified: false, detail: "tests failed" }],
              handoff: handoffContent,
              artifacts: [],
              artifactsPulled: false,
              artifactError: null,
            }
          : {
              summary: "evidence ok",
              evidence: [{ type: "process", verified: true, detail: "tests passed" }],
              handoff: null,
              artifacts: [],
              artifactsPulled: false,
              artifactError: null,
            },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const first = await harness.service.prompt(created.worker.id, {
      text: "[hold] Denied completion",
    });
    await waitFor(
      async () => (await harness.tasks.get(first.taskId))?.status === "running",
      "running first task",
    );
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-denied",
        summary: "done",
        evidence: [{ type: "process", name: "tests" }],
        handoff: handoffContent,
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(first.taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance for denied completion",
    );
    expect(
      ((await harness.tasks.get(first.taskId))?.result as { verified?: boolean }).verified,
    ).toBe(false);
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.workers.getWorker(created.worker.id))?.status === "idle",
      "worker idle after denied turn",
    );
    mode = "unvalidated";
    const second = await harness.service.prompt(created.worker.id, {
      text: "[hold] Unvalidated handoff",
    });
    await waitFor(
      async () => (await harness.tasks.get(second.taskId))?.status === "running",
      "running second task",
    );
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-no-handoff",
        summary: "done",
        evidence: [{ type: "process", name: "tests" }],
        handoff: handoffContent,
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(second.taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance without handoff",
    );
    expect(
      ((await harness.tasks.get(second.taskId))?.result as { verified?: boolean }).verified,
    ).toBe(true);
    const rows = await ctx.app.db.selectFrom("task_handoffs").selectAll().execute();
    expect(rows).toHaveLength(0);
  });

  it("verifies a duplicate offline completion once and writes the handoff once", async () => {
    let verifyCalls = 0;
    const handoffContent = { done: "d", left: "l", where: "w", gotchas: "g", next: "n" };
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        return {
          summary: "evidence ok",
          evidence: [{ type: "process", verified: true, detail: "tests passed" }],
          handoff: handoffContent,
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const upsertSpy = vi.spyOn(runtimeContext(harness).handoffs!, "upsert");
    const request = {
      requestId: "complete-duplicate",
      summary: "done",
      evidence: [{ type: "process" as const, name: "tests" }],
      handoff: handoffContent,
    };
    connection.emit({ type: "completion_requested", request });
    connection.emit({ type: "completion_requested", request });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance after duplicate completion",
    );
    await waitFor(
      () => (activeOf(harness, workerId)?.lastEventId ?? 0) >= 4,
      "duplicate completion event applied",
    );
    expect(verifyCalls).toBe(1);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const handoffs = await ctx.app.db
      .selectFrom("task_handoffs")
      .selectAll()
      .where("task_id", "=", taskId)
      .execute();
    expect(handoffs).toHaveLength(1);
    const completionEvents = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.offline_completion")
      .execute();
    expect(completionEvents).toHaveLength(1);
  });

  it("pauses an offline turn for a pending decision and starts a new turn when approved", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const initialTurnId = activeOf(harness, workerId)?.turnId;
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-approve",
        what: "Deploy release",
        why: "Tests passed",
        impact: "Publishes the build",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision request row",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select(["type", "payload_json"])
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn finished event",
    );
    const paused = activeOf(harness, workerId)!;
    expect(paused.pausedAt).not.toBeNull();
    expect(paused.turnId).toBeNull();
    expect(paused.decisionPending).toBe(true);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
    expect((await harness.workers.getWorker(workerId))?.status).toBe("running");
    const pausedEvent = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_finished")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(pausedEvent.payload_json)).toMatchObject({ pausedForDecision: true });
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    connection.holdNextPrompt = true;
    await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: decision.id,
        requestId: "decision-approve",
        approve: true,
        what: "Deploy release",
        resolvedBy: "human",
        note: null,
      },
      new Date().toISOString(),
    );
    await waitFor(() => connection.prompts.length === 2, "approved follow-up prompt");
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("worker_inputs")
            .selectAll()
            .where("worker_id", "=", workerId)
            .where("kind", "=", "follow_up")
            .execute()
        ).length === 1,
      "approved follow-up input recorded",
    );
    expect(connection.prompts[1]).toContain("已批准执行：Deploy release");
    expect(connection.prompts[1]).toContain("请在授权范围内继续");
    const turn = connection.promptTurns[1];
    expect(turn).toBeDefined();
    expect(turn?.turnId).toBeTruthy();
    expect(turn?.turnId).not.toBe(initialTurnId);
    expect(turn?.taskId).toBe(taskId);
    expect(turn?.executionAttempt).toBe(1);
    const active = activeOf(harness, workerId)!;
    expect(active.turnId).toBe(turn?.turnId);
    expect(active.decisionPending).toBe(false);
    expect(active.pausedAt).toBeNull();
    const startedEvent = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_started")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(startedEvent.payload_json)).toMatchObject({
      workerId,
      turnId: turn?.turnId,
      executionAttempt: 1,
    });
    const input = await ctx.app.db
      .selectFrom("worker_inputs")
      .selectAll()
      .where("worker_id", "=", workerId)
      .where("kind", "=", "follow_up")
      .executeTakeFirstOrThrow();
    expect(input).toMatchObject({ status: "delivered" });
    expect(input.content).toContain("已批准执行");
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
  });

  it("cancels the task and stops the Worker without a follow-up when a pending decision is rejected", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-deny",
        what: "Delete database",
        why: "Irreversible",
        impact: "Data loss",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "denied decision request row",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => activeOf(harness, workerId)?.pausedAt !== null,
      "paused turn before denial",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();

    await runtimeContext(harness).decisionRequests!.resolve(
      decision.id,
      { approve: false, note: "too risky" },
      "human",
    );
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "cancelled",
      "task cancelled on decision rejection",
    );
    await waitFor(
      async () => (await harness.workers.getWorker(workerId))?.status === "idle",
      "worker idle after decision cancellation",
    );
    await delay(100);
    expect(connection.prompts).toHaveLength(1);
    expect(connection.followUpCalls).toHaveLength(0);
    expect(activeOf(harness, workerId)?.taskId).toBeNull();
    const cancelEvents = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up")
      .execute();
    expect(cancelEvents).toHaveLength(1);
    expect(JSON.parse(cancelEvents[0]!.payload_json)).toMatchObject({
      decisionId: decision.id,
      approve: false,
      disposition: "cancelled",
    });
    // Replaying the Outbox never re-cancels or re-delivers.
    await tickOfflineOutbox(runtimeContext(harness));
    const again = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up")
      .execute();
    expect(again).toHaveLength(1);
    expect(connection.prompts).toHaveLength(1);
  });

  it("cancels a rejected decision from DB reconciliation even when its Outbox row is gone", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-reject-db",
        what: "External post",
        why: "Needed",
        impact: "External side effect",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row before reject restart",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      () => activeOf(harness, workerId)?.pausedAt !== null,
      "paused before reject restart",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    // Resolve in DB while disconnected so no follow-up can run yet, then drop
    // the Outbox event entirely to prove DB reconciliation still cancels.
    await runtimeContext(harness).decisionRequests!.resolve(
      decision.id,
      { approve: false },
      "human",
    );
    await ctx.app.db.deleteFrom("outbox").where("topic", "=", "task.decision_resolved").execute();
    harness.service.onModuleDestroy();

    const reconnected = new FakeConnection();
    const restarted = await createHarness({
      ctx,
      connection: reconnected,
      connectorFactory: () => reconnected,
      sshTargets: makeBridge(preflightExec()).bridge,
      offlineTickIntervalMs: 20,
    });
    active = restarted;
    await waitFor(
      async () => (await restarted.tasks.get(taskId))?.status === "cancelled",
      "DB reconciliation cancels rejected task after restart",
    );
    await waitFor(
      async () => (await restarted.workers.getWorker(workerId))?.status === "idle",
      "worker idle after DB-driven cancellation",
    );
    expect(reconnected.prompts).toHaveLength(0);
    expect(reconnected.followUpCalls).toHaveLength(0);
  });

  it("stops a paused offline turn when no host decision arrives before the timeout", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineTickIntervalMs: 60_000,
      decisionPauseTimeoutMs: 50,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-timeout",
        what: "Wait forever",
        why: "No answer",
        impact: "Paused",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision request before timeout",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn before timeout",
    );
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "blocked",
      "blocked task after decision timeout",
    );
    expect(await harness.tasks.get(taskId)).toMatchObject({
      status: "blocked",
      errorCode: "decision_timeout",
    });
    await waitFor(
      async () => (await harness.workers.getWorker(workerId))?.status === "idle",
      "worker idle after decision timeout",
    );
    expect(activeOf(harness, workerId)?.pausedAt).toBeNull();
  });

  it("replays missed journal events after a host restart with prepared context and the persisted turn", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const persistedTurnId = activeOf(harness, workerId)?.turnId ?? "";
    expect(persistedTurnId).toBeTruthy();
    void connection;
    harness.service.onModuleDestroy();
    const reconnected = new FakeConnection();
    let restarted: Harness | null = null;
    const captured: Array<{
      taskId: string | null;
      turnId: string | null;
      leaseId: string | null;
      after: number | undefined;
    }> = [];
    reconnected.onSubscribe = (_sessionId, options) => {
      const current = restarted ? activeOf(restarted, workerId) : undefined;
      captured.push({
        taskId: current?.taskId ?? null,
        turnId: current?.turnId ?? null,
        leaseId: current?.leaseId ?? null,
        after: options.after,
      });
    };
    const at = new Date().toISOString();
    reconnected.journalRecords = [
      {
        id: 1,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: {
          type: "completion_requested",
          request: {
            requestId: "complete-restart",
            summary: "done while the host was down",
            evidence: [{ type: "process", name: "tests" }],
          },
          turn: { turnId: persistedTurnId, taskId, executionAttempt: 1 },
        },
      },
    ];
    const verifier: OfflineCompletionVerifier = {
      verify: async () => ({
        summary: "evidence ok",
        evidence: [{ type: "process", verified: true, detail: "tests passed" }],
        handoff: null,
        artifacts: [],
        artifactsPulled: false,
        artifactError: null,
      }),
    };
    const restartedBridge = makeBridge(preflightExec()).bridge;
    restarted = await createHarness({
      ctx,
      connection: reconnected,
      connectorFactory: () => reconnected,
      sshTargets: restartedBridge,
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    active = restarted;
    await waitFor(async () => {
      const current = await restarted!.tasks.get(taskId);
      return (
        current?.status === "awaiting_acceptance" &&
        activeOf(restarted!, workerId)?.recovering === false
      );
    }, "replayed completion after restart");
    const after = activeOf(restarted, workerId)!;
    expect(after.turnId).toBe(persistedTurnId);
    expect(captured[0]).toMatchObject({
      taskId,
      turnId: persistedTurnId,
      after: 0,
    });
    expect(captured[0]?.leaseId).toBeTruthy();
    expect(reconnected.subscribeOptions[0]).toEqual({ after: 0 });
    expect((await restarted.workers.getWorker(workerId))?.status).toBe("running");
  });

  it("adopts a replayed turn after a host restart only when the recovered turn is unknown", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const persistedTurnId = activeOf(harness, workerId)?.turnId ?? "";
    expect(persistedTurnId).toBeTruthy();
    void connection;
    // Simulate a host that restarted before worker.turn_started was persisted.
    await ctx.app.db
      .deleteFrom("task_events")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_started")
      .execute();
    harness.service.onModuleDestroy();
    const reconnected = new FakeConnection();
    let restarted: Harness | null = null;
    const capturedTurns: Array<string | null> = [];
    reconnected.onSubscribe = () => {
      capturedTurns.push(restarted ? (activeOf(restarted, workerId)?.turnId ?? null) : null);
    };
    const at = new Date().toISOString();
    reconnected.journalRecords = [
      {
        id: 1,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: {
          type: "completion_requested",
          request: {
            requestId: "complete-adopt",
            summary: "done while host was down",
            evidence: [{ type: "process", name: "tests" }],
          },
          turn: { turnId: "replayed-turn-2", taskId, executionAttempt: 1 },
        },
      },
    ];
    const verifier: OfflineCompletionVerifier = {
      verify: async () => ({
        summary: "evidence ok",
        evidence: [{ type: "process", verified: true, detail: "tests passed" }],
        handoff: null,
        artifacts: [],
        artifactsPulled: false,
        artifactError: null,
      }),
    };
    const restartedBridge = makeBridge(preflightExec()).bridge;
    restarted = await createHarness({
      ctx,
      connection: reconnected,
      connectorFactory: () => reconnected,
      sshTargets: restartedBridge,
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
    });
    active = restarted;
    await waitFor(async () => {
      const current = await restarted!.tasks.get(taskId);
      return (
        current?.status === "awaiting_acceptance" &&
        activeOf(restarted!, workerId)?.recovering === false
      );
    }, "replayed completion with adopted turn");
    const after = activeOf(restarted, workerId)!;
    expect(after.turnId).toBe("replayed-turn-2");
    expect(after.turnId).not.toBe(persistedTurnId);
    expect(capturedTurns[0]).toBeNull();
  });

  it("fails the Worker on a synthetic session_failed even with a high event cursor", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const active = activeOf(harness, workerId)!;
    active.lastEventId = 100;
    connection.emit({ type: "session_failed", message: "Pi 进程异常退出" }, null);
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "failed",
      "failed task after synthetic session_failed",
    );
    expect(await harness.tasks.get(taskId)).toMatchObject({
      status: "failed",
      errorCode: "worker_rpc_failed",
    });
    const worker = await harness.workers.getWorker(workerId);
    expect(worker).toMatchObject({ status: "failed", lastErrorCode: "worker_rpc_failed" });
  });

  it("records a skipped decision follow-up and advances the cursor when no Worker owns the task", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({ type: "session_ended", reason: "completed" });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "blocked",
      "blocked task after offline turn ended",
    );
    expect(activeOf(harness, workerId)?.taskId).toBeNull();
    const messageId = await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: "decision-skipped-id",
        requestId: "decision-skipped",
        approve: true,
        what: "Do something",
        resolvedBy: "human",
        note: null,
      },
      new Date().toISOString(),
    );
    await waitFor(async () => {
      const rows = await ctx.app.db
        .selectFrom("task_events")
        .select("payload_json")
        .where("task_id", "=", taskId)
        .where("type", "=", "worker.decision_follow_up_skipped")
        .execute();
      return rows.length === 1;
    }, "skipped decision follow-up event");
    const skipped = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up_skipped")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(skipped.payload_json)).toMatchObject({
      decisionId: "decision-skipped-id",
      requestId: "decision-skipped",
      approve: true,
      reason: "task_blocked",
    });
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxCursor >= messageId,
      "outbox cursor advanced after skipped decision",
    );
    expect(connection.prompts).toHaveLength(1);
    expect((await harness.tasks.get(taskId))?.status).toBe("blocked");
  });

  it("extends the CUA deadline while paused and gives the resumed turn a full budget", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineTickIntervalMs: 20,
      decisionPauseTimeoutMs: 60_000,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const initialRow = await ctx.app.db
      .selectFrom("task_execution_state")
      .selectAll()
      .where("task_id", "=", taskId)
      .executeTakeFirstOrThrow();
    const initialDeadline = Date.parse(initialRow.deadline_at);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-deadline",
        what: "Pause me",
        why: "Budget",
        impact: "Time",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row for deadline",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn for deadline",
    );
    const pausedRow = await ctx.app.db
      .selectFrom("task_execution_state")
      .selectAll()
      .where("task_id", "=", taskId)
      .executeTakeFirstOrThrow();
    const pausedDeadline = Date.parse(pausedRow.deadline_at);
    expect(pausedDeadline - initialDeadline).toBeGreaterThanOrEqual(59_000);
    // Simulate an almost-exhausted remaining budget while paused.
    await ctx.app.db
      .updateTable("task_execution_state")
      .set({ deadline_at: new Date(Date.now() + 100).toISOString() })
      .where("task_id", "=", taskId)
      .execute();
    await delay(600);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    connection.holdNextPrompt = true;
    await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: decision.id,
        requestId: "decision-deadline",
        approve: true,
        what: "Pause me",
        resolvedBy: "human",
        note: null,
      },
      new Date().toISOString(),
    );
    await waitFor(() => connection.prompts.length === 2, "resumed prompt after pause");
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("worker_inputs")
            .selectAll()
            .where("worker_id", "=", workerId)
            .where("kind", "=", "follow_up")
            .execute()
        ).length === 1,
      "resumed input after pause",
    );
    const resumedRow = await ctx.app.db
      .selectFrom("task_execution_state")
      .selectAll()
      .where("task_id", "=", taskId)
      .executeTakeFirstOrThrow();
    expect(Date.parse(resumedRow.deadline_at) - Date.now()).toBeGreaterThanOrEqual(55_000);
    await delay(900);
    const taskAfter = await harness.tasks.get(taskId);
    expect(taskAfter).toMatchObject({ status: "running", errorCode: null });
    expect(activeOf(harness, workerId)?.pausedAt).toBeNull();
  });

  it("refuses to start a new turn when the execution attempt is missing", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-attempt",
        what: "Needs attempt",
        why: "Check",
        impact: "Paused",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row for attempt check",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn for attempt check",
    );
    const active = activeOf(harness, workerId)!;
    active.executionAttempt = null;
    await expect(harness.service.followUp(workerId, { text: "继续" })).rejects.toMatchObject({
      code: "conflict",
    });
    expect(connection.prompts).toHaveLength(1);
    expect(active.turnId).toBeNull();
    expect(active.decisionPending).toBe(true);
    const startedRows = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_started")
      .execute();
    expect(startedRows).toHaveLength(1);
  });

  it("restores the paused state when starting the follow-up turn fails", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 60_000 });
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxBackfillDone,
      "offline startup scan before prompt failure",
    );
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-prompt-fail",
        what: "Retry me",
        why: "Failure",
        impact: "Paused",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row for prompt failure",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn for prompt failure",
    );
    const active = activeOf(harness, workerId)!;
    const pausedAt = active.pausedAt;
    expect(pausedAt).not.toBeNull();
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    connection.promptError = new Error("prompt rejected by engine");
    await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: decision.id,
        requestId: "decision-prompt-fail",
        approve: true,
        what: "Retry me",
        resolvedBy: "human",
        note: null,
      },
      new Date().toISOString(),
    );
    await tickOfflineOutbox(runtimeContext(harness));
    expect(active.turnId).toBeNull();
    expect(active.decisionPending).toBe(true);
    expect(active.pausedAt).toBe(pausedAt);
    const failedRows = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_start_failed")
      .execute();
    expect(failedRows).toHaveLength(1);
    expect(JSON.parse(failedRows[0]!.payload_json)).toMatchObject({
      workerId,
      error: expect.stringContaining("prompt rejected by engine"),
    });
    const startedRows = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_started")
      .execute();
    expect(startedRows).toHaveLength(1);
    const pending = runtimeContext(harness).state.offlinePending;
    expect(pending.size).toBe(1);
    expect([...pending.values()][0]?.attempts).toBe(1);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
  });

  it("replays a multi-turn task after restart without rewinding to the old turn or re-pausing a resolved decision", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 20,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const turn1Id = activeOf(harness, workerId)?.turnId ?? "";
    expect(turn1Id).toBeTruthy();
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-replay",
        what: "Approve replay",
        why: "Needed",
        impact: "Continues",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row for multi-turn replay",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn for multi-turn replay",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(activeOf(harness, workerId)?.decisionPending).toBe(true);
    connection.holdNextPrompt = true;
    await runtimeContext(harness).decisionRequests!.resolve(
      decision.id,
      { approve: true },
      "human",
    );
    await waitFor(() => connection.prompts.length === 2, "resumed prompt for multi-turn replay");
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("worker_inputs")
            .selectAll()
            .where("worker_id", "=", workerId)
            .where("kind", "=", "follow_up")
            .execute()
        ).length === 1,
      "resumed input for multi-turn replay",
    );
    const activeBefore = activeOf(harness, workerId)!;
    const turn2Id = activeBefore.turnId;
    expect(turn2Id).toBeTruthy();
    expect(turn2Id).not.toBe(turn1Id);
    expect(activeBefore.decisionPending).toBe(false);
    expect(activeBefore.pausedAt).toBeNull();
    harness.service.onModuleDestroy();
    const reconnected = new FakeConnection();
    const at = new Date().toISOString();
    const oldTurn = { turnId: turn1Id!, taskId, executionAttempt: 1 };
    const newTurn = { turnId: turn2Id!, taskId, executionAttempt: 1 };
    const decisionRequest = {
      requestId: "decision-replay",
      what: "Approve replay",
      why: "Needed",
      impact: "Continues",
    };
    reconnected.journalRecords = [
      {
        id: 1,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "decision_requested", request: decisionRequest, turn: oldTurn },
      },
      {
        id: 2,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "turn_finished", turn: oldTurn },
      },
      {
        id: 3,
        at,
        sessionId: "fake-session",
        kind: "event",
        data: { type: "decision_requested", request: decisionRequest, turn: newTurn },
      },
    ];
    const restartedBridge = makeBridge(preflightExec()).bridge;
    const restarted = await createHarness({
      ctx,
      connection: reconnected,
      connectorFactory: () => reconnected,
      sshTargets: restartedBridge,
      offlineTickIntervalMs: 20,
    });
    active = restarted;
    await waitFor(() => {
      const current = activeOf(restarted, workerId);
      return Boolean(current && current.taskId === taskId && !current.recovering);
    }, "replayed multi-turn task after restart");
    const after = activeOf(restarted, workerId)!;
    expect(after.turnId).toBe(turn2Id);
    expect(after.decisionPending).toBe(false);
    expect(after.pausedAt).toBeNull();
    const task = await restarted.tasks.get(taskId);
    expect(task).toMatchObject({ status: "running", errorCode: null });
    const decisions = await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.status).toBe("approved");
    const startedRows = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_started")
      .execute();
    expect(startedRows).toHaveLength(2);
    expect(reconnected.prompts).toHaveLength(0);
  });

  it("delivers a decision created before a restart from the startup Outbox scan", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxBackfillDone,
      "old offline startup scan",
    );
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-before-restart",
        what: "Approve after restart",
        why: "Queued",
        impact: "Continues",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row before restart",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.turn_finished")
            .execute()
        ).length > 0,
      "paused turn before restart",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: decision.id,
        requestId: "decision-before-restart",
        approve: true,
        what: "Approve after restart",
        resolvedBy: "human",
        note: null,
      },
      new Date().toISOString(),
    );
    harness.service.onModuleDestroy();
    const reconnected = new FakeConnection();
    const restartedBridge = makeBridge(preflightExec()).bridge;
    const restarted = await createHarness({
      ctx,
      connection: reconnected,
      connectorFactory: () => reconnected,
      sshTargets: restartedBridge,
      offlineTickIntervalMs: 20,
    });
    active = restarted;
    await waitFor(
      () => reconnected.prompts.some((text) => text.includes("已批准执行：Approve after restart")),
      "decision delivered from startup scan",
    );
    await waitFor(
      () => runtimeContext(restarted).state.offlinePending.size === 0,
      "pending table drained after startup delivery",
    );
    const inputs = await ctx.app.db
      .selectFrom("worker_inputs")
      .selectAll()
      .where("worker_id", "=", workerId)
      .where("kind", "=", "follow_up")
      .execute();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.content).toContain("已批准执行：Approve after restart");
    expect((await restarted.tasks.get(taskId))?.status).toBe("running");
  });

  it("does not deliver a decision again when restarts replay the Outbox", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxBackfillDone,
      "startup scan before decision replay test",
    );
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-once",
        what: "Approve once",
        why: "Only once",
        impact: "Single approval",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row for idempotent delivery",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () =>
        activeOf(harness, workerId)?.turnId === null &&
        activeOf(harness, workerId)?.pausedAt !== null,
      "paused before once delivery",
    );
    await runtimeContext(harness).decisionRequests!.resolve(
      decision.id,
      { approve: true },
      "human",
    );
    await tickOfflineOutbox(runtimeContext(harness));
    await waitFor(() => connection.prompts.length >= 2, "prompt continuation delivered once");
    await waitFor(async () => {
      const rows = await ctx.app.db
        .selectFrom("task_events")
        .select("id")
        .where("task_id", "=", taskId)
        .where("type", "=", "worker.decision_follow_up")
        .execute();
      return rows.length === 1;
    }, "decision_follow_up marker persisted");
    const deliveredEvents = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up")
      .execute();
    expect(deliveredEvents).toHaveLength(1);
    expect(JSON.parse(deliveredEvents[0]!.payload_json)).toMatchObject({
      decisionId: decision.id,
      disposition: "started",
    });
    harness.service.onModuleDestroy();
    let restarted: Harness | null = null;
    for (let round = 0; round < 2; round += 1) {
      restarted?.service.onModuleDestroy();
      const reconnected = new FakeConnection();
      restarted = await createHarness({
        ctx,
        connection: reconnected,
        connectorFactory: () => reconnected,
        sshTargets: makeBridge(preflightExec()).bridge,
        offlineTickIntervalMs: 20,
      });
      active = restarted;
      await waitFor(
        () =>
          runtimeContext(restarted!).state.offlineOutboxBackfillDone &&
          runtimeContext(restarted!).state.offlinePending.size === 0,
        `restart ${round + 1} startup scan drain`,
      );
      await delay(150);
      expect(reconnected.followUpCalls).toHaveLength(0);
      expect(reconnected.prompts).toHaveLength(0);
      const inputs = await ctx.app.db
        .selectFrom("worker_inputs")
        .selectAll()
        .where("worker_id", "=", workerId)
        .where("kind", "=", "follow_up")
        .execute();
      expect(inputs).toHaveLength(1);
      const events = await ctx.app.db
        .selectFrom("task_events")
        .select("id")
        .where("task_id", "=", taskId)
        .where("type", "=", "worker.decision_follow_up")
        .execute();
      expect(events).toHaveLength(1);
    }
  });

  it("delivers an undelivered pre-start decision older than 2 hours once and never redelivers across restarts", async () => {
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineTickIntervalMs: 60_000,
    });
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxBackfillDone,
      "startup scan before old decision test",
    );
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    expect(connection.prompts).toHaveLength(1);
    await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: "decision-old-undelivered",
        requestId: "decision-old-undelivered",
        approve: true,
        what: "Older approved action",
        resolvedBy: "human",
        note: null,
      },
      new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
    );
    harness.service.onModuleDestroy();

    let restarted: Harness | null = null;
    const promptCounts: number[] = [];
    for (let round = 0; round < 2; round += 1) {
      restarted?.service.onModuleDestroy();
      const reconnected = new FakeConnection();
      restarted = await createHarness({
        ctx,
        connection: reconnected,
        connectorFactory: () => reconnected,
        sshTargets: makeBridge(preflightExec()).bridge,
        offlineTickIntervalMs: 20,
      });
      active = restarted;
      await waitFor(async () => {
        await tickOfflineOutbox(runtimeContext(restarted!));
        const rows = await ctx.app.db
          .selectFrom("task_events")
          .select("id")
          .where("task_id", "=", taskId)
          .where("type", "=", "worker.decision_follow_up")
          .execute();
        return rows.length === 1;
      }, `old decision delivered once by round ${round}`);
      await delay(100);
      promptCounts.push(reconnected.prompts.length);
    }
    expect(promptCounts[0]).toBeGreaterThanOrEqual(1);
    expect(promptCounts[1]).toBe(0);
    const deliveries = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up")
      .execute();
    expect(deliveries).toHaveLength(1);
    expect(JSON.parse(deliveries[0]!.payload_json)).toMatchObject({
      decisionId: "decision-old-undelivered",
      approve: true,
    });
    const skips = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up_skipped")
      .execute();
    expect(skips).toHaveLength(0);
  });

  it("never abandons a decision after repeated transient failures and keeps retrying until it lands", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-persistent",
        what: "Ship release",
        why: "Ready",
        impact: "Publishes",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "persistent decision row",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      () => activeOf(harness, workerId)?.pausedAt !== null,
      "paused persistent decision",
    );
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    connection.promptError = new Error("transient prompt failure");
    await runtimeContext(harness).decisionRequests!.resolve(
      decision.id,
      { approve: true },
      "human",
    );
    await waitFor(
      () => runtimeContext(harness).state.offlinePending.size === 1,
      "decision outbox pending",
    );
    for (let i = 0; i < 8; i += 1) {
      for (const entry of runtimeContext(harness).state.offlinePending.values()) {
        entry.nextAttemptAt = 0;
      }
      await tickOfflineOutbox(runtimeContext(harness));
    }
    expect(runtimeContext(harness).state.offlinePending.size).toBe(1);
    const skips = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_follow_up_skipped")
      .execute();
    expect(skips).toHaveLength(0);

    connection.promptError = null;
    for (const entry of runtimeContext(harness).state.offlinePending.values()) {
      entry.nextAttemptAt = 0;
    }
    await tickOfflineOutbox(runtimeContext(harness));
    await waitFor(
      () => runtimeContext(harness).state.offlinePending.size === 0,
      "delivered after recovery",
    );
    expect(connection.prompts.some((text) => text.includes("已批准执行：Ship release"))).toBe(true);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
  });

  it("backfills kind=decision journal records even when SSE event records are missing", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 60_000 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const active = activeOf(harness, workerId)!;
    const nextId = active.lastEventId + 1;
    connection.journalRecords = [
      {
        id: nextId,
        at: new Date().toISOString(),
        sessionId: connection.sessionId,
        kind: "decision",
        data: {
          requestId: "journal-only-decision",
          what: "Push artifact",
          why: "Need host approval",
          impact: "Publishes artifact",
        },
      },
    ];
    // Trigger backfillJournal via stream_gap (eventId null = runtime-notified gap).
    connection.emit({ type: "stream_gap", oldestEventId: nextId, latestEventId: nextId }, null);
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "decision row backfilled from kind=decision record",
    );
    await waitFor(
      () => active.decisionPending === true,
      "decisionPending after journal decision backfill",
    );
    const auditEvents = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.decision_requested")
      .execute();
    expect(auditEvents).toHaveLength(1);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
  });

  it("handles offline budget exhaustion as a safe-point pause instead of blocking the task or ending session", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 60_000 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({ type: "offline_budget_exhausted", budgetMs: 120_000 });
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => activeOf(harness, workerId)?.pausedAt !== null,
      "paused after offline budget exhaustion",
    );
    const task = await harness.tasks.get(taskId);
    expect(task?.status).toBe("running");
    const active = activeOf(harness, workerId)!;
    expect(active.turnId).toBeNull();
    expect(active.budgetExhausted).toBe(true);
    const rows = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.turn_finished")
      .execute();
    const last = JSON.parse(rows.at(-1)!.payload_json) as Record<string, unknown>;
    expect(last).toMatchObject({ reason: "offline_budget_exhausted", pausedForDecision: false });
    const budgetEvents = await ctx.app.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.offline_budget_exhausted")
      .execute();
    expect(budgetEvents).toHaveLength(1);
  });

  it("keeps a follow-up inside the running turn and finishes the turn at turn_finished", async () => {
    const { ctx, harness, connection, profile } = await setupSsh({ offlineTickIntervalMs: 60_000 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const turnId = activeOf(harness, workerId)?.turnId;
    expect(turnId).toBeTruthy();
    const queued = await harness.service.followUp(workerId, { text: "下一步继续" });
    expect(queued).toMatchObject({ disposition: "queued", taskId });
    expect(connection.followUpCalls).toEqual(["下一步继续"]);
    expect(connection.followUpTurns[0]?.turnId).toBe(turnId);
    // The follow-up belongs to the running turn: no new turn starts and the
    // engine keeps reporting under the same turn until it settles.
    expect(activeOf(harness, workerId)?.turnId).toBe(turnId);
    connection.emit({ type: "tool_started", toolName: "bash", input: { command: "ls" } });
    await waitFor(
      async () =>
        (
          await ctx.app.db
            .selectFrom("task_events")
            .select("id")
            .where("task_id", "=", taskId)
            .where("type", "=", "worker.tool_started")
            .execute()
        ).length === 2,
      "queued follow-up work recorded under the running turn",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "blocked",
      "task blocked after the turn with the queued follow-up ended",
    );
    expect((await harness.tasks.get(taskId))?.errorCode).toBe("offline_turn_ended");
    await waitFor(
      async () => (await harness.workers.getWorker(workerId))?.status === "idle",
      "worker idle after the turn with the queued follow-up",
    );
  });

  it("accepts a completion reported after a follow-up was queued into the turn", async () => {
    const verifier: OfflineCompletionVerifier = {
      verify: async () => ({
        summary: "evidence ok",
        evidence: [{ type: "process", verified: true, detail: "tests passed" }],
        handoff: null,
        artifacts: [],
        artifactsPulled: false,
        artifactError: null,
      }),
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 60_000,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    await harness.service.followUp(workerId, { text: "下一步继续" });
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-follow-up-turn",
        summary: "done after the queued follow-up",
        evidence: [{ type: "process", name: "tests" }],
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "awaiting_acceptance",
      "awaiting acceptance after the follow-up work",
    );
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.workers.getWorker(workerId))?.status === "idle",
      "worker idle after the turn with the completion",
    );
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
  });

  it("does not let an undeliverable offline event block a later reconnect event", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 60_000,
    });
    await waitFor(
      () => runtimeContext(harness).state.offlineOutboxBackfillDone,
      "offline startup scan before head-of-line test",
    );
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "decision_requested",
      request: {
        requestId: "decision-running",
        what: "Continue running",
        why: "Decision",
        impact: "Stays running",
      },
    });
    await waitFor(
      async () =>
        (await ctx.app.db.selectFrom("task_decision_requests").selectAll().execute()).length === 1,
      "running decision row",
    );
    expect(activeOf(harness, workerId)?.decisionPending).toBe(true);
    await harness.outbox.append(
      "ssh.offline_disconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await tickOfflineOutbox(runtimeContext(harness));
    expect((await harness.tasks.get(taskId))?.status).toBe("disconnected");
    expect(activeOf(harness, workerId)?.disconnected).toBe(true);
    const decision = await ctx.app.db
      .selectFrom("task_decision_requests")
      .selectAll()
      .executeTakeFirstOrThrow();
    queue.push(reconnected);
    await harness.outbox.append(
      "task.decision_resolved",
      {
        taskId,
        decisionId: decision.id,
        requestId: "decision-running",
        approve: true,
        what: "Continue running",
        resolvedBy: "human",
        note: null,
      },
      new Date().toISOString(),
    );
    await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await tickOfflineOutbox(runtimeContext(harness));
    expect(activeOf(harness, workerId)?.disconnected).toBe(false);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
    const pendingAfterFirst = runtimeContext(harness).state.offlinePending;
    expect(pendingAfterFirst.size).toBe(1);
    expect([...pendingAfterFirst.values()][0]?.message.topic).toBe("task.decision_resolved");
    await tickOfflineOutbox(runtimeContext(harness));
    expect(reconnected.prompts.some((text) => text.includes("已批准执行：Continue running"))).toBe(
      true,
    );
    expect(activeOf(harness, workerId)?.decisionPending).toBe(false);
    expect(runtimeContext(harness).state.offlinePending.size).toBe(0);
    expect((await harness.tasks.get(taskId))?.status).toBe("running");
  });

  it("extends the offline lease from the persisted SSH budget when the target is unreachable", async () => {
    const { ctx, harness, profile, bridge } = await setupSsh({ offlineTickIntervalMs: 20 });
    await insertSshTargetConfig(ctx, 5_400_000);
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const leaseId = activeOf(harness, workerId)?.leaseId;
    expect(leaseId).toBeTruthy();
    bridge.getWorkerBridgeInfo = async () => {
      throw new Error("target unreachable");
    };
    await disconnectOffline(ctx, harness, taskId);
    const lease = await ctx.app.db
      .selectFrom("vm_leases")
      .selectAll()
      .where("id", "=", leaseId!)
      .executeTakeFirstOrThrow();
    const ttl = Date.parse(lease.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(5_400_000);
    expect(ttl).toBeLessThanOrEqual(5_465_000);
  });

  it("falls back to the default offline budget when the SSH target has no stored budget", async () => {
    const { ctx, harness, profile, bridge } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const leaseId = activeOf(harness, workerId)?.leaseId;
    expect(leaseId).toBeTruthy();
    bridge.getWorkerBridgeInfo = async () => {
      throw new Error("target unreachable");
    };
    await disconnectOffline(ctx, harness, taskId);
    const lease = await ctx.app.db
      .selectFrom("vm_leases")
      .selectAll()
      .where("id", "=", leaseId!)
      .executeTakeFirstOrThrow();
    const ttl = Date.parse(lease.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(7_200_000);
  });

  it("bans idle offline Workers from claiming while disconnected and restores subscription on reconnect", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 20,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const workerId = created.worker.id;
    await waitFor(() => {
      const active = activeOf(harness, workerId);
      return Boolean(active && active.offline && !active.taskId);
    }, "idle offline worker attached");
    expect((await harness.workers.getWorker(workerId))?.status).toBe("idle");

    await harness.outbox.append(
      "ssh.offline_disconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(
      () => activeOf(harness, workerId)?.disconnected === true,
      "idle offline worker marked disconnected",
    );
    expect(initial.unsubscribedCalls).toBeGreaterThanOrEqual(1);
    expect((await harness.workers.getWorker(workerId))?.status).toBe("idle");

    // Queue work on the target while the idle offline Worker is disconnected.
    const { task: queued } = await harness.tasks.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      originConversationId: ctx.conversationId,
      objective: "失联期间排队的任务",
      idempotencyKey: "idle-offline-claim-ban",
    });
    for (let i = 0; i < 3; i += 1) {
      await runWorkerTick(runtimeContext(harness));
      await delay(50);
    }
    const afterTicks = await harness.tasks.get(queued.id);
    expect(afterTicks?.status).toBe("queued");
    expect(afterTicks?.assignedWorkerId).toBeNull();
    expect(initial.prompts).toHaveLength(0);

    // Reconnect restores the idle Worker subscription without a task-bound lease.
    queue.push(reconnected);
    await harness.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(() => {
      const active = activeOf(harness, workerId);
      return Boolean(
        active &&
        !active.disconnected &&
        active.connection === reconnected &&
        reconnected.subscribedSessionId === active.sessionId,
      );
    }, "idle offline subscription restored");

    // Once subscription is restored, claiming works again for the queued task.
    await runWorkerTick(runtimeContext(harness));
    await waitFor(
      async () => (await harness.tasks.get(queued.id))?.status === "running",
      "queued task claimed after subscription restored",
    );
  });

  it("sweeps and resubscribes disconnected idle offline Workers even without a reconnect Outbox event", async () => {
    const initial = new FakeConnection();
    const reconnected = new FakeConnection();
    const queue: FakeConnection[] = [];
    const { ctx, harness, profile } = await setupSsh({
      connection: initial,
      connectorFactory: () => queue.shift() ?? initial,
      offlineTickIntervalMs: 60_000,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    const workerId = created.worker.id;
    await waitFor(
      () => Boolean(activeOf(harness, workerId)),
      "idle offline worker attached for sweep test",
    );
    const active = activeOf(harness, workerId)!;
    active.disconnected = true;
    active.disconnectedAt = Date.now() - 60_000;
    active.unsubscribe();

    queue.push(reconnected);
    runtimeContext(harness).state.lastOfflineSweepAt = 0;
    await tickOfflineOutbox(runtimeContext(harness));
    await waitFor(
      () => activeOf(harness, workerId)?.disconnected === false,
      "sweep restored idle offline worker",
    );
    expect(reconnected.subscribedSessionId).toBe(active.sessionId);
    expect(active.connection).toBe(reconnected);
  });

  it("delivers requeue rework instructions into the next claimed Worker prompt", async () => {
    const { ctx, harness, profile, connection } = await setupSsh({ offlineTickIntervalMs: 20 });
    const { taskId } = await startOfflineTask(ctx, harness, profile, "[hold] Original objective");
    // End first turn so Worker becomes idle (task blocked without offline completion).
    connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "blocked",
      "first offline turn blocked",
    );
    const requeued = await harness.tasks.requeue(taskId, {
      reworkInstruction: "补齐 report.txt 的 sha256 后重新提交 task_complete",
    });
    expect(requeued.status).toBe("queued");
    await waitFor(() => connection.prompts.length >= 2, "rework turn prompt sent");
    const lastPrompt = connection.prompts.at(-1)!;
    expect(lastPrompt).toContain("补齐 report.txt 的 sha256 后重新提交 task_complete");
    expect(lastPrompt).toContain("[hold] Original objective");
    expect(lastPrompt).toContain("上次执行结果未通过验收");
  });

  it("deduplicates text and tool journal events by turn across a restart", async () => {
    const verifier: OfflineCompletionVerifier = {
      verify: async () => ({
        summary: "verified",
        evidence: [{ type: "process", verified: true, detail: "ok" }],
        handoff: null,
        artifacts: [],
        artifactsPulled: false,
        artifactError: null,
      }),
    };
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineVerifier: verifier,
      offlineTickIntervalMs: 60_000,
    });
    void connection;
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    const turnId = activeOf(harness, workerId)?.turnId ?? "";
    expect(turnId).toBeTruthy();
    const turn = { turnId, taskId, executionAttempt: 1 };

    // Pre-crash tool events at explicit stream ids 5 and 6 (id 2 is vm_screenshot from prompt).
    connection.emit({ type: "tool_started", toolName: "bash", input: { command: "ls" } }, 5);
    connection.emit({ type: "tool_finished", toolName: "bash", output: {}, isError: false }, 6);
    await waitFor(async () => {
      const rows = await ctx.app.db
        .selectFrom("task_events")
        .select("id")
        .where("task_id", "=", taskId)
        .where("type", "in", ["worker.tool_started", "worker.tool_finished"])
        .execute();
      return rows.length === 3;
    }, "pre-crash tool events persisted");

    // A different session reusing eventId 8 must NOT block the new session's id 8.
    await ctx.app.db
      .insertInto("task_events")
      .values({
        task_id: taskId,
        type: "worker.tool_started",
        payload_json: JSON.stringify({
          toolName: "other_session_tool",
          eventId: 8,
          sessionId: "previous-session",
        }),
        created_at: new Date().toISOString(),
      })
      .execute();

    harness.service.onModuleDestroy();
    const reconnected = new FakeConnection();
    const at = new Date().toISOString();
    const journalEvent = (id: number, data: WorkerEngineEvent): SessionJournalRecord => ({
      id,
      at,
      sessionId: "fake-session",
      kind: "event",
      data,
    });
    reconnected.journalRecords = [
      journalEvent(1, { type: "text_delta", delta: "working", turn }),
      journalEvent(2, {
        type: "tool_started",
        toolName: "vm_screenshot",
        input: {},
        turn,
      }),
      journalEvent(3, {
        type: "tool_started",
        toolName: "old_turn_tool",
        input: {},
        turn: { turnId: "older-turn", taskId, executionAttempt: 1 },
      }),
      journalEvent(4, {
        type: "text_delta",
        delta: "OLD_TURN_TEXT",
        turn: { turnId: "older-turn", taskId, executionAttempt: 1 },
      }),
      journalEvent(5, {
        type: "tool_started",
        toolName: "bash",
        input: { command: "ls" },
        turn,
      }),
      journalEvent(6, {
        type: "tool_finished",
        toolName: "bash",
        output: {},
        isError: false,
        turn,
      }),
      journalEvent(7, { type: "text_delta", delta: "mid-part", turn }),
      journalEvent(8, { type: "tool_started", toolName: "read", input: {}, turn }),
      journalEvent(9, {
        type: "tool_finished",
        toolName: "read",
        output: {},
        isError: false,
        turn,
      }),
      journalEvent(10, {
        type: "completion_requested",
        request: {
          requestId: "complete-restart-dedupe",
          summary: "done offline",
          evidence: [{ type: "process", name: "tests" }],
        },
        turn,
      }),
    ];
    const restartedBridge = makeBridge(preflightExec()).bridge;
    const restarted = await createHarness({
      ctx,
      connection: reconnected,
      connectorFactory: () => reconnected,
      sshTargets: restartedBridge,
      offlineVerifier: verifier,
      offlineTickIntervalMs: 60_000,
    });
    active = restarted;
    await waitFor(async () => {
      const current = await restarted.tasks.get(taskId);
      return (
        current?.status === "awaiting_acceptance" &&
        activeOf(restarted, workerId)?.recovering === false
      );
    }, "journal replayed after restart");

    const startedRows = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.tool_started")
      .orderBy("id", "asc")
      .execute();
    const startedNames = startedRows.map(
      (row) => (JSON.parse(row.payload_json) as { toolName: string }).toolName,
    );
    expect(startedNames).toEqual(["vm_screenshot", "bash", "other_session_tool", "read"]);
    expect(startedNames).not.toContain("old_turn_tool");
    const finishedRows = await ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", taskId)
      .where("type", "=", "worker.tool_finished")
      .orderBy("id", "asc")
      .execute();
    const finishedNames = finishedRows.map(
      (row) => (JSON.parse(row.payload_json) as { toolName: string }).toolName,
    );
    expect(finishedNames).toEqual(["bash", "read"]);

    // Finish the turn so rebuilt current-turn text flushes to conversation once.
    reconnected.emit({ type: "turn_finished", turn }, 11);
    await waitFor(
      async () => (await restarted.workers.getWorker(workerId))?.status === "idle",
      "worker idle after replayed turn finished",
    );
    const assistantMessages = await ctx.app.db
      .selectFrom("conversation_messages")
      .select(["content", "idempotency_key"])
      .where("task_id", "=", taskId)
      .where("role", "=", "assistant")
      .execute();
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.content).toBe("workingmid-part");
    expect(assistantMessages[0]?.content).not.toContain("OLD_TURN_TEXT");
    expect(assistantMessages[0]?.idempotency_key).toContain("turn-summary:");
  });

  it("retries unreachable offline evidence verification with backoff and keeps awaiting acceptance until verified", async () => {
    let allowSuccess = false;
    let verifyCalls = 0;
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        if (!allowSuccess) {
          throw new Error("ssh tunnel down");
        }
        return {
          summary: "verified after target recovered",
          evidence: [{ type: "process", verified: true, detail: "process running" }],
          handoff: { done: "d", left: "l", where: "w", gotchas: "g", next: "n" },
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
      offlineVerificationRetryMs: 40,
    });
    const { workerId, taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-unreachable-retry",
        summary: "服务已部署",
        evidence: [{ type: "process", name: "my-service" }],
        handoff: { done: "raw", left: "raw", where: "raw", gotchas: "raw", next: "raw" },
      },
    });
    await waitFor(async () => {
      const task = await harness.tasks.get(taskId);
      return (
        task?.status === "awaiting_acceptance" &&
        (task.result as { unreachable?: boolean } | null)?.unreachable === true
      );
    }, "task awaiting acceptance with unreachable evidence");

    const callsBefore = verifyCalls;
    await delay(250);
    // Background verification retried with backoff while task stayed awaiting_acceptance.
    expect(verifyCalls).toBeGreaterThan(callsBefore);
    const stillWaiting = await harness.tasks.get(taskId);
    expect(stillWaiting?.status).toBe("awaiting_acceptance");
    expect(stillWaiting?.result).toMatchObject({ verified: false, unreachable: true });
    expect((await harness.workers.getWorker(workerId))?.status).not.toBe("failed");
    const handoffsBefore = await ctx.app.db
      .selectFrom("task_handoffs")
      .select("id")
      .where("task_id", "=", taskId)
      .execute();
    expect(handoffsBefore).toHaveLength(0);

    allowSuccess = true;
    await waitFor(async () => {
      const task = await harness.tasks.get(taskId);
      return isOfflineCompletionResult(task?.result) && task.result.verified === true;
    }, "unreachable evidence eventually verified");
    const finalTask = await harness.tasks.get(taskId);
    expect(finalTask?.status).toBe("awaiting_acceptance");
    expect((finalTask?.result as { unreachable?: boolean }).unreachable).toBe(false);
    expect(
      isOfflineCompletionResult(finalTask?.result) && finalTask?.result.evidence[0]?.verified,
    ).toBe(true);
    await waitFor(async () => {
      const handoffs = await ctx.app.db
        .selectFrom("task_handoffs")
        .select("content_json")
        .where("task_id", "=", taskId)
        .execute();
      return handoffs.length === 1;
    }, "handoff persisted after verified retry");
    const handoff = await ctx.app.db
      .selectFrom("task_handoffs")
      .select("content_json")
      .where("task_id", "=", taskId)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(handoff.content_json)).toMatchObject({ done: "d" });
  });

  it("does not retry definitive offline evidence failures as unreachable", async () => {
    let verifyCalls = 0;
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        return {
          summary: "远端文件 SHA 不匹配",
          evidence: [{ type: "file", verified: false, detail: "sha mismatch" }],
          handoff: null,
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const { ctx, harness, connection, profile } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
      offlineVerificationRetryMs: 20,
    });
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-definitive-fail",
        summary: "done",
        evidence: [{ type: "file", path: "/home/worker/workspace/a.txt", sha256: "b".repeat(64) }],
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "awaiting_acceptance",
      "definitive failure awaiting acceptance",
    );
    expect((await harness.tasks.get(taskId))?.result).toMatchObject({ verified: false });
    expect((await harness.tasks.get(taskId))?.result).not.toMatchObject({ unreachable: true });
    await delay(200);
    expect(verifyCalls).toBe(1);
  });

  it("does not retry validation_failed offline completion errors as unreachable", async () => {
    let verifyCalls = 0;
    const verifier: OfflineCompletionVerifier = {
      verify: async () => {
        verifyCalls += 1;
        throw new PersistenceError("validation_failed", "完成证据格式无效");
      },
    };
    const { harness, connection, profile, ctx } = await setupSsh({
      offlineVerifier: verifier,
      offlineTickIntervalMs: 20,
      offlineVerificationRetryMs: 20,
    });
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-invalid-input",
        summary: "done",
        evidence: [{ type: "process", name: "bad" }],
      },
    });
    await waitFor(
      async () => (await harness.tasks.get(taskId))?.status === "awaiting_acceptance",
      "validation_failed completion awaiting acceptance",
    );
    expect((await harness.tasks.get(taskId))?.result).not.toMatchObject({ unreachable: true });
    await delay(150);
    expect(verifyCalls).toBe(1);
  });

  it("retries persisted unreachable offline evidence verification across restarts on reconnect", async () => {
    const verifier1: OfflineCompletionVerifier = {
      verify: async () => {
        throw new PersistenceError("unavailable", "目标暂时不可达");
      },
    };
    const initial = new FakeConnection();
    const { ctx, harness, connection, profile } = await setupSsh({
      connection: initial,
      offlineVerifier: verifier1,
      offlineTickIntervalMs: 20,
      offlineVerificationRetryMs: 60_000,
    });
    void connection;
    const { taskId } = await startOfflineTask(ctx, harness, profile);
    connection.emit({
      type: "completion_requested",
      request: {
        requestId: "complete-restart-unreachable",
        summary: "完成部署",
        evidence: [{ type: "process", name: "svc" }],
      },
    });
    await waitFor(async () => {
      const task = await harness.tasks.get(taskId);
      return (task?.result as { unreachable?: boolean } | null)?.unreachable === true;
    }, "unreachable completion persisted before restart");
    await waitFor(async () => {
      const rows = await ctx.app.db
        .selectFrom("task_events")
        .select("id")
        .where("task_id", "=", taskId)
        .where("type", "=", "worker.offline_verification_pending")
        .execute();
      return rows.length === 1;
    }, "verification retry schedule event persisted");
    harness.service.onModuleDestroy();

    let restartedVerifyCalls = 0;
    const verifier2: OfflineCompletionVerifier = {
      verify: async () => {
        restartedVerifyCalls += 1;
        return {
          summary: "重启后核验通过",
          evidence: [{ type: "process", verified: true, detail: "running" }],
          handoff: null,
          artifacts: [],
          artifactsPulled: false,
          artifactError: null,
        };
      },
    };
    const idleConn = new FakeConnection();
    const restartedBridge = makeBridge(preflightExec()).bridge;
    const restarted = await createHarness({
      ctx,
      connection: idleConn,
      connectorFactory: () => idleConn,
      sshTargets: restartedBridge,
      offlineVerifier: verifier2,
      offlineTickIntervalMs: 20,
      offlineVerificationRetryMs: 60_000,
    });
    active = restarted;
    await restarted.outbox.append(
      "ssh.offline_reconnected",
      { targetId: ctx.vmId },
      new Date().toISOString(),
    );
    await waitFor(async () => {
      const task = await restarted.tasks.get(taskId);
      return isOfflineCompletionResult(task?.result) && task.result.verified === true;
    }, "unreachable evidence verified after restart reconnect");
    expect(restartedVerifyCalls).toBeGreaterThanOrEqual(1);
    expect((await restarted.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
  });
});

describe("WorkerRuntimeService shared capabilities and memory admission", () => {
  const GiB = 1024 ** 3;

  function profileService(ctx: TestContext): AgentProfileService {
    return new AgentProfileService(
      new AgentProfileRepository(ctx.app.db),
      new ModelProviderService(ctx.app.db),
    );
  }

  function memoryHeartbeat(availableBytes: number): GuestHeartbeat {
    return {
      status: "ok",
      protocolVersion: "0.1.0",
      agentVersion: "test",
      now: new Date().toISOString(),
      uptimeSeconds: 1,
      compatible: true,
      desktopAvailable: true,
      memory: { totalBytes: 8 * GiB, availableBytes, source: "proc_meminfo" },
    };
  }

  async function waitIdle(harness: Harness, workerId: string): Promise<void> {
    await waitFor(
      async () => (await harness.service.get(workerId)).worker.status === "idle",
      "idle",
    );
  }

  async function archiveWhenIdle(harness: Harness, workerId: string): Promise<void> {
    await waitIdle(harness, workerId);
    await harness.service.archive(workerId);
  }

  it("sends memoryAdmission with a non-zero default estimate on create, native/summary resume and fallback", async () => {
    const ctx = await createTestContext();
    const profiles = profileService(ctx);
    const connection = new FakeConnection();
    const harness = await createHarness({
      ctx,
      connection,
      profiles,
      guestHeartbeat: async () => memoryHeartbeat(4 * GiB),
    });
    active = harness;
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: GiB })
      .where("id", "=", ctx.vmId)
      .execute();

    const created = await harness.service.create({ projectId: ctx.projectId, vmId: ctx.vmId });
    const expectedAdmission = {
      estimateBytes: DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
      reserveBytes: GiB,
    };
    expect(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES).toBeGreaterThan(0);
    expect(harness.connection.specs[0]?.memoryAdmission).toEqual(expectedAdmission);

    await archiveWhenIdle(harness, created.worker.id);
    const nativeResumed = await harness.service.resume(created.worker.id, { mode: "native" });
    expect(nativeResumed.restoreMode).toBe("native");
    expect(harness.connection.resumeCalls).toHaveLength(1);

    await archiveWhenIdle(harness, created.worker.id);
    const summaryResumed = await harness.service.resume(created.worker.id, { mode: "summary" });
    expect(summaryResumed.restoreMode).toBe("summary");

    await archiveWhenIdle(harness, created.worker.id);
    harness.connection.resumeError = new Error("native session corrupted");
    const fallbackResumed = await harness.service.resume(created.worker.id, { mode: "auto" });
    expect(fallbackResumed.restoreMode).toBe("summary");
    expect(harness.connection.resumeCalls).toHaveLength(2);
    expect(harness.connection.startSessionCalls).toBe(3);

    // create startSession + native resume + summary startSession + failed auto resume + fallback startSession
    expect(harness.connection.specs).toHaveLength(5);
    for (const spec of harness.connection.specs) {
      expect(spec.memoryAdmission).toEqual(expectedAdmission);
      expect(spec.capabilities).toEqual(["computer_use"]);
    }
    await waitIdle(harness, created.worker.id);
  }, 20_000);

  it("applies the default estimate to unmeasured profiles and missing profiles on create", async () => {
    const ctx = await createTestContext();
    const profiles = profileService(ctx);
    let available = 1.5 * GiB;
    const harness = await createHarness({
      ctx,
      profiles,
      guestHeartbeat: async () => memoryHeartbeat(available),
    });
    active = harness;
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: GiB })
      .where("id", "=", ctx.vmId)
      .execute();
    const zeroEstimate = await profiles.create({
      name: "零估算档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 0,
    });

    // usable = 1.5 GiB - 1 GiB = 0.5 GiB < 1 GiB default estimate.
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: zeroEstimate.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("目标可用内存不足"),
    });
    expect(harness.connection.startSessionCalls).toBe(0);
    expect(await harness.workers.listByProject(ctx.projectId)).toEqual([]);

    // Without any profile service the default estimate still applies.
    harness.service.onModuleDestroy();
    const bareHarness = await createHarness({
      ctx,
      guestHeartbeat: async () => memoryHeartbeat(available),
    });
    active = bareHarness;
    await expect(
      bareHarness.service.create({ projectId: ctx.projectId, vmId: ctx.vmId }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(bareHarness.connection.startSessionCalls).toBe(0);

    // Enough memory above the reserve admits the default estimate.
    available = 3 * GiB;
    const created = await bareHarness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
    });
    expect(bareHarness.connection.specs[0]?.memoryAdmission).toEqual({
      estimateBytes: DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
      reserveBytes: GiB,
    });
    expect(created.worker.agentProfileId).toBeNull();
  }, 20_000);

  it("enforces target memory admission on native, summary and auto resume before starting a session", async () => {
    const ctx = await createTestContext();
    const profiles = profileService(ctx);
    let available = 6 * GiB;
    const connection = new FakeConnection();
    const harness = await createHarness({
      ctx,
      connection,
      profiles,
      guestHeartbeat: async () => memoryHeartbeat(available),
    });
    active = harness;
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: GiB })
      .where("id", "=", ctx.vmId)
      .execute();
    const profile = await profiles.create({
      name: "两吉估算档案",
      engineType: "pi-rpc",
      memoryEstimateBytes: 2 * GiB,
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(harness.connection.specs[0]?.memoryAdmission).toEqual({
      estimateBytes: 2 * GiB,
      reserveBytes: GiB,
    });
    await harness.service.archive(created.worker.id);

    available = 2 * GiB; // usable = 1 GiB < 2 GiB estimate
    const specsBefore = connection.specs.length;
    for (const mode of ["native", "summary", "auto"] as const) {
      await expect(harness.service.resume(created.worker.id, { mode })).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("目标可用内存不足"),
      });
    }
    expect(connection.specs).toHaveLength(specsBefore);
    expect(connection.resumeCalls).toHaveLength(0);
    expect(connection.startSessionCalls).toBe(1);
    expect((await harness.workers.getWorker(created.worker.id))?.status).toBe("archived");

    available = 4 * GiB;
    const resumed = await harness.service.resume(created.worker.id, { mode: "summary" });
    expect(resumed.restoreMode).toBe("summary");
    expect(connection.specs.at(-1)?.memoryAdmission).toEqual({
      estimateBytes: 2 * GiB,
      reserveBytes: GiB,
    });
    await waitIdle(harness, created.worker.id);
  }, 20_000);

  it("keeps profile and persisted browser capabilities across create and all resume modes", async () => {
    const ctx = await createTestContext();
    const profiles = profileService(ctx);
    const connection = new FakeConnection();
    const harness = await createHarness({
      ctx,
      connection,
      profiles,
      guestHeartbeat: async () => memoryHeartbeat(4 * GiB),
    });
    active = harness;
    const profile = await profiles.create({
      name: "浏览器档案",
      engineType: "pi-rpc",
      capabilities: ["browser"],
    });
    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(created.worker.capabilitySet).toEqual(["computer_use", "browser"]);
    expect(connection.specs[0]?.capabilities).toEqual(["computer_use", "browser"]);

    await archiveWhenIdle(harness, created.worker.id);
    await harness.service.resume(created.worker.id, { mode: "native" });
    expect(connection.specs.at(-1)?.capabilities).toEqual(["computer_use", "browser"]);

    await archiveWhenIdle(harness, created.worker.id);
    await harness.service.resume(created.worker.id, { mode: "summary" });
    expect(connection.specs.at(-1)?.capabilities).toEqual(["computer_use", "browser"]);

    // Even if the profile is later edited to drop browser, resume preserves the Worker's browser grant.
    await profiles.update(profile.id, { capabilities: [] });
    await archiveWhenIdle(harness, created.worker.id);
    await harness.service.resume(created.worker.id, { mode: "native" });
    expect(connection.specs.at(-1)?.capabilities).toEqual(["computer_use", "browser"]);
    await waitIdle(harness, created.worker.id);
  }, 20_000);

  it("shares SSH browser probing and browser capability between create and native/summary resume", async () => {
    const ctx = await createTestContext();
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ target_kind: "ssh" })
      .where("id", "=", ctx.vmId)
      .execute();
    const profiles = profileService(ctx);
    const connection = new FakeConnection();
    connection.features = ["workspace_broker"];
    let browserAvailable = true;
    let probeCount = 0;
    const bridge: WorkerSshBridge = {
      ensureRunning: async () => undefined,
      getWorkerBridgeInfo: async () => ({
        localWorkerPort: 19_002,
        storageRoot: "/tmp/ssh-browser",
        tokenFile: "/tmp/ssh-browser/worker-rpc.token",
        modelBrokerBaseUrl: "http://127.0.0.1:17011",
        workspaceBrokerBaseUrl: "http://127.0.0.1:17012",
        shellPath: "/bin/bash",
        offlineBudgetMs: 3_600_000,
      }),
      exec: async (_targetId, command) => {
        if (command.includes("command -v")) {
          probeCount += 1;
          return browserAvailable
            ? { code: 0, stdout: "/usr/bin/chromium\n", stderr: "" }
            : { code: 1, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: `unexpected command: ${command}` };
      },
    };
    const harness = await createHarness({ ctx, connection, profiles, sshTargets: bridge });
    active = harness;
    const profile = await profiles.create({
      name: "SSH 浏览器档案",
      engineType: "pi-rpc",
      capabilities: ["browser"],
    });

    const created = await harness.service.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      agentProfileId: profile.id,
    });
    expect(probeCount).toBe(1);
    expect(connection.specs[0]?.capabilities).toEqual(["remote_workspace", "browser"]);
    expect(created.worker.capabilitySet).toEqual(["remote_workspace", "browser"]);

    // Create with browser on a browserless SSH target fails before creating a Worker row.
    browserAvailable = false;
    await expect(
      harness.service.create({
        projectId: ctx.projectId,
        vmId: ctx.vmId,
        agentProfileId: profile.id,
        forceNew: true,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("没有可用的浏览器"),
    });
    expect(await harness.workers.listByProject(ctx.projectId)).toHaveLength(1);

    // Resume refuses a browserless SSH target before calling resume/startSession.
    await harness.service.archive(created.worker.id);
    const specsBefore = connection.specs.length;
    await expect(
      harness.service.resume(created.worker.id, { mode: "native" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      harness.service.resume(created.worker.id, { mode: "summary" }),
    ).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("浏览器") });
    expect(connection.specs).toHaveLength(specsBefore);
    expect(connection.resumeCalls).toHaveLength(0);
    expect((await harness.workers.getWorker(created.worker.id))?.status).toBe("archived");

    browserAvailable = true;
    await harness.service.resume(created.worker.id, { mode: "native" });
    expect(connection.specs.at(-1)?.capabilities).toEqual(["remote_workspace", "browser"]);
    expect(probeCount).toBe(5); // 2 create probes + 2 refused resumes + 1 native resume

    await archiveWhenIdle(harness, created.worker.id);
    await harness.service.resume(created.worker.id, { mode: "summary" });
    expect(connection.specs.at(-1)?.capabilities).toEqual(["remote_workspace", "browser"]);
    expect(probeCount).toBe(6);
    await waitIdle(harness, created.worker.id);
  }, 20_000);

  it("exposes live Worker turn activity and clears it after finish and abort", async () => {
    const harness = await createHarness();
    active = harness;
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await harness.service.prompt(created.worker.id, { text: "[hold] Inspect desktop" });
    await waitFor(
      async () =>
        (await harness.service.get(created.worker.id)).activity?.lastTool === "vm_screenshot",
      "worker tool in flight",
    );
    const running = await harness.service.get(created.worker.id);
    expect(running.activity).toMatchObject({
      turnId: expect.any(String),
      lastTool: "vm_screenshot",
      partialText: "working",
      partialTextTruncated: false,
    });
    expect(Number.isFinite(Date.parse(running.activity!.startedAt))).toBe(true);

    harness.connection.emit({
      type: "tool_finished",
      toolName: "vm_screenshot",
      output: {},
      isError: false,
    });
    await waitFor(
      async () =>
        ((await harness.service.get(created.worker.id)).activity?.lastTool ?? null) === null,
      "worker tool finished",
    );
    harness.connection.emit({ type: "text_delta", delta: " more" });
    await waitFor(
      async () =>
        ((await harness.service.get(created.worker.id)).activity?.partialText ?? "").includes(
          "working more",
        ),
      "worker activity delta",
    );
    harness.connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => ((await harness.service.get(created.worker.id)).activity ?? null) === null,
      "worker activity cleared after finish",
    );
    await waitFor(
      async () => (await harness.workers.getWorker(created.worker.id))?.status === "idle",
      "worker idle after finish",
    );

    await harness.service.prompt(created.worker.id, { text: "[hold] Abort me" });
    await waitFor(
      async () =>
        (await harness.service.get(created.worker.id)).activity?.lastTool === "vm_screenshot",
      "worker activity before abort",
    );
    const aborted = await harness.service.abort(created.worker.id);
    expect(aborted.activity ?? null).toBeNull();
  });

  it("throttles worker activity hints during a delta burst and flushes the trailing hint", async () => {
    const harness = await createHarness();
    active = harness;
    const countHints = async (): Promise<number> => {
      const row = await harness.ctx.app.db
        .selectFrom("outbox")
        .select((builder) => builder.fn.countAll<number>().as("count"))
        .where("topic", "=", "activity")
        .executeTakeFirstOrThrow();
      return Number(row.count ?? 0);
    };
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
    });
    await harness.service.prompt(created.worker.id, { text: "[hold] Burst" });
    await waitFor(async () => (await countHints()) >= 1, "leading worker hint");
    await waitFor(
      async () =>
        (await harness.service.get(created.worker.id)).activity?.lastTool === "vm_screenshot",
      "worker prompt events applied",
    );
    const beforeBurst = await countHints();

    for (let index = 0; index < 200; index += 1) {
      harness.connection.emit({ type: "text_delta", delta: ` token-${index}` });
    }
    await waitFor(async () => (await countHints()) > beforeBurst, "trailing worker hint");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const duringBurst = (await countHints()) - beforeBurst;
    expect(duringBurst).toBeGreaterThanOrEqual(1);
    expect(duringBurst).toBeLessThanOrEqual(4);
    expect(await countHints()).toBeLessThan(20);
    expect((await harness.service.get(created.worker.id)).activity?.partialText).toContain(
      "token-199",
    );

    harness.connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => ((await harness.service.get(created.worker.id)).activity ?? null) === null,
      "worker activity cleared after burst",
    );
    await waitFor(
      async () => (await harness.workers.getWorker(created.worker.id))?.status === "idle",
      "worker idle after burst",
    );
    const settled = await countHints();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await countHints()).toBe(settled);
  });
});

function connectionSpec(harness: Harness): WorkerSessionSpec | undefined {
  return harness.connection.specs[0];
}
