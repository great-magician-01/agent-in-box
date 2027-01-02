import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type SessionJournalPage,
  type WorkerInput,
  type WorkerRpcMetrics,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
  type WorkerTurnContext,
} from "@agent-in-box/agent-runtime";
import type { GuestHeartbeat } from "@agent-in-box/protocol";
import { ModelProviderService } from "../../models/model-provider.service";
import type { ModelBrokerService } from "../../models/model-broker.service";
import { ModelTokenService } from "../../models/model-token.service";
import type { CuaBrokerService } from "../../computer-use/cua-broker.service";
import type { CuaExecutionService } from "../../computer-use/cua-execution.service";
import { CuaTokenService } from "../../computer-use/cua-token.service";
import { createTestContext, type TestContext } from "../../persistence/testing/fixtures";
import { LeaseRepository } from "../../persistence/repositories/lease-repository";
import { OutboxRepository } from "../../persistence/repositories/outbox-repository";
import { TaskRepository } from "../../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../../persistence/repositories/worker-repository";
import { AgentProfileRepository } from "../../persistence/repositories/agent-profile-repository";
import { LeaseService } from "../../persistence/services/lease-service";
import { TaskService } from "../../persistence/services/task-service";
import { SettingsService } from "../../settings/settings.service";
import type { SupervisorClient } from "../../vms/supervisor.client";
import type { GuestService } from "../../vms/guest.service";
import type { DatabaseService } from "../../persistence/database.service";
import { AgentProfileService } from "../../agents/agent-profile.service";
import { PeriodicTask } from "../../runtime/periodic-task";
import { WorkerRegistryService } from "../worker-registry.service";
import { DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES, effectiveMemoryEstimateBytes } from "./admission";
import { attach } from "./lifecycle";
import {
  MAX_MEMORY_ESTIMATE_BYTES,
  MAX_MEMORY_RSS_SAMPLES,
  MEMORY_PRESSURE_CHECK_INTERVAL_MS,
  MEMORY_PRESSURE_MAX_RECLAIM_PER_PASS,
  MEMORY_PRESSURE_RECLAIM_COOLDOWN_MS,
  MEMORY_PRESSURE_USABLE_FLOOR_BYTES,
  MEMORY_RSS_SAMPLE_INTERVAL_MS,
  MIN_MEMORY_RSS_SAMPLES_FOR_P95,
  appendMemoryRssSample,
  computeMemoryRssP95,
  evaluateTargetMemoryPressure,
  isMemoryPressureReclaimCandidate,
  nearestRankPercentile,
  parseMemoryRssSamples,
  reclaimMemoryPressureIdleWorkers,
  recordMemoryRssSamples,
  runMemoryPressureMaintenance,
  singleSessionProcessRssBytes,
} from "./memory-pressure";
import { resumeWorker } from "./resume";
import type {
  ActiveWorker,
  WorkerGuestConnection,
  WorkerRuntimeContext,
  WorkerSshBridge,
} from "./types";

const archiveSpy = vi.hoisted(() => ({
  calls: [] as Array<{
    workerId: string;
    options?: { source?: string | undefined; reason?: string | undefined } | undefined;
  }>,
}));

vi.mock("./archive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./archive")>();
  return {
    ...actual,
    archiveWorker: async (
      ...args: Parameters<typeof actual.archiveWorker>
    ): Promise<Awaited<ReturnType<typeof actual.archiveWorker>>> => {
      archiveSpy.calls.push({ workerId: args[1], options: args[2] });
      return actual.archiveWorker(...args);
    },
  };
});

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

class FakeConnection implements WorkerGuestConnection {
  metrics?: () => Promise<WorkerRpcMetrics>;
  readonly archiveSessions: string[] = [];
  readonly startSessionSpecs: WorkerSessionSpec[] = [];
  readonly resumeRefs: string[] = [];
  readonly prompts: string[] = [];
  abortCalls = 0;
  archiveError: Error | null = null;
  readonly summary: string;

  constructor(
    readonly sessionId: string,
    options: { metrics?: () => Promise<WorkerRpcMetrics>; summary?: string } = {},
  ) {
    if (options.metrics) this.metrics = options.metrics;
    this.summary = options.summary ?? "guest summary after memory pressure";
  }

  async handshake() {
    return {
      protocolVersion: "0.1.0",
      engineType: "pi-rpc",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      compatible: true,
    };
  }

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startSessionSpecs.push(spec);
    return {
      sessionId: this.sessionId,
      archiveRef: `/guest/sessions/${this.sessionId}.jsonl`,
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
    };
  }

  async resume(archiveRef: string, spec: WorkerSessionSpec) {
    this.resumeRefs.push(archiveRef);
    this.startSessionSpecs.push(spec);
    return {
      sessionId: this.sessionId,
      archiveRef: `/guest/sessions/${this.sessionId}.jsonl`,
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      mode: "native",
    };
  }

  async prompt(_sessionId: string, input: WorkerInput): Promise<void> {
    this.prompts.push(input.text);
  }

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(_sessionId: string, _expectedTurn?: WorkerTurnContext): Promise<void> {
    void _sessionId;
    void _expectedTurn;
    this.abortCalls += 1;
  }

  async close(): Promise<void> {}

  async archive(sessionId: string) {
    this.archiveSessions.push(sessionId);
    if (this.archiveError) throw this.archiveError;
    return {
      archiveRef: `/guest/backups/${sessionId}-${this.archiveSessions.length}.jsonl`,
      summary: this.summary,
    };
  }

  async session(): Promise<unknown> {
    return { status: "active" };
  }

  subscribe(): () => void {
    return () => undefined;
  }

  async journal(): Promise<SessionJournalPage> {
    return { records: [], oldestId: 0, latestId: 0 };
  }
}

function heartbeatWithMemory(availableBytes: number, totalBytes = 16 * GiB): GuestHeartbeat {
  return {
    status: "ok",
    protocolVersion: "1",
    agentVersion: "1.0.0",
    now: new Date().toISOString(),
    uptimeSeconds: 60,
    compatible: true,
    desktopAvailable: true,
    memory: { totalBytes, availableBytes, source: "proc_meminfo" },
  };
}

interface RuntimeHarness {
  testCtx: TestContext;
  ctx: WorkerRuntimeContext;
  profiles: AgentProfileService;
  profileRepo: AgentProfileRepository;
  clock: { nowMs: number };
  logs: { warn: string[]; debug: string[] };
  heartbeatCalls: string[];
  connectionsByWorker: Map<string, FakeConnection>;
  connectorConnections: FakeConnection[];
  addWorker(options?: AddWorkerOptions): Promise<{
    workerId: string;
    active: ActiveWorker;
    connection: FakeConnection;
  }>;
  close(): Promise<void>;
}

interface AddWorkerOptions {
  status?: "idle" | "running" | "starting";
  taskId?: string | null;
  dbCurrentTaskId?: string | null;
  leaseId?: string | null;
  turnId?: string | null;
  contextInjection?: boolean;
  aborting?: boolean;
  offline?: boolean;
  capabilitySet?: string[];
  agentProfileId?: string | null;
  engineType?: string;
  connection?: FakeConnection;
  metrics?: () => Promise<WorkerRpcMetrics>;
  lastActiveAt?: string;
  vmId?: string;
}

async function createRuntimeHarness(
  options: {
    lifecyclePolicy?: { autoArchiveEnabled: boolean; idleTimeoutMs: number };
    guestHeartbeat?: (vmId: string) => Promise<GuestHeartbeat>;
    availableBytes?: number;
    reserveBytes?: number;
  } = {},
): Promise<RuntimeHarness> {
  const testCtx = await createTestContext();
  const db = testCtx.app.db;
  await db
    .updateTable("vm_instances")
    .set({
      power_state: "running",
      guest_health: "healthy",
      memory_reserve_bytes: options.reserveBytes ?? 0,
    })
    .where("id", "=", testCtx.vmId)
    .execute();

  const outbox = new OutboxRepository(db);
  const workers = new WorkerRepository(db);
  const archives = new WorkerArchiveRepository(db);
  const tasks = new TaskService(db, new TaskRepository(db), outbox, {
    artifactRoot: path.join(testCtx.dir, "artifacts"),
  });
  const leaseRepository = new LeaseRepository(db);
  const leases = new LeaseService(db, leaseRepository);
  const settings = new SettingsService(db);
  const providers = new ModelProviderService(db, settings);
  await providers.upsert("mock", {
    baseUrl: "https://models.example.test/v1",
    api: "openai-completions",
    credentialProviderId: "mock",
    models: [{ id: "mock-model" }],
    enabled: true,
  });
  await settings.updateModelSelection({
    router: { providerId: "mock", model: "mock-model" },
    worker: { providerId: "mock", model: "mock-model" },
  });
  const profileRepo = new AgentProfileRepository(db);
  const profiles = new AgentProfileService(profileRepo, providers);
  const tokens = new ModelTokenService(db, { ttlMs: 60_000 });
  const cuaTokens = new CuaTokenService(db, { ttlMs: 60_000 });
  const registry = new WorkerRegistryService(db, workers, archives, tasks, outbox);

  const logs = { warn: [] as string[], debug: [] as string[] };
  const logger = {
    log: () => undefined,
    warn: (message: unknown) => logs.warn.push(String(message)),
    debug: (message: unknown) => logs.debug.push(String(message)),
    error: () => undefined,
    verbose: () => undefined,
  } as unknown as Logger;

  const clock = { nowMs: Date.parse("2027-01-01T00:00:00.000Z") };
  const heartbeatCalls: string[] = [];
  const guest = {
    heartbeat: async (vmId: string): Promise<GuestHeartbeat> => {
      heartbeatCalls.push(vmId);
      if (options.guestHeartbeat) return options.guestHeartbeat(vmId);
      return heartbeatWithMemory(options.availableBytes ?? 8 * GiB);
    },
    observe: async () => {
      throw new Error("unexpected guest.observe in memory-pressure tests");
    },
    desktop: async () => {
      throw new Error("unexpected guest.desktop in memory-pressure tests");
    },
  } as unknown as GuestService;

  const tickTask = new PeriodicTask({
    name: "memory-pressure.test",
    intervalMs: 60_000,
    logger,
    task: async () => undefined,
  });
  const connectorConnections: FakeConnection[] = [];
  const connectionsByWorker = new Map<string, FakeConnection>();

  const ctx: WorkerRuntimeContext = {
    logger,
    state: {
      active: new Map(),
      lastTouchAt: new Map(),
      busyWorkers: new Set(),
      ticking: false,
      stopped: false,
      lastIdleCheckAt: 0,
      offlineOutboxCursor: 0,
      offlineStartupBoundaryId: 0,
      offlineOutboxBackfillDone: false,
      lastOfflineSweepAt: 0,
      offlinePending: new Map(),
    },
    db,
    workers,
    outbox,
    tasks,
    leases,
    leaseRepository,
    supervisor: {
      get: async (id: string) => ({
        id,
        powerState: "running",
        workerHostPort: 19000,
        guestHostPort: 18000,
      }),
    } as unknown as SupervisorClient,
    providers,
    tokens,
    broker: { port: 6719 } as unknown as ModelBrokerService,
    cuaTokens,
    cua: {} as unknown as CuaExecutionService,
    cuaBrokerService: {
      guestBaseUrl: () => "http://10.0.2.2:6720",
    } as unknown as CuaBrokerService,
    archives,
    registry,
    guest,
    database: { layout: { archives: path.join(testCtx.dir, "archives") } } as DatabaseService,
    settings,
    profiles,
    connectorFactory: () => {
      const connection = new FakeConnection(`resumed-${connectorConnections.length + 1}`);
      connectorConnections.push(connection);
      return connection;
    },
    tickTask,
    tickIntervalMs: 750,
    heartbeatIntervalMs: 10_000,
    heartbeatFailureThreshold: 3,
    now: () => new Date(clock.nowMs),
    systemPrompt: "test system prompt",
    lifecyclePolicyOverride: options.lifecyclePolicy ?? {
      autoArchiveEnabled: false,
      idleTimeoutMs: 30 * 60_000,
    },
    idleCheckIntervalMs: 10_000,
    resumeContextRoot: path.join(testCtx.dir, "archives", "resume-contexts"),
    decisionPauseTimeoutMs: 30 * 60_000,
  };

  return {
    testCtx,
    ctx,
    profiles,
    profileRepo,
    clock,
    logs,
    heartbeatCalls,
    connectionsByWorker,
    connectorConnections,
    async addWorker(addOptions: AddWorkerOptions = {}) {
      const connection =
        addOptions.connection ?? new FakeConnection(`sess-${randomUUID().slice(0, 8)}`);
      if (addOptions.metrics) connection.metrics = addOptions.metrics;
      const created = await workers.createWorker({
        projectId: testCtx.projectId,
        vmId: addOptions.vmId ?? testCtx.vmId,
        conversationId: testCtx.conversationId,
        engineType: addOptions.engineType ?? "pi-rpc",
        engineVersion: PI_ENGINE_VERSION,
        capabilitySet: addOptions.capabilitySet ?? [],
        agentProfileId: addOptions.agentProfileId ?? null,
      });
      const taskId = addOptions.taskId ?? null;
      const status = addOptions.status ?? (taskId ? "running" : "idle");
      const currentTaskId =
        addOptions.dbCurrentTaskId !== undefined ? addOptions.dbCurrentTaskId : taskId;
      await workers.updateRuntime(created.id, {
        status,
        currentTaskId,
        sessionVersion: PI_SESSION_FORMAT_VERSION,
      });
      if (addOptions.lastActiveAt) {
        await db
          .updateTable("workers")
          .set({ last_active_at: addOptions.lastActiveAt })
          .where("id", "=", created.id)
          .execute();
      }
      const token = await tokens.issue({
        workerId: created.id,
        vmId: created.vmId,
        sessionId: connection.sessionId,
        providerId: "mock",
        model: "mock-model",
        taskId: null,
      });
      const cuaToken = await cuaTokens.issue({
        workerId: created.id,
        vmId: created.vmId,
        sessionId: connection.sessionId,
        taskId: null,
        audience: "cua",
      });
      attach(
        ctx,
        created.id,
        connection,
        {
          sessionId: connection.sessionId,
          archiveRef: `/guest/sessions/${connection.sessionId}.jsonl`,
          engineVersion: PI_ENGINE_VERSION,
          sessionVersion: PI_SESSION_FORMAT_VERSION,
        },
        token.context.id,
        cuaToken.context.id,
        {
          taskId,
          turnId: addOptions.turnId ?? null,
          executionAttempt: taskId ? 1 : null,
          leaseId: addOptions.leaseId ?? null,
          offline: addOptions.offline ?? false,
        },
      );
      const active = ctx.state.active.get(created.id)!;
      if (addOptions.contextInjection !== undefined)
        active.contextInjection = addOptions.contextInjection;
      if (addOptions.aborting !== undefined) active.aborting = addOptions.aborting;
      connectionsByWorker.set(created.id, connection);
      return { workerId: created.id, active, connection };
    },
    async close() {
      ctx.state.stopped = true;
      ctx.state.active.clear();
      tickTask.stop();
      await testCtx.close();
    },
  };
}

async function profileMemoryRow(db: WorkerRuntimeContext["db"], id: string) {
  return db
    .selectFrom("agent_profiles")
    .select(["memory_estimate_bytes", "memory_estimate_manual", "memory_rss_samples_json"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

function metricsReturning(rss: number, sessions = 1, childRss: number | null = null) {
  return async (): Promise<WorkerRpcMetrics> => ({
    capturedAt: new Date().toISOString(),
    memoryTotalBytes: 16 * GiB,
    memoryAvailableBytes: 8 * GiB,
    processRssBytes: rss,
    childRssBytes: childRss,
    sessions,
  });
}

afterEach(() => {
  archiveSpy.calls.length = 0;
});

// ---------------------------------------------------------------------------
// 1. Pure functions
// ---------------------------------------------------------------------------

describe("pure RSS P95 helpers", () => {
  it("computes nearest-rank P95 and enforces the minimum sample count", () => {
    // n = 20 -> ceil(0.95 * 20) - 1 = 18 -> sorted[18] = 190 (not max 200).
    const values = Array.from({ length: 20 }, (_, index) => (index + 1) * 10);
    expect(nearestRankPercentile(values, 0.95)).toBe(190);
    expect(nearestRankPercentile([30, 10, 20])).toBe(30);
    expect(nearestRankPercentile([])).toBeNull();

    expect(MIN_MEMORY_RSS_SAMPLES_FOR_P95).toBe(3);
    expect(computeMemoryRssP95([100])).toBeNull();
    expect(computeMemoryRssP95([100, 200])).toBeNull();
    expect(computeMemoryRssP95([300, 100, 200])).toBe(300);
    expect(computeMemoryRssP95(Array.from({ length: 20 }, (_, i) => (20 - i) * 10))).toBe(190);
  });

  it("caps the sample window to the newest MAX_MEMORY_RSS_SAMPLES entries", () => {
    let window: number[] = [];
    for (let i = 1; i <= 70; i += 1) {
      window = appendMemoryRssSample(window, i * 1000);
    }
    expect(window).toHaveLength(MAX_MEMORY_RSS_SAMPLES);
    expect(window[0]).toBe(7 * 1000);
    expect(window.at(-1)).toBe(70 * 1000);
  });

  it("tolerates dirty JSON and filters invalid sample values", () => {
    expect(parseMemoryRssSamples("not json")).toEqual([]);
    expect(parseMemoryRssSamples("null")).toEqual([]);
    expect(parseMemoryRssSamples("{}")).toEqual([]);
    expect(parseMemoryRssSamples("")).toEqual([]);
    expect(parseMemoryRssSamples(undefined)).toEqual([]);
    expect(parseMemoryRssSamples('[100,"bad",0,-1,1.5,null,200]')).toEqual([100, 200]);
    expect(
      parseMemoryRssSamples(JSON.stringify(Array.from({ length: 80 }, (_, i) => i + 1))),
    ).toHaveLength(MAX_MEMORY_RSS_SAMPLES);
  });

  it("computes single-session footprint only when sessions === 1 and values are plausible", () => {
    expect(
      singleSessionProcessRssBytes({ processRssBytes: 100, childRssBytes: 50, sessions: 1 }),
    ).toBe(150);
    expect(
      singleSessionProcessRssBytes({ processRssBytes: 100, childRssBytes: null, sessions: 1 }),
    ).toBe(100);
    expect(
      singleSessionProcessRssBytes({ processRssBytes: 100, childRssBytes: 50, sessions: 2 }),
    ).toBeNull();
    expect(
      singleSessionProcessRssBytes({ processRssBytes: 100, childRssBytes: 50, sessions: 0 }),
    ).toBeNull();
    expect(
      singleSessionProcessRssBytes({ processRssBytes: 0, childRssBytes: 0, sessions: 1 }),
    ).toBeNull();
    expect(
      singleSessionProcessRssBytes({ processRssBytes: -5, childRssBytes: 10, sessions: 1 }),
    ).toBeNull();
    expect(
      singleSessionProcessRssBytes({
        processRssBytes: MAX_MEMORY_ESTIMATE_BYTES + 1,
        childRssBytes: null,
        sessions: 1,
      }),
    ).toBeNull();
    expect(
      singleSessionProcessRssBytes({
        processRssBytes: Number.NaN,
        childRssBytes: null,
        sessions: 1,
      }),
    ).toBeNull();
    expect(
      singleSessionProcessRssBytes({ processRssBytes: 100.5, childRssBytes: null, sessions: 1 }),
    ).toBeNull();
  });
});

describe("pure target memory pressure decision", () => {
  it("evaluates usable memory above reserve against the floor and skips null telemetry", () => {
    expect(MEMORY_PRESSURE_USABLE_FLOOR_BYTES).toBe(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES);

    // Plenty of margin: available 8 GiB, reserve 2 GiB -> usable 6 GiB >= 1 GiB floor.
    expect(
      evaluateTargetMemoryPressure({ availableBytes: 8 * GiB, reserveBytes: 2 * GiB }),
    ).toMatchObject({
      pressured: false,
      usableBytes: 6 * GiB,
    });
    // Boundary: usable exactly equal to floor is NOT pressure (mirrors admission).
    expect(
      evaluateTargetMemoryPressure({
        availableBytes: MEMORY_PRESSURE_USABLE_FLOOR_BYTES + 2 * GiB,
        reserveBytes: 2 * GiB,
      }).pressured,
    ).toBe(false);

    // Below floor after subtracting reserve -> pressure.
    const pressured = evaluateTargetMemoryPressure({
      availableBytes: 2.5 * GiB,
      reserveBytes: 2 * GiB,
    });
    expect(pressured.pressured).toBe(true);
    expect(pressured.usableBytes).toBe(0.5 * GiB);

    // Reserve participates: the same available memory with 0 reserve is not pressure.
    expect(
      evaluateTargetMemoryPressure({ availableBytes: 2.5 * GiB, reserveBytes: 0 }).pressured,
    ).toBe(false);

    // No telemetry -> never pressure, even with huge reserve.
    expect(evaluateTargetMemoryPressure({ availableBytes: null, reserveBytes: 8 * GiB })).toEqual({
      pressured: false,
      usableBytes: null,
      reason: null,
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Memory-pressure reclaim integration (real SQLite + real archiveWorker)
// ---------------------------------------------------------------------------

describe("memory-pressure idle Worker reclaim", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harnessWith(opts: Parameters<typeof createRuntimeHarness>[0] = {}) {
    const h = await createRuntimeHarness({
      lifecyclePolicy: { autoArchiveEnabled: false, idleTimeoutMs: 24 * 60 * 60 * 1000 },
      ...opts,
    });
    cleanups.push(h.close);
    return h;
  }

  it("archives idle Workers under pressure even when autoArchiveEnabled is false and Worker just became idle, and can resume from archive summary", async () => {
    const h = await harnessWith({
      availableBytes: 2.4 * GiB,
      reserveBytes: 2 * GiB, // usable 0.4 GiB < 1 GiB floor
      lifecyclePolicy: { autoArchiveEnabled: false, idleTimeoutMs: 24 * 60 * 60 * 1000 },
    });
    const nowIso = new Date(h.clock.nowMs).toISOString();
    const { workerId, connection } = await h.addWorker({
      lastActiveAt: nowIso,
      connection: new FakeConnection("idle-session-1", {
        summary: "已完成内存压测报告草稿，文件在 /workspace/report.md",
      }),
    });
    await h.ctx.db
      .updateTable("workers")
      .set({ provider_id: "mock", model_id: "mock-model" })
      .where("id", "=", workerId)
      .execute();
    expect(connection.archiveSessions).toEqual([]);

    const result = await reclaimMemoryPressureIdleWorkers(h.ctx, { nowMs: h.clock.nowMs });
    expect(result.pressuredTargetIds).toEqual([h.testCtx.vmId]);
    expect(result.reclaimedWorkerIds).toEqual([workerId]);

    // Real archive path ran with source=auto, reason=memory_pressure, and archive() on guest.
    expect(connection.archiveSessions).toEqual(["idle-session-1"]);
    expect(connection.abortCalls).toBe(0);
    expect(archiveSpy.calls).toContainEqual({
      workerId,
      options: { source: "auto", reason: "memory_pressure" },
    });
    expect(h.ctx.state.active.has(workerId)).toBe(false);

    const row = await h.ctx.db
      .selectFrom("workers")
      .select(["status", "archived_at", "archive_summary"])
      .where("id", "=", workerId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("archived");
    expect(row.archived_at).not.toBeNull();
    expect(row.archive_summary).toContain("内存压测报告草稿");

    const archivedRecords = await h.ctx.archives.listForWorker(workerId);
    expect(archivedRecords).toHaveLength(1);
    expect(archivedRecords[0]!.source).toBe("auto");
    expect(archivedRecords[0]!.summary).toContain("内存压测报告草稿");

    // Relieve pressure afterwards (process memory freed); Worker can be resumed from archive summary.
    expect(
      evaluateTargetMemoryPressure({ availableBytes: 10 * GiB, reserveBytes: 2 * GiB }).pressured,
    ).toBe(false);
    await h.ctx.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: 0 })
      .where("id", "=", h.testCtx.vmId)
      .execute();
    const originalHeartbeat = h.ctx.guest.heartbeat;
    (h.ctx.guest as unknown as { heartbeat: unknown }).heartbeat = async () =>
      heartbeatWithMemory(10 * GiB);
    try {
      const resumed = await resumeWorker(h.ctx, workerId, { mode: "summary" });
      expect(resumed.restoreMode).toBe("summary");
      expect(h.connectorConnections).toHaveLength(1);
      expect(h.connectorConnections[0]!.startSessionSpecs).toHaveLength(1);
      expect(h.connectorConnections[0]!.startSessionSpecs[0]!.systemPrompt).toContain(
        "内存压测报告草稿",
      );
      const restoredRow = await h.ctx.db
        .selectFrom("workers")
        .select(["archived_at"])
        .where("id", "=", workerId)
        .executeTakeFirstOrThrow();
      expect(restoredRow.archived_at).toBeNull();
    } finally {
      (h.ctx.guest as unknown as { heartbeat: unknown }).heartbeat = originalHeartbeat;
    }
  });

  it("never archives running tasks, leases, context injection, turn, aborting, offline or offline-capability Workers", async () => {
    const h = await harnessWith({
      availableBytes: 2 * GiB,
      reserveBytes: 2 * GiB, // usable 0 -> strong pressure
    });
    const protectedCases = [
      await h.addWorker({ status: "running", taskId: "task-running-1", turnId: "turn-1" }),
      await h.addWorker({ leaseId: "lease-1" }),
      await h.addWorker({ contextInjection: true }),
      await h.addWorker({ turnId: "turn-without-task" }),
      await h.addWorker({ aborting: true }),
      await h.addWorker({ offline: true }),
      await h.addWorker({ capabilitySet: ["offline"] }),
      await h.addWorker({ dbCurrentTaskId: "task-recorded-on-idle" }),
    ];
    const clean = await h.addWorker({ capabilitySet: ["shell"] });

    // Sanity-check pure eligibility predicate on each case.
    for (const item of protectedCases) {
      const worker = (await h.ctx.workers.getWorker(item.workerId))!;
      expect(isMemoryPressureReclaimCandidate(worker, item.active)).toBe(false);
    }
    const cleanWorker = (await h.ctx.workers.getWorker(clean.workerId))!;
    expect(isMemoryPressureReclaimCandidate(cleanWorker, clean.active)).toBe(true);

    // maxPerTarget large enough that ONLY eligibility filtering can protect the others.
    const result = await reclaimMemoryPressureIdleWorkers(h.ctx, {
      maxPerTarget: 20,
      ignoreCooldown: true,
    });
    expect(result.reclaimedWorkerIds).toEqual([clean.workerId]);
    expect(archiveSpy.calls.map((call) => call.workerId)).toEqual([clean.workerId]);

    for (const item of [...protectedCases, clean]) {
      expect(item.connection.abortCalls).toBe(0);
    }
    for (const item of protectedCases) {
      expect(item.connection.archiveSessions).toEqual([]);
      const row = await h.ctx.workers.getWorker(item.workerId);
      expect(row?.archivedAt).toBeNull();
    }
    expect(clean.connection.archiveSessions).toEqual([clean.active.sessionId]);
  });

  it("also blocks when archiveBlockers finds pending approvals / task rows, without aborting", async () => {
    const h = await harnessWith({ availableBytes: 1 * GiB, reserveBytes: 2 * GiB });
    const { workerId, connection } = await h.addWorker();
    // Insert a real waiting_human task assigned to this idle Worker -> archiveBlockers blocks.
    const taskId = randomUUID();
    const now = new Date().toISOString();
    await h.ctx.db
      .insertInto("tasks")
      .values({
        id: taskId,
        project_id: h.testCtx.projectId,
        vm_id: h.testCtx.vmId,
        origin_conversation_id: h.testCtx.conversationId,
        origin_turn_id: null,
        assigned_worker_id: workerId,
        target_worker_id: null,
        parent_task_id: null,
        objective: "wait human",
        status: "waiting_human",
        priority: 0,
        attempt_count: 0,
        latest_summary: null,
        result_json: null,
        error_code: null,
        error_message: null,
        created_at: now,
        updated_at: now,
        started_at: now,
        completed_at: null,
      })
      .execute();

    const result = await reclaimMemoryPressureIdleWorkers(h.ctx);
    expect(result.reclaimedWorkerIds).toEqual([]);
    expect(connection.archiveSessions).toEqual([]);
    expect(connection.abortCalls).toBe(0);
    expect((await h.ctx.workers.getWorker(workerId))?.archivedAt).toBeNull();
    expect(h.logs.debug.some((line) => line.includes("内存压力回收跳过"))).toBe(true);
  });

  it("does not reclaim when there is no pressure, no telemetry, or VM is not running", async () => {
    // Case 1: plenty of memory.
    let h = await harnessWith({ availableBytes: 10 * GiB, reserveBytes: 2 * GiB });
    const w1 = await h.addWorker();
    let result = await reclaimMemoryPressureIdleWorkers(h.ctx);
    expect(result.reclaimedWorkerIds).toEqual([]);
    expect(w1.connection.archiveSessions).toEqual([]);
    expect(archiveSpy.calls).toEqual([]);

    // Case 2: telemetry unavailable (source = unavailable) and throwing heartbeat.
    h = await harnessWith({
      guestHeartbeat: async () => ({
        ...heartbeatWithMemory(0),
        memory: { totalBytes: 16 * GiB, availableBytes: 0, source: "unavailable" },
      }),
      reserveBytes: 2 * GiB,
    });
    const w2 = await h.addWorker();
    result = await reclaimMemoryPressureIdleWorkers(h.ctx);
    expect(result.reclaimedWorkerIds).toEqual([]);
    expect(w2.connection.archiveSessions).toEqual([]);

    h = await harnessWith({
      guestHeartbeat: async () => {
        throw new Error("guest unreachable");
      },
    });
    const w3 = await h.addWorker();
    result = await reclaimMemoryPressureIdleWorkers(h.ctx);
    expect(result.reclaimedWorkerIds).toEqual([]);
    expect(w3.connection.archiveSessions).toEqual([]);
    expect(h.logs.warn.some((line) => line.includes("读取目标内存遥测失败"))).toBe(true);

    // Case 3: local VM not running -> skipped before guest heartbeat.
    h = await harnessWith({ availableBytes: 1 * GiB, reserveBytes: 2 * GiB });
    await h.ctx.db
      .updateTable("vm_instances")
      .set({ power_state: "suspended" })
      .where("id", "=", h.testCtx.vmId)
      .execute();
    const w4 = await h.addWorker();
    result = await reclaimMemoryPressureIdleWorkers(h.ctx);
    expect(result.reclaimedWorkerIds).toEqual([]);
    expect(h.heartbeatCalls).toEqual([]);
    expect(w4.connection.archiveSessions).toEqual([]);
  });

  it("reclaims oldest-idle-first with per-pass limit and per-target cooldown", async () => {
    const h = await harnessWith({ availableBytes: 1 * GiB, reserveBytes: 2 * GiB });
    const t0 = h.clock.nowMs;
    const oldest = await h.addWorker({ lastActiveAt: new Date(t0 - 60_000).toISOString() });
    const middle = await h.addWorker({ lastActiveAt: new Date(t0 - 40_000).toISOString() });
    const newest = await h.addWorker({ lastActiveAt: new Date(t0 - 20_000).toISOString() });
    expect(MEMORY_PRESSURE_MAX_RECLAIM_PER_PASS).toBe(1);

    const first = await reclaimMemoryPressureIdleWorkers(h.ctx, { nowMs: t0 });
    expect(first.reclaimedWorkerIds).toEqual([oldest.workerId]);
    expect(oldest.connection.archiveSessions).toHaveLength(1);
    expect(middle.connection.archiveSessions).toEqual([]);
    expect(newest.connection.archiveSessions).toEqual([]);

    // Within per-target cooldown: nothing more reclaimed even though still pressured.
    const duringCooldown = await reclaimMemoryPressureIdleWorkers(h.ctx, {
      nowMs: t0 + 10_000,
    });
    expect(duringCooldown.reclaimedWorkerIds).toEqual([]);
    expect(middle.connection.archiveSessions).toEqual([]);

    // After cooldown: reclaims the next oldest.
    const afterCooldown = await reclaimMemoryPressureIdleWorkers(h.ctx, {
      nowMs: t0 + MEMORY_PRESSURE_RECLAIM_COOLDOWN_MS + 1_000,
    });
    expect(afterCooldown.reclaimedWorkerIds).toEqual([middle.workerId]);
  });

  it("supports SSH targets via sshTargets.targetResources and never polls guest heartbeat for them", async () => {
    const h = await harnessWith({ availableBytes: 16 * GiB });
    const sshVmId = randomUUID();
    const vmRow = await h.ctx.db
      .selectFrom("vm_instances")
      .selectAll()
      .where("id", "=", h.testCtx.vmId)
      .executeTakeFirstOrThrow();
    await h.ctx.db
      .insertInto("vm_instances")
      .values({
        ...vmRow,
        id: sshVmId,
        name: "Remote SSH Host",
        target_kind: "ssh",
        power_state: "running",
        memory_reserve_bytes: 2 * GiB,
      })
      .execute();

    h.ctx.sshTargets = {
      ensureRunning: async () => ({}),
      getWorkerBridgeInfo: async () => {
        throw new Error("not needed for reclaim");
      },
      targetResources: async (targetId: string) => {
        expect(targetId).toBe(sshVmId);
        return {
          memoryTotalBytes: 16 * GiB,
          memoryAvailableBytes: 2.2 * GiB, // 0.2 GiB above reserve -> pressure
          workerRssBytes: null,
          capturedAt: new Date().toISOString(),
        };
      },
    } as WorkerSshBridge;

    const sshWorker = await h.addWorker({ vmId: sshVmId });
    const localWorker = await h.addWorker({ vmId: h.testCtx.vmId });

    const result = await reclaimMemoryPressureIdleWorkers(h.ctx);
    expect(result.reclaimedWorkerIds).toEqual([sshWorker.workerId]);
    expect(sshWorker.connection.archiveSessions).toHaveLength(1);
    expect(localWorker.connection.archiveSessions).toEqual([]);
    expect(h.heartbeatCalls).toEqual([h.testCtx.vmId]); // only the local VM used guest.heartbeat
  });

  it("throttles the periodic pressure check via runMemoryPressureMaintenance and never throws", async () => {
    const h = await harnessWith({ availableBytes: 10 * GiB });
    await h.addWorker();
    const t0 = h.clock.nowMs;

    // First call is a warm-up pass: anchors interval clocks without side effects.
    await runMemoryPressureMaintenance(h.ctx);
    expect(h.heartbeatCalls).toHaveLength(0);

    // Within MEMORY_PRESSURE_CHECK_INTERVAL_MS: pressure check skipped.
    h.clock.nowMs = t0 + Math.min(1_000, MEMORY_PRESSURE_CHECK_INTERVAL_MS - 1);
    await runMemoryPressureMaintenance(h.ctx);
    expect(h.heartbeatCalls).toHaveLength(0);

    // Past interval: pressure check runs for the first time.
    h.clock.nowMs = t0 + MEMORY_PRESSURE_CHECK_INTERVAL_MS + 1_000;
    await runMemoryPressureMaintenance(h.ctx);
    expect(h.heartbeatCalls).toHaveLength(1);

    // Next interval: pressure check runs again.
    h.clock.nowMs = t0 + 2 * MEMORY_PRESSURE_CHECK_INTERVAL_MS + 2_000;
    await runMemoryPressureMaintenance(h.ctx);
    expect(h.heartbeatCalls).toHaveLength(2);

    // Never rejects even when repository list fails inside a scheduled pass.
    h.clock.nowMs = t0 + 3 * MEMORY_PRESSURE_CHECK_INTERVAL_MS + 3_000;
    const spy = vi.spyOn(h.ctx.workers, "listForTick").mockRejectedValue(new Error("db failure"));
    await expect(runMemoryPressureMaintenance(h.ctx)).resolves.toBeUndefined();
    expect(h.logs.warn.some((line) => line.includes("内存压力回收检查失败"))).toBe(true);
    spy.mockRestore();

    // Never rejects even when the clock itself throws (outer guard).
    const brokenClockCtx = {
      ...h.ctx,
      now: () => {
        throw new Error("clock broken");
      },
    };
    await expect(runMemoryPressureMaintenance(brokenClockCtx)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. RSS P95 sampling and backfill integration
// ---------------------------------------------------------------------------

describe("trusted single-session RSS P95 backfill", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harnessWith() {
    const h = await createRuntimeHarness();
    cleanups.push(h.close);
    return h;
  }

  it("accumulates samples, writes nearest-rank P95 only at >= MIN_MEMORY_RSS_SAMPLES_FOR_P95, and feeds effectiveMemoryEstimateBytes", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({
      name: "Unmeasured RSS Profile",
      engineType: "pi-rpc",
    });
    let rss = 100 * MiB;
    let child: number | null = 0;
    let metricsCalls = 0;
    const { workerId } = await h.addWorker({
      status: "running",
      taskId: "task-real-1",
      agentProfileId: profile.id,
      metrics: async () => {
        metricsCalls += 1;
        return {
          capturedAt: new Date().toISOString(),
          memoryTotalBytes: 16 * GiB,
          memoryAvailableBytes: 8 * GiB,
          processRssBytes: rss,
          childRssBytes: child,
          sessions: 1,
        };
      },
    });

    // Sample 1: only window updated; estimate remains 0 (unmeasured).
    rss = 100 * MiB;
    child = 20 * MiB; // total 120 MiB
    const first = await recordMemoryRssSamples(h.ctx);
    expect(first.sampledWorkerIds).toEqual([workerId]);
    expect(first.updatedProfileIds).toEqual([]);
    let row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_bytes).toBe(0);
    expect(JSON.parse(row.memory_rss_samples_json)).toEqual([120 * MiB]);

    // Sample 2: still below threshold.
    rss = 200 * MiB;
    child = null; // total 200 MiB (null childRssBytes handled)
    await recordMemoryRssSamples(h.ctx);
    row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_bytes).toBe(0);

    // Sample 3: reaches MIN_MEMORY_RSS_SAMPLES_FOR_P95 -> nearest-rank P95 of [120, 200, 260] = 260.
    rss = 240 * MiB;
    child = 20 * MiB; // total 260 MiB
    const third = await recordMemoryRssSamples(h.ctx);
    expect(third.updatedProfileIds).toEqual([profile.id]);
    row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_bytes).toBe(260 * MiB);
    expect(row.memory_estimate_manual).toBe(0);
    expect(row.memory_rss_samples_json).toBe(JSON.stringify([120 * MiB, 200 * MiB, 260 * MiB]));
    expect(metricsCalls).toBe(3);

    const profileRecord = await h.profiles.get(profile.id);
    expect(profileRecord.memoryEstimateBytes).toBe(260 * MiB);
    expect(effectiveMemoryEstimateBytes(profileRecord)).toBe(260 * MiB);

    // Keep updating measured P95 when new samples shift the 95th percentile
    // (window > 20 samples so nearest-rank P95 is not simply the max).
    for (let i = 1; i <= 20; i += 1) {
      rss = i * 10 * MiB;
      child = 0;
      await recordMemoryRssSamples(h.ctx);
    }
    row = await profileMemoryRow(h.ctx.db, profile.id);
    const expectedWindow = [
      ...[120 * MiB, 200 * MiB, 260 * MiB],
      ...Array.from({ length: 20 }, (_, index) => (index + 1) * 10 * MiB),
    ].slice(-MAX_MEMORY_RSS_SAMPLES);
    expect(JSON.parse(row.memory_rss_samples_json)).toEqual(expectedWindow);
    const sorted = [...expectedWindow].sort((a, b) => a - b);
    expect(row.memory_estimate_bytes).toBe(
      sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)]!,
    );
  });

  it("persists window across service restarts via DB column and caps at MAX_MEMORY_RSS_SAMPLES", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({ name: "Bounded Window", engineType: "pi-rpc" });
    const seeded = Array.from({ length: MAX_MEMORY_RSS_SAMPLES }, (_, index) => (index + 1) * MiB);
    await h.ctx.db
      .updateTable("agent_profiles")
      .set({ memory_rss_samples_json: JSON.stringify(seeded) })
      .where("id", "=", profile.id)
      .execute();

    const { workerId } = await h.addWorker({
      agentProfileId: profile.id,
      taskId: "task-window",
      metrics: metricsReturning(999 * MiB),
    });
    await recordMemoryRssSamples(h.ctx);
    const row = await profileMemoryRow(h.ctx.db, profile.id);
    const stored = JSON.parse(row.memory_rss_samples_json) as number[];
    expect(stored).toHaveLength(MAX_MEMORY_RSS_SAMPLES);
    expect(stored).not.toContain(seeded[0]);
    expect(stored.at(-1)).toBe(999 * MiB);
    expect(row.memory_estimate_bytes).toBe(computeMemoryRssP95(stored));
    expect(workerId).toBeTruthy();
  });

  it("never overwrites manual profiles (both manual > P95 and manual < P95) and skips metrics calls", async () => {
    const h = await harnessWith();
    // manual (10 GiB) > measured P95 (~400 MiB).
    const manualHigh = await h.profiles.create({
      name: "Manual High",
      engineType: "pi-rpc",
      memoryEstimateBytes: 10 * GiB,
    });
    // manual (100 MiB) < measured P95.
    const manualLowInitial = await h.profiles.create({
      name: "Manual Low To Set",
      engineType: "pi-rpc",
    });
    const manualLow = await h.profiles.update(manualLowInitial.id, {
      memoryEstimateBytes: 100 * MiB,
    });

    let highMetricsCalls = 0;
    let lowMetricsCalls = 0;
    await h.addWorker({
      taskId: "task-mh",
      agentProfileId: manualHigh.id,
      metrics: async () => {
        highMetricsCalls += 1;
        return metricsReturning(400 * MiB)();
      },
    });
    await h.addWorker({
      taskId: "task-ml",
      agentProfileId: manualLow.id,
      metrics: async () => {
        lowMetricsCalls += 1;
        return metricsReturning(900 * MiB)();
      },
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await recordMemoryRssSamples(h.ctx);
      expect(res.sampledWorkerIds).toEqual([]);
    }
    expect(highMetricsCalls).toBe(0);
    expect(lowMetricsCalls).toBe(0);

    const highRow = await profileMemoryRow(h.ctx.db, manualHigh.id);
    expect(highRow.memory_estimate_bytes).toBe(10 * GiB);
    expect(highRow.memory_estimate_manual).toBe(1);
    expect(highRow.memory_rss_samples_json).toBe("[]");

    const lowRow = await profileMemoryRow(h.ctx.db, manualLow.id);
    expect(lowRow.memory_estimate_bytes).toBe(100 * MiB);
    expect(lowRow.memory_estimate_manual).toBe(1);
    expect(lowRow.memory_rss_samples_json).toBe("[]");
  });

  it("re-checks memory_estimate_manual inside the write transaction when user sets it mid-sample", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({ name: "Racing Manual Edit", engineType: "pi-rpc" });
    await h.addWorker({
      taskId: "task-race",
      agentProfileId: profile.id,
      metrics: async () => {
        // Simulate a user hand-editing the estimate while /v1/metrics is in flight.
        await h.profiles.update(profile.id, { memoryEstimateBytes: 777_777_777 });
        return metricsReturning(300 * MiB)();
      },
    });
    const result = await recordMemoryRssSamples(h.ctx);
    expect(result.sampledWorkerIds).toEqual([]);
    expect(result.updatedProfileIds).toEqual([]);
    const row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_manual).toBe(1);
    expect(row.memory_estimate_bytes).toBe(777_777_777);
    expect(row.memory_rss_samples_json).toBe("[]");
  });

  it("supports reset via update(0) to re-enable measured P95 backfill, while non-memory update keeps state", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({
      name: "Resettable Estimate",
      engineType: "pi-rpc",
      memoryEstimateBytes: 2 * GiB,
    });
    let rss = 500 * MiB;
    const { connection } = await h.addWorker({
      taskId: "task-reset",
      agentProfileId: profile.id,
      metrics: async () => metricsReturning(rss)(),
    });

    // Still manual from create -> nothing recorded.
    await recordMemoryRssSamples(h.ctx);
    expect(connection).toBeDefined();

    // Reset via explicit 0 -> manual cleared, estimate 0, window cleared.
    await h.profiles.update(profile.id, { memoryEstimateBytes: 0 });
    expect(await profileMemoryRow(h.ctx.db, profile.id)).toEqual({
      memory_estimate_bytes: 0,
      memory_estimate_manual: 0,
      memory_rss_samples_json: "[]",
    });

    // Non-memory patch keeps manual=0 and existing samples untouched.
    rss = 500 * MiB;
    await recordMemoryRssSamples(h.ctx);
    await h.profiles.update(profile.id, { description: "改描述不影响来源" });
    let row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_manual).toBe(0);
    expect(JSON.parse(row.memory_rss_samples_json)).toEqual([500 * MiB]);

    rss = 600 * MiB;
    await recordMemoryRssSamples(h.ctx);
    rss = 700 * MiB;
    await recordMemoryRssSamples(h.ctx);
    row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_bytes).toBe(700 * MiB);
    expect(JSON.parse(row.memory_rss_samples_json)).toEqual([500 * MiB, 600 * MiB, 700 * MiB]);
  });

  it("rejects untrusted samples: sessions > 1, engine mismatch, non-running / no task, metrics errors/missing, bad RSS", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({ name: "Trust Boundary", engineType: "pi-rpc" });

    // sessions === 2 -> calls metrics but stores no sample.
    const multi = await h.addWorker({
      taskId: "task-multi",
      agentProfileId: profile.id,
      metrics: metricsReturning(500 * MiB, 2),
    });
    // engine mismatch -> skipped before metrics() call.
    let mismatchCalls = 0;
    await h.addWorker({
      taskId: "task-mismatch",
      agentProfileId: profile.id,
      engineType: "codex",
      metrics: async () => {
        mismatchCalls += 1;
        return metricsReturning(500 * MiB)();
      },
    });
    // status idle (even with stray active.taskId) -> rejected.
    await h.addWorker({
      status: "idle",
      dbCurrentTaskId: null,
      taskId: "stray-task",
      agentProfileId: profile.id,
      metrics: metricsReturning(500 * MiB, 1),
    });
    // status running in DB but active.taskId null -> rejected.
    await h.addWorker({
      status: "running",
      taskId: null,
      dbCurrentTaskId: null,
      agentProfileId: profile.id,
      metrics: metricsReturning(500 * MiB, 1),
    });
    // metrics throws -> swallowed without failing other workers.
    await h.addWorker({
      taskId: "task-throws",
      agentProfileId: profile.id,
      metrics: async () => {
        throw new Error("metrics endpoint not found");
      },
    });
    // no metrics method on connection -> skipped.
    const plainConnection = new FakeConnection("no-metrics-session");
    delete plainConnection.metrics;
    await h.addWorker({
      taskId: "task-no-metrics",
      agentProfileId: profile.id,
      connection: plainConnection,
    });
    // bad RSS values -> discarded.
    for (const [index, badRss] of [0, -50, 65 * GiB, Number.NaN, 123.45].entries()) {
      await h.addWorker({
        taskId: `task-bad-rss-${index}`,
        agentProfileId: profile.id,
        metrics: metricsReturning(badRss, 1),
      });
    }

    const result = await recordMemoryRssSamples(h.ctx);
    // Only sessions===1 valid candidates would be sampled; here the first worker
    // has sessions=2 so nobody produced a sample.
    expect(result.sampledWorkerIds).toEqual([]);
    expect(result.updatedProfileIds).toEqual([]);
    expect(mismatchCalls).toBe(0);
    expect(multi.connection).toBeDefined();
    const row = await profileMemoryRow(h.ctx.db, profile.id);
    expect(row.memory_estimate_bytes).toBe(0);
    expect(row.memory_rss_samples_json).toBe("[]");
  });

  it("also samples another worker when one worker's metrics call fails", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({ name: "Isolated Failures", engineType: "pi-rpc" });
    await h.addWorker({
      taskId: "task-fail",
      agentProfileId: profile.id,
      metrics: async () => {
        throw new Error("boom");
      },
    });
    const good = await h.addWorker({
      taskId: "task-good",
      agentProfileId: profile.id,
      metrics: metricsReturning(256 * MiB),
    });
    const result = await recordMemoryRssSamples(h.ctx);
    expect(result.sampledWorkerIds).toEqual([good.workerId]);
    expect(
      JSON.parse((await profileMemoryRow(h.ctx.db, profile.id)).memory_rss_samples_json),
    ).toEqual([256 * MiB]);
  });

  it("throttles RSS sampling passes and per-worker spacing in runMemoryPressureMaintenance", async () => {
    const h = await harnessWith();
    const profile = await h.profiles.create({ name: "Throttled RSS", engineType: "pi-rpc" });
    let rss = 100 * MiB;
    let metricsCalls = 0;
    await h.addWorker({
      taskId: "task-throttle",
      agentProfileId: profile.id,
      metrics: async () => {
        metricsCalls += 1;
        return metricsReturning(rss)();
      },
    });
    const t0 = h.clock.nowMs;
    // First call is a warm-up pass (no sampling before the first full interval).
    await runMemoryPressureMaintenance(h.ctx);
    expect(metricsCalls).toBe(0);

    // 1 second later: global RSS pass still inside warm-up interval.
    h.clock.nowMs = t0 + 1_000;
    await runMemoryPressureMaintenance(h.ctx);
    expect(metricsCalls).toBe(0);

    // After full interval: first sample is taken (100 MiB).
    h.clock.nowMs = t0 + MEMORY_RSS_SAMPLE_INTERVAL_MS + 10;
    await runMemoryPressureMaintenance(h.ctx);
    expect(metricsCalls).toBe(1);
    expect(
      JSON.parse((await profileMemoryRow(h.ctx.db, profile.id)).memory_rss_samples_json),
    ).toEqual([100 * MiB]);

    // 1 second after the sample pass: even if called repeatedly, throttled so
    // per-worker spacing does not let a fast loop flood the window.
    rss = 999 * MiB;
    h.clock.nowMs = t0 + MEMORY_RSS_SAMPLE_INTERVAL_MS + 1_010;
    await runMemoryPressureMaintenance(h.ctx);
    expect(metricsCalls).toBe(1);
    expect(
      JSON.parse((await profileMemoryRow(h.ctx.db, profile.id)).memory_rss_samples_json),
    ).toEqual([100 * MiB]);

    // After another full per-worker interval: sampled again.
    h.clock.nowMs = t0 + 2 * MEMORY_RSS_SAMPLE_INTERVAL_MS + 20;
    await runMemoryPressureMaintenance(h.ctx);
    expect(metricsCalls).toBe(2);
    expect(
      JSON.parse((await profileMemoryRow(h.ctx.db, profile.id)).memory_rss_samples_json),
    ).toEqual([100 * MiB, 999 * MiB]);
  });
});

// ---------------------------------------------------------------------------
// 4. Migration provenance and repository Insertable defaults
// ---------------------------------------------------------------------------

describe("agent_profiles memory provenance migration", () => {
  it("marks pre-existing positive estimates as manual and 0 estimates as unmeasured, protecting legacy manual values", async () => {
    const t = await createTestContext();
    try {
      t.app.sqlite
        .prepare("delete from schema_migrations where id = '038_agent_profile_memory_provenance'")
        .run();
      t.app.sqlite.prepare("alter table agent_profiles drop column memory_estimate_manual").run();
      t.app.sqlite.prepare("alter table agent_profiles drop column memory_rss_samples_json").run();

      const now = new Date().toISOString();
      const insertLegacy = t.app.sqlite.prepare(
        `insert into agent_profiles (
          id, name, engine_type, enabled, model_source, credential_mode, tool_policy,
          capabilities_json, memory_estimate_bytes, description, created_at, updated_at
        ) values (?, ?, 'pi-rpc', 1, 'follow_router', 'broker', 'brokered', '[]', ?, null, ?, ?)`,
      );
      insertLegacy.run("legacy-manual", "Legacy Manual", 123_456_789, now, now);
      insertLegacy.run("legacy-zero", "Legacy Zero", 0, now, now);

      const applied = await t.app.migrate();
      expect(applied).toContain("038_agent_profile_memory_provenance");

      const manualRow = await t.app.db
        .selectFrom("agent_profiles")
        .select(["memory_estimate_bytes", "memory_estimate_manual", "memory_rss_samples_json"])
        .where("id", "=", "legacy-manual")
        .executeTakeFirstOrThrow();
      expect(manualRow).toEqual({
        memory_estimate_bytes: 123_456_789,
        memory_estimate_manual: 1,
        memory_rss_samples_json: "[]",
      });
      const zeroRow = await t.app.db
        .selectFrom("agent_profiles")
        .select(["memory_estimate_bytes", "memory_estimate_manual", "memory_rss_samples_json"])
        .where("id", "=", "legacy-zero")
        .executeTakeFirstOrThrow();
      expect(zeroRow).toEqual({
        memory_estimate_bytes: 0,
        memory_estimate_manual: 0,
        memory_rss_samples_json: "[]",
      });

      // End-to-end: legacy manual estimate is never overwritten by sampling.
      const harnessDb = t.app.db;
      const workers = new WorkerRepository(harnessDb);
      const created = await workers.createWorker({
        projectId: t.projectId,
        vmId: t.vmId,
        conversationId: t.conversationId,
        engineType: "pi-rpc",
        engineVersion: PI_ENGINE_VERSION,
        capabilitySet: [],
        agentProfileId: "legacy-manual",
      });
      await workers.updateRuntime(created.id, {
        status: "running",
        currentTaskId: "legacy-task",
      });
      let metricsCalls = 0;
      const conn = new FakeConnection("legacy-session");
      conn.metrics = async () => {
        metricsCalls += 1;
        return metricsReturning(2 * GiB)();
      };
      const active: ActiveWorker = {
        connection: conn,
        sessionId: "legacy-session",
        engineVersion: PI_ENGINE_VERSION,
        sessionVersion: PI_SESSION_FORMAT_VERSION,
        unsubscribe: () => undefined,
        tokenId: "unused",
        cuaTokenId: null,
        leaseId: null,
        taskId: "legacy-task",
        executionAttempt: 1,
        turnId: "turn-1",
        eventQueue: Promise.resolve(),
        textBuffer: "",
        turnStartedAt: null,
        lastTool: null,
        activityHints: { notify: () => undefined, clear: () => undefined },
        aborting: false,
        finishing: false,
        finishingPromise: null,
        contextInjection: false,
        restoreMode: null,
        restoredAt: null,
        heartbeatFailures: 0,
        lastHeartbeatAt: 0,
        lastRenewAt: 0,
        lastLeaseRenewAt: 0,
        completedTaskAt: null,
        offline: false,
        disconnected: false,
        disconnectedAt: null,
        lastEventId: 0,
        recovering: false,
        decisionPending: false,
        pausedAt: null,
        completionRequestId: null,
        offlineCredentialSource: null,
      };
      const fakeCtx = {
        db: harnessDb,
        workers,
        state: { active: new Map([[created.id, active]]) },
        logger: { debug: () => undefined, warn: () => undefined },
        now: () => new Date(),
      } as unknown as WorkerRuntimeContext;
      await recordMemoryRssSamples(fakeCtx);
      expect(metricsCalls).toBe(0);
      const afterSample = await harnessDb
        .selectFrom("agent_profiles")
        .select("memory_estimate_bytes")
        .where("id", "=", "legacy-manual")
        .executeTakeFirstOrThrow();
      expect(afterSample.memory_estimate_bytes).toBe(123_456_789);
    } finally {
      await t.close();
    }
  });

  it("AgentProfileRepository.insert accepts Insertable omitting Generated columns and keeps record shape unchanged", async () => {
    const t = await createTestContext();
    try {
      const repo = new AgentProfileRepository(t.app.db);
      const now = new Date().toISOString();
      await repo.insert({
        id: "direct-insert",
        name: "Direct Insert",
        engine_type: "pi-rpc",
        enabled: 1,
        model_source: "follow_router",
        provider_id: null,
        model_id: null,
        credential_mode: "broker",
        credential_ref: null,
        tool_policy: "brokered",
        capabilities_json: "[]",
        cost_tier: null,
        memory_estimate_bytes: 0,
        description: null,
        created_at: now,
        updated_at: now,
      });
      const raw = await t.app.db
        .selectFrom("agent_profiles")
        .select(["memory_estimate_manual", "memory_rss_samples_json"])
        .where("id", "=", "direct-insert")
        .executeTakeFirstOrThrow();
      expect(raw).toEqual({ memory_estimate_manual: 0, memory_rss_samples_json: "[]" });
      const record = await repo.getById("direct-insert");
      expect(record?.memoryEstimateBytes).toBe(0);
      expect(record && "memoryEstimateManual" in record).toBe(false);
    } finally {
      await t.close();
    }
  });
});
