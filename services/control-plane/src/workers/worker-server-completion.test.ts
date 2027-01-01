import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type SessionJournalPage,
  type WorkerEngineEvent,
  type WorkerInput,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import type { GuestHeartbeat, GuestVerifyRequest } from "@agent-in-box/protocol";
import { ApprovalService } from "../computer-use/approval.service";
import { CuaBrokerService } from "../computer-use/cua-broker.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { CuaPolicyService } from "../computer-use/cua-policy.service";
import { CuaTokenService } from "../computer-use/cua-token.service";
import { ModelProviderService } from "../models/model-provider.service";
import { ModelTokenService } from "../models/model-token.service";
import { DecisionRequestService } from "../governance/decision-request.service";
import { HandoffService } from "../governance/handoff.service";
import { RouterEventService } from "../governance/router-event.service";
import { TaskDecisionRequestRepository } from "../persistence/repositories/task-decision-request-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { RouterEventRepository } from "../persistence/repositories/router-event-repository";
import type { DatabaseService } from "../persistence/database.service";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { safeTestPort } from "../persistence/testing/safe-port";
import { SettingsService } from "../settings/settings.service";
import { TaskFileService } from "../tasks/task-file.service";
import type { GuestService } from "../vms/guest.service";
import type { SupervisorClient } from "../vms/supervisor.client";
import type { ModelBrokerService } from "../models/model-broker.service";
import { WorkerRegistryService } from "./worker-registry.service";
import { WorkerRuntimeService } from "./worker-runtime.service";
import type { WorkerGuestConnection, WorkerRuntimeContext } from "./worker-runtime/types";

const linuxCuaExtension = path.resolve(
  __dirname,
  "../../../../images/linux/worker-runtime/cua-extension.js",
);
const windowsCuaExtension = path.resolve(
  __dirname,
  "../../../../images/windows/guest-runtime/cua-extension.js",
);

const TYPEBOX_STUB = [
  "export const Type = {",
  "  Object: (properties, options = {}) => ({ type: 'object', properties, ...options }),",
  "  String: (options = {}) => ({ type: 'string', ...options }),",
  "  Number: (options = {}) => ({ type: 'number', ...options }),",
  "  Array: (items, options = {}) => ({ type: 'array', items, ...options }),",
  "  Optional: (schema) => schema,",
  "};",
  "",
].join("\n");

interface CompletionTool {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{
    content: Array<{ type: string; text?: string }>;
    details: { taskId?: string; completed?: boolean; evidence?: unknown[] };
  }>;
}

interface LoadGuestExtensionResult {
  names: string[];
  tool(name: string): CompletionTool;
}

async function loadCompletionOnlyTools(
  ctx: TestContext,
  extensionPath: string,
  computerUse: { baseUrl: string; token: string; completionOnly?: boolean },
  label: string,
): Promise<LoadGuestExtensionResult> {
  const extDir = path.join(ctx.dir, "guest-ext");
  await mkdir(extDir, { recursive: true });
  const stubPath = path.join(extDir, "typebox-stub.mjs");
  await writeFile(stubPath, TYPEBOX_STUB, "utf8");
  const source = await readFile(extensionPath, "utf8");
  const rewritten = source.replace(
    'from "typebox"',
    `from ${JSON.stringify(pathToFileURL(stubPath).href)}`,
  );
  const target = path.join(extDir, `cua-extension-${label}-${Date.now()}-${Math.random()}.mjs`);
  await writeFile(target, rewritten, "utf8");
  const mod = (await import(pathToFileURL(target).href)) as {
    default: (pi: { registerTool(tool: CompletionTool): void }) => void;
  };

  const keys = [
    "AGENT_IN_BOX_CUA_URL",
    "AGENT_IN_BOX_CUA_TOKEN",
    "AGENT_IN_BOX_CUA_COMPLETION_ONLY",
  ] as const;
  const prev = keys.map((key) => process.env[key]);
  try {
    process.env.AGENT_IN_BOX_CUA_URL = computerUse.baseUrl;
    process.env.AGENT_IN_BOX_CUA_TOKEN = computerUse.token;
    process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY = computerUse.completionOnly ? "1" : "0";
    const tools = new Map<string, CompletionTool>();
    mod.default({ registerTool: (tool) => tools.set(tool.name, tool) });
    // Keep env set while callers run tool.execute inside runWithGuestEnv; here we
    // only register. The returned tools close over process.env lookups, so run
    // them through runWithGuestEnv.
    return {
      names: [...tools.keys()],
      tool(name: string): CompletionTool {
        const tool = tools.get(name);
        if (!tool) throw new Error(`Guest extension did not register ${name}`);
        return {
          name: tool.name,
          execute: (id, params, signal) =>
            runWithGuestEnv(computerUse, () => tool.execute(id, params, signal)),
        };
      },
    };
  } finally {
    keys.forEach((key, index) => {
      const value = prev[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

async function runWithGuestEnv<T>(
  computerUse: { baseUrl: string; token: string; completionOnly?: boolean },
  fn: () => Promise<T>,
): Promise<T> {
  const keys = [
    "AGENT_IN_BOX_CUA_URL",
    "AGENT_IN_BOX_CUA_TOKEN",
    "AGENT_IN_BOX_CUA_COMPLETION_ONLY",
  ] as const;
  const prev = keys.map((key) => process.env[key]);
  try {
    process.env.AGENT_IN_BOX_CUA_URL = computerUse.baseUrl;
    process.env.AGENT_IN_BOX_CUA_TOKEN = computerUse.token;
    process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY = computerUse.completionOnly ? "1" : "0";
    return await fn();
  } finally {
    keys.forEach((key, index) => {
      const value = prev[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class HeadlessFakeConnection implements WorkerGuestConnection {
  readonly prompts: string[] = [];
  readonly promptAttachments: Array<WorkerInput["attachments"]> = [];
  readonly specs: WorkerSessionSpec[] = [];
  archiveCalls = 0;
  abortCalls = 0;
  holdNextPrompt = false;
  private hold = false;
  private listener: ((event: WorkerEngineEvent, eventId: number | null) => void) | null = null;
  private nextEventId = 1;
  private currentTurn: WorkerInput["turn"];

  constructor(readonly sessionId = "fake-session") {}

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
    this.specs.push(spec);
    return {
      sessionId: this.sessionId,
      archiveRef: "/guest/sessions/fake-session.jsonl",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
    };
  }

  async resume(archiveRef: string, spec: WorkerSessionSpec) {
    this.specs.push(spec);
    return {
      sessionId: this.sessionId,
      archiveRef,
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      mode: "native" as const,
    };
  }

  async prompt(_sessionId: string, input: WorkerInput): Promise<void> {
    this.prompts.push(input.text);
    this.promptAttachments.push(input.attachments);
    this.currentTurn = input.turn;
    this.hold = this.holdNextPrompt;
    this.holdNextPrompt = false;
    this.emit({ type: "text_delta", delta: "working" });
    // Task turns under test stay open (holdNextPrompt=true) until vm_task_complete
    // finishes them; context-injection/resume turns auto-finish like a real turn.
    if (!this.hold) {
      setTimeout(() => this.emit({ type: "turn_finished" }), 10);
    }
  }

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    this.emit({ type: "turn_finished" });
  }

  async close(): Promise<void> {
    this.listener = null;
  }

  async archive(): Promise<{ archiveRef: string; summary: string }> {
    this.archiveCalls += 1;
    return { archiveRef: "/guest/backups/headless.jsonl", summary: "headless archive summary" };
  }

  async session(sessionId: string): Promise<unknown> {
    return { status: "active", sessionId };
  }

  subscribe(
    _sessionId: string,
    listener: (event: WorkerEngineEvent, eventId: number | null) => void,
  ): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  async journal(): Promise<SessionJournalPage> {
    return { records: [], oldestId: 0, latestId: 0 };
  }

  emit(event: WorkerEngineEvent): void {
    const enriched = event.turn || !this.currentTurn ? event : { ...event, turn: this.currentTurn };
    this.listener?.(enriched, this.nextEventId++);
    if (
      event.type === "turn_finished" ||
      event.type === "session_ended" ||
      event.type === "session_failed"
    ) {
      this.currentTurn = undefined;
    }
  }
}

class HeadlessFakeGuest {
  readonly files = new Map<string, Buffer>();
  readonly processes = new Set<string>(["nginx"]);
  observeCalls = 0;
  readonly inputCalls: unknown[] = [];
  readonly verifyCalls: Array<{ vmId: string; checks: GuestVerifyRequest["checks"] }> = [];
  readonly downloadCalls: string[] = [];

  async observe() {
    this.observeCalls += 1;
    return {
      desktop: { displayServer: "x11", width: 64, height: 48, dpi: 96, scaleFactor: 1 },
      screenshot: {
        actionId: "shot",
        width: 64,
        height: 48,
        capturedAt: new Date().toISOString(),
        dataBase64: Buffer.from("x").toString("base64"),
      },
    };
  }

  async desktop() {
    throw new Error("server edition has no desktop");
  }

  async heartbeat(): Promise<GuestHeartbeat> {
    return {
      status: "degraded",
      protocolVersion: "1",
      agentVersion: "test",
      now: new Date().toISOString(),
      uptimeSeconds: 1,
      compatible: true,
      desktopAvailable: false,
      memory: {
        totalBytes: 8 * 1024 ** 3,
        availableBytes: 6 * 1024 ** 3,
        source: "proc_meminfo",
      },
    } as unknown as GuestHeartbeat;
  }

  async input(): Promise<never> {
    this.inputCalls.push({});
    throw new Error("server edition must never send desktop input");
  }

  async verify(vmId: string, request: GuestVerifyRequest) {
    this.verifyCalls.push({ vmId, checks: request.checks });
    const checks = request.checks.map((check) => {
      if (check.type === "file") {
        const actual = this.files.get(check.path);
        if (!actual) {
          return { type: "file" as const, ok: false, path: check.path, error: "文件不存在" };
        }
        const sha = sha256Hex(actual);
        const ok =
          (check.sha256 === undefined || check.sha256.toLowerCase() === sha) &&
          (check.sizeBytes === undefined || check.sizeBytes === actual.byteLength);
        return {
          type: "file" as const,
          ok,
          path: check.path,
          sha256: sha,
          sizeBytes: actual.byteLength,
          ...(ok ? {} : { error: "文件 SHA-256 或大小不匹配" }),
        };
      }
      const ok = this.processes.has(check.name);
      return {
        type: "process" as const,
        ok,
        ...(ok ? { pids: [4242] } : { error: "进程不存在" }),
      };
    });
    return {
      actionId: "verify-1",
      ok: checks.every((item) => item.ok),
      checks,
    };
  }

  async downloadFile(
    _vmId: string,
    input: { guestPath: string; destination: string },
  ): Promise<Record<string, never>> {
    const bytes = this.files.get(input.guestPath);
    if (!bytes) throw new Error(`Guest file missing: ${input.guestPath}`);
    this.downloadCalls.push(input.guestPath);
    await mkdir(path.dirname(input.destination), { recursive: true });
    await writeFile(input.destination, bytes);
    return {};
  }
}

interface Harness {
  ctx: TestContext;
  service: WorkerRuntimeService;
  broker: CuaBrokerService;
  cua: CuaExecutionService;
  tasks: TaskService;
  connection: HeadlessFakeConnection;
  guest: HeadlessFakeGuest;
  cuaTokens: CuaTokenService;
  database: DatabaseService;
}

let active: Harness | null = null;
const ORIGINAL_BROKER_GUEST_URL = process.env.AGENT_IN_BOX_CUA_BROKER_GUEST_URL;

afterEach(async () => {
  active?.service.onModuleDestroy();
  if (active) await active.broker.onModuleDestroy();
  if (active) await active.ctx.close();
  active = null;
  if (ORIGINAL_BROKER_GUEST_URL === undefined) delete process.env.AGENT_IN_BOX_CUA_BROKER_GUEST_URL;
  else process.env.AGENT_IN_BOX_CUA_BROKER_GUEST_URL = ORIGINAL_BROKER_GUEST_URL;
});

async function createHarness(options: { runtimeTaskFiles?: boolean } = {}): Promise<Harness> {
  const ctx = await createTestContext();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy", edition: "server" })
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
    models: [
      { id: "mock-cua", name: "Mock CUA" },
      { id: "mock-text", name: "Mock Text", input: ["text"] },
    ],
    enabled: true,
  });
  const tokens = new ModelTokenService(ctx.app.db, { ttlMs: 60_000 });
  const supervisor = {
    get: async (id: string) =>
      ({
        id,
        powerState: "running",
        workerHostPort: 19000,
        guestHostPort: 18000,
      }) as never,
  } as unknown as SupervisorClient;
  const modelBroker = { port: 6719 } as unknown as ModelBrokerService;
  const settings = new SettingsService(ctx.app.db);
  const policies = new CuaPolicyService(ctx.app.db, settings);
  const approvals = new ApprovalService(ctx.app.db, tasks);
  const cuaTokens = new CuaTokenService(ctx.app.db, { ttlMs: 60_000 });
  const guest = new HeadlessFakeGuest();
  const database = {
    layout: {
      artifacts: path.join(ctx.dir, "artifacts"),
      archives: path.join(ctx.dir, "archives"),
    },
  } as unknown as DatabaseService;
  const taskFiles = new TaskFileService(ctx.app.db, guest as unknown as GuestService, database);
  const cua = new CuaExecutionService(
    ctx.app.db,
    guest as unknown as GuestService,
    tasks,
    leaseRepository,
    policies,
    approvals,
    {},
    taskFiles,
  );
  const broker = new CuaBrokerService(cuaTokens, cua, {
    host: "127.0.0.1",
    port: await safeTestPort(),
  });
  await broker.onModuleInit();
  const brokerUrl = `http://127.0.0.1:${broker.port}`;
  process.env.AGENT_IN_BOX_CUA_BROKER_GUEST_URL = brokerUrl;

  const outbox = new OutboxRepository(ctx.app.db);
  const archives = new WorkerArchiveRepository(ctx.app.db);
  const registry = new WorkerRegistryService(ctx.app.db, workers, archives, tasks, outbox);
  const connection = new HeadlessFakeConnection();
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
    modelBroker,
    cuaTokens,
    cua,
    broker,
    archives,
    registry,
    guest as unknown as GuestService,
    database,
    settings,
    {
      connectorFactory: () => connection,
      tickIntervalMs: 250,
      heartbeatIntervalMs: 5000,
      idleCheckIntervalMs: 60_000,
      workerLifecyclePolicy: { autoArchiveEnabled: false, idleTimeoutMs: 60_000 },
      resumeContextRoot: path.join(ctx.dir, "archives", "resume-contexts"),
    },
    undefined,
    undefined,
    undefined,
    options.runtimeTaskFiles === false ? undefined : taskFiles,
    undefined,
    undefined,
    undefined,
    decisionRequests,
    handoffs,
    routerEvents,
  );
  await service.onModuleInit();
  active = {
    ctx,
    service,
    broker,
    cua,
    tasks,
    connection,
    guest,
    cuaTokens,
    database,
  };
  return active;
}

function runtimeContext(harness: Harness): WorkerRuntimeContext {
  return (harness.service as unknown as { ctx: WorkerRuntimeContext }).ctx;
}

function activeOf(harness: Harness, workerId: string) {
  return runtimeContext(harness).state.active.get(workerId);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => Promise<boolean> | boolean, label: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

const REPORT_PATH = "/home/worker/workspace/result.txt";
const REPORT_BYTES = Buffer.from("server edition verified report\n", "utf8");

function seedReport(harness: Harness): { sha256: string; sizeBytes: number } {
  harness.guest.files.set(REPORT_PATH, REPORT_BYTES);
  return { sha256: sha256Hex(REPORT_BYTES), sizeBytes: REPORT_BYTES.byteLength };
}

function promptAndHold(harness: Harness, workerId: string, input: { text: string }) {
  harness.connection.holdNextPrompt = true;
  return harness.service.prompt(workerId, input);
}

describe("server-edition VM completion channel", () => {
  it("closes the full headless loop: real guest vm_task_complete extension -> CUA broker -> guest evidence verify -> completed task and settled turn", async () => {
    // Do not pass taskFiles into WorkerRuntimeService so claim runs with staged=null.
    const harness = await createHarness({ runtimeTaskFiles: false });
    const report = seedReport(harness);
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-text",
    });
    const workerId = created.worker.id;
    const createSpec = harness.connection.specs.at(-1)!;
    expect(createSpec.capabilities).toEqual(["filesystem", "shell"]);
    expect(createSpec.computerUse).toMatchObject({
      completionOnly: true,
      baseUrl: `http://127.0.0.1:${harness.broker.port}`,
      token: expect.any(String),
    });
    expect(createSpec.systemPrompt).toContain("vm_task_complete");
    expect(createSpec.systemPrompt).not.toContain("vm_screenshot");
    expect(await harness.cuaTokens.findForWorker(workerId)).not.toBeNull();

    // Load the real Guest CUA extension in completion-only mode; it must only register vm_task_complete.
    const guestExt = await loadCompletionOnlyTools(
      harness.ctx,
      linuxCuaExtension,
      createSpec.computerUse!,
      "happy",
    );
    expect(guestExt.names).toEqual(["vm_task_complete"]);

    const prompted = await promptAndHold(harness, workerId, {
      text: "生成 result.txt 并确认 nginx 运行",
    });
    const taskId = prompted.taskId;
    await waitFor(
      () =>
        harness.connection.prompts.length >= 1 &&
        activeOf(harness, workerId)?.taskId === taskId &&
        activeOf(harness, workerId)?.cuaTokenId !== null,
      "headless task claimed with bound CUA token",
    );

    // Even with staged=null the headless claim prompt states the completion contract.
    const claimPrompt = harness.connection.prompts.at(-1)!;
    expect(claimPrompt).toContain("生成 result.txt");
    expect(claimPrompt).toContain("vm_task_complete");
    expect(claimPrompt).toContain("Blocked");
    expect(claimPrompt).not.toContain("vm_screenshot");

    const executionRow = await harness.ctx.app.db
      .selectFrom("task_execution_state")
      .select("requires_observation")
      .where("task_id", "=", taskId)
      .executeTakeFirstOrThrow();
    expect(Number(executionRow.requires_observation)).toBe(0);

    const result = await guestExt.tool("vm_task_complete").execute("complete-call-1", {
      summary: "报告已生成且 nginx 正在运行",
      evidence: [
        { type: "file", path: REPORT_PATH, sha256: report.sha256, sizeBytes: report.sizeBytes },
        { type: "process", name: "nginx" },
      ],
      handoff: { done: "已生成报告", next: "验收" },
    });
    expect(result.details.completed).toBe(false);
    expect((result.details as { taskStatus?: string }).taskStatus).toBe("awaiting_acceptance");
    expect(result.details.taskId).toBe(taskId);

    expect(harness.guest.verifyCalls).toHaveLength(1);
    expect(harness.guest.verifyCalls[0]?.vmId).toBe(harness.ctx.vmId);
    expect(harness.guest.verifyCalls[0]?.checks).toHaveLength(2);
    expect(harness.guest.observeCalls).toBe(0);
    expect(harness.guest.inputCalls).toHaveLength(0);
    expect(harness.connection.abortCalls).toBe(0);

    const awaitingTask = await harness.tasks.get(taskId);
    expect(awaitingTask?.status).toBe("awaiting_acceptance");
    expect((await harness.cua.execution(taskId))?.outcome).toBe("completed");
    const detail = await harness.tasks.detail(taskId);
    expect(detail.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["worker.completion_verified"]),
    );
    const handoffRow = await harness.ctx.app.db
      .selectFrom("task_handoffs")
      .selectAll()
      .where("task_id", "=", taskId)
      .executeTakeFirst();
    expect(handoffRow).toBeDefined();
    expect(JSON.stringify(handoffRow)).toContain("已生成报告");

    // After the Worker finishes its turn, task stays awaiting_acceptance until review.
    harness.connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.service.get(workerId)).worker.status === "idle",
      "headless worker idle after completion",
    );
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
    expect((await harness.tasks.acceptTask(taskId)).status).toBe("completed");
  }, 20_000);

  it("enforces completion-only at the real HTTP CUA broker even if the Guest calls routes directly with its token", async () => {
    const harness = await createHarness();
    seedReport(harness);
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-text",
    });
    const workerId = created.worker.id;
    const computerUse = harness.connection.specs.at(-1)!.computerUse!;
    const baseUrl = computerUse.baseUrl;
    const headers = {
      authorization: `Bearer ${computerUse.token}`,
      "content-type": "application/json",
    };
    const postRaw = async (route: string, body: unknown) => {
      const response = await fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, never> };
    };

    const prompted = await promptAndHold(harness, workerId, { text: "无桌面执行脚本" });
    const taskId = prompted.taskId;
    await waitFor(
      () =>
        harness.connection.prompts.length >= 1 && activeOf(harness, workerId)?.taskId === taskId,
      "headless task running",
    );

    const observe = await postRaw("/v1/observe", {});
    expect(observe.status).not.toBe(200);
    expect((observe.body as { error?: { code?: string } }).error?.code).toBe("desktop_unavailable");

    const actions = await postRaw("/v1/actions", {
      action: { type: "click", point: { x: 10, y: 10 } },
      screenshotId: "fake-shot",
    });
    expect((actions.body as { error?: { code?: string } }).error?.code).toBe("desktop_unavailable");

    const humanVerify = await postRaw("/v1/human-verifications", {
      reason: "需要扫码",
      screenshotId: "fake-shot",
    });
    expect((humanVerify.body as { error?: { code?: string } }).error?.code).toBe(
      "desktop_unavailable",
    );

    // Screenshot evidence rejected without touching observe or guest.verify.
    const screenComplete = await postRaw("/v1/complete", {
      summary: "用截图完成",
      evidence: [
        { type: "screenshot", screenshotId: "fake-shot" },
        { type: "process", name: "nginx" },
      ],
    });
    expect(
      (screenComplete.body as { error?: { code?: string; message?: string } }).error?.code,
    ).toBe("validation_failed");
    expect((screenComplete.body as { error?: { message?: string } }).error?.message).toContain(
      "不支持截图证据",
    );
    expect((await harness.tasks.get(taskId))?.status).toBe("running");

    // Wrong hash rejected by independent Guest verification; task stays running.
    const wrongHash = await postRaw("/v1/complete", {
      summary: "错误哈希",
      evidence: [{ type: "file", path: REPORT_PATH, sha256: "b".repeat(64), sizeBytes: 10 }],
    });
    expect((wrongHash.body as { error?: { code?: string } }).error?.code).toBe("validation_failed");
    expect((await harness.tasks.get(taskId))?.status).toBe("running");

    // Correct file evidence completes over the same token/endpoint.
    const goodComplete = await postRaw("/v1/complete", {
      summary: "正确证据",
      evidence: [{ type: "process", name: "nginx" }],
    });
    expect(goodComplete.status).toBe(200);
    expect(goodComplete.body).toMatchObject({
      ok: true,
      taskId,
      completed: false,
      taskStatus: "awaiting_acceptance",
    });
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");

    expect(harness.guest.observeCalls).toBe(0);
    expect(harness.guest.inputCalls).toHaveLength(0);

    harness.connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.service.get(workerId)).worker.status === "idle",
      "worker idle",
    );
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
  }, 20_000);

  it("pulls declared artifacts and returns handoff through headless vm_task_complete without any desktop call", async () => {
    const harness = await createHarness({ runtimeTaskFiles: true });
    const report = seedReport(harness);
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-text",
    });
    const workerId = created.worker.id;
    const computerUse = harness.connection.specs.at(-1)!.computerUse!;
    const guestExt = await loadCompletionOnlyTools(
      harness.ctx,
      windowsCuaExtension,
      computerUse,
      "artifacts",
    );
    expect(guestExt.names).toEqual(["vm_task_complete"]);

    const prompted = await promptAndHold(harness, workerId, { text: "输出报告并声明产物" });
    const taskId = prompted.taskId;
    await waitFor(
      () =>
        harness.connection.prompts.length >= 1 && activeOf(harness, workerId)?.taskId === taskId,
      "headless task running for artifacts",
    );
    expect(harness.connection.prompts.at(-1)).toContain("产物输出目录");
    expect(harness.connection.prompts.at(-1)).toContain("vm_task_complete");

    const result = await guestExt.tool("vm_task_complete").execute("complete-artifact-1", {
      summary: "报告已产出并回传",
      evidence: [
        { type: "file", path: REPORT_PATH, sha256: report.sha256, sizeBytes: report.sizeBytes },
      ],
      artifacts: [
        {
          path: REPORT_PATH,
          sha256: report.sha256,
          sizeBytes: report.sizeBytes,
          name: "result.txt",
        },
      ],
      handoff: { done: "完成报告", where: REPORT_PATH, next: "复核" },
    });
    expect(result.details.completed).toBe(false);
    expect((result.details as { taskStatus?: string }).taskStatus).toBe("awaiting_acceptance");
    expect(harness.guest.downloadCalls).toEqual([REPORT_PATH]);
    expect(harness.guest.observeCalls).toBe(0);

    const artifactRows = await harness.ctx.app.db
      .selectFrom("task_artifacts")
      .selectAll()
      .where("task_id", "=", taskId)
      .execute();
    expect(artifactRows).toHaveLength(1);
    const storedPath = path.join(harness.database.layout.artifacts, artifactRows[0]!.relative_path);
    expect(await readFile(storedPath)).toEqual(REPORT_BYTES);

    const detail = await harness.tasks.detail(taskId);
    expect(detail.artifacts.length).toBeGreaterThanOrEqual(1);
    expect(harness.connection.abortCalls).toBe(0);

    harness.connection.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.service.get(workerId)).worker.status === "idle",
      "worker idle after artifact completion",
    );
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
    expect((await harness.tasks.acceptTask(taskId)).status).toBe("completed");
  }, 20_000);

  it("preserves completion-only tools and prompts across native and summary resume without observing the screen", async () => {
    const harness = await createHarness();
    const created = await harness.service.create({
      projectId: harness.ctx.projectId,
      vmId: harness.ctx.vmId,
      providerId: "mock",
      model: "mock-text",
    });
    const workerId = created.worker.id;

    await harness.service.archive(workerId);
    const nativeResume = await harness.service.resume(workerId, { mode: "native" });
    expect(nativeResume.restoreMode).toBe("native");
    expect(nativeResume.context.screenshot).toBeNull();
    const nativeSpec = harness.connection.specs.at(-1)!;
    expect(nativeSpec.computerUse).toMatchObject({ completionOnly: true });
    expect(nativeSpec.systemPrompt).toContain("vm_task_complete");
    expect(nativeSpec.systemPrompt).not.toContain("vm_screenshot");
    expect(harness.connection.prompts.at(-1)).toContain("server-edition VM without a desktop");
    expect(harness.connection.prompts.at(-1)).not.toContain("vm_screenshot");
    expect(await harness.cuaTokens.findForWorker(workerId)).not.toBeNull();
    await waitFor(
      async () => (await harness.service.get(workerId)).worker.status === "idle",
      "native resumed headless worker idle",
    );

    await harness.service.archive(workerId);
    const summaryResume = await harness.service.resume(workerId, { mode: "summary" });
    expect(summaryResume.restoreMode).toBe("summary");
    expect(summaryResume.context.screenshot).toBeNull();
    const summarySpec = harness.connection.specs.at(-1)!;
    expect(summarySpec.computerUse).toMatchObject({ completionOnly: true });
    expect(summarySpec.systemPrompt).toContain("Archived Worker session summary");
    expect(summarySpec.systemPrompt).toContain("vm_task_complete file or process evidence");
    expect(summarySpec.systemPrompt).not.toContain("vm_screenshot");
    expect(harness.guest.observeCalls).toBe(0);
    await waitFor(
      async () => (await harness.service.get(workerId)).worker.status === "idle",
      "summary resumed headless worker idle",
    );
  }, 20_000);
});
