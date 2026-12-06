import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WorkerRpcClient,
  type WorkerEngineEvent,
  type WorkerInput,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
  type WorkerTurnContext,
} from "@agent-in-box/agent-runtime";
import type {
  ActiveTaskCard,
  ConversationMessageRecord,
  GuestHealthState,
  TaskRecord,
  VmPowerState,
  WorkerArchiveArtifactRef,
  WorkerArchiveRecord,
  WorkerArchiveSource,
  WorkerRestorePoint,
  WorkerCreateRequest,
  WorkerLifecyclePolicy,
  WorkerModelSwitchRequest,
  WorkerPromptRequest,
  WorkerRecord,
  WorkerRestoreMode,
  WorkerResumeContextRecord,
  WorkerResumeEnvironment,
  WorkerResumeMode,
  WorkerResumeRequest,
  WorkerResumeResult,
  WorkerRuntimeView,
  WorkerSteerResult,
  WorkerView,
} from "@agent-in-box/protocol";
import { isTaskStatus } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { toProjectRecord } from "../persistence/mappers";
import { DatabaseService } from "../persistence/database.service";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import {
  ConversationRepository,
  type AppendConversationMessageInput,
} from "../persistence/repositories/conversation-repository";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { ModelBrokerService } from "../models/model-broker.service";
import { ModelProviderService, type ResolvedModel } from "../models/model-provider.service";
import { ModelTokenService } from "../models/model-token.service";
import { CuaBrokerService } from "../computer-use/cua-broker.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { CuaTokenService } from "../computer-use/cua-token.service";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService, type CreateTaskInput } from "../persistence/services/task-service";
import { SettingsService } from "../settings/settings.service";
import { SupervisorClient } from "../vms/supervisor.client";
import { GuestService } from "../vms/guest.service";
import { PluginService } from "../plugins/plugin.service";
import { PluginDevelopmentService } from "../plugins/plugin-development.service";
import { WorkerRegistryService } from "./worker-registry.service";

export const WORKER_RUNTIME_OPTIONS = Symbol("AGENT_IN_BOX_WORKER_RUNTIME_OPTIONS");

/** Event streams refresh last_active_at at most once per interval. */
const TOUCH_INTERVAL_MS = 5000;
/** Parallel Workers serviced per tick; a slow Guest RPC must not stall the rest. */
const WORKER_TICK_CONCURRENCY = 8;

export interface WorkerGuestTarget {
  workerId: string;
  vmId: string;
  hostPort: number;
  storageRoot: string;
}

export interface WorkerGuestConnection {
  handshake(): Promise<{
    protocolVersion: string;
    engineType: string;
    engineVersion: string;
    sessionVersion: string;
    compatible: boolean;
  }>;
  startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle>;
  resume(
    archiveRef: string,
    spec: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: string }>;
  prompt(sessionId: string, input: WorkerInput): Promise<void>;
  steer(sessionId: string, input: WorkerInput): Promise<"queued" | "handled">;
  followUp(sessionId: string, input: WorkerInput): Promise<"queued" | "handled">;
  abort(sessionId: string, expectedTurn?: WorkerTurnContext): Promise<void>;
  close(sessionId: string): Promise<void>;
  archive(sessionId: string): Promise<{ archiveRef: string; summary: string }>;
  session(sessionId: string): Promise<unknown>;
  subscribe(sessionId: string, listener: (event: WorkerEngineEvent) => void): () => void;
}

export interface WorkerRuntimeOptions {
  connectorFactory?: (target: WorkerGuestTarget) => WorkerGuestConnection;
  tickIntervalMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatFailureThreshold?: number;
  brokerBaseUrl?: string;
  cuaBrokerBaseUrl?: string;
  systemPrompt?: string;
  now?: () => Date;
  workerLifecyclePolicy?: WorkerLifecyclePolicy;
  idleCheckIntervalMs?: number;
  resumeContextRoot?: string;
}

interface ActiveWorker {
  connection: WorkerGuestConnection;
  sessionId: string;
  engineVersion: string;
  sessionVersion: string;
  unsubscribe: () => void;
  tokenId: string;
  cuaTokenId: string;
  leaseId: string | null;
  taskId: string | null;
  executionAttempt: number | null;
  turnId: string | null;
  eventQueue: Promise<void>;
  textBuffer: string;
  aborting: boolean;
  /** True while a turn is being torn down; blocks a new claim on this session. */
  finishing: boolean;
  /** Shared cleanup promise so concurrent finishers await the same teardown. */
  finishingPromise: Promise<void> | null;
  contextInjection: boolean;
  restoreMode: WorkerRestoreMode | null;
  restoredAt: string | null;
  heartbeatFailures: number;
  lastHeartbeatAt: number;
  lastRenewAt: number;
  lastLeaseRenewAt: number;
  completedTaskAt: number | null;
}

interface CapturedResumeContext {
  record: WorkerResumeContextRecord;
  imageBase64: string | null;
  injected: boolean;
}

function currentTurn(active: ActiveWorker): WorkerTurnContext | null {
  if (!active.turnId || !active.taskId || active.executionAttempt === null) return null;
  return {
    turnId: active.turnId,
    taskId: active.taskId,
    executionAttempt: active.executionAttempt,
  };
}

const DEFAULT_SYSTEM_PROMPT = [
  "You are an Agent-in-Box Worker running inside the guest VM.",
  "Operate the guest desktop with the vm_* Computer Use tools when the task requires it.",
  "The current task is provided by the host. Use the guest workspace for files.",
  "You can see the VM screenshots returned by vm_screenshot and vm_* action tools; judge verification screens yourself.",
  "Handle ordinary verification directly: password/login forms, credentials or codes already provided in the task, and normal confirm/verify buttons or links.",
  "Stop and call vm_request_human_verification when the screen needs the human's identity or device: a QR code to scan with the user's phone or account, an image CAPTCHA or puzzle, an SMS/email/authenticator code delivered to the user outside the task, a passkey, biometric or hardware key, or a 'confirm on your phone' prompt.",
  "Never guess verification codes, solve CAPTCHAs, or bypass MFA. After calling vm_request_human_verification, do not perform more desktop actions; the host pauses the task and notifies the human.",
  "Never request or expose host credentials, the VM Supervisor, the Model Broker key, or host filesystem paths.",
  "If the guest is locked or shows a UAC/secure desktop, stop and report that human takeover is required.",
  "If the task cannot be completed safely, explain the blocker in your final message.",
].join("\n");

function systemPromptForOs(base: string, osFamily: string): string {
  const name = osFamily === "windows" ? "Windows" : "Linux";
  return base.includes("inside the guest VM")
    ? base.replace("inside the guest VM", `inside the ${name} VM`)
    : base;
}

function developmentSystemPrompt(base: string, enabled: boolean): string {
  if (!enabled) return base;
  return `${base}\nYou are an explicitly authorized plugin Development Worker. Use guest files and shell to create a self-contained Pi plugin with manifest.json, package.json and npm-testable tests. Call plugin_development_scaffold first when creating a new plugin. Keep the plugin within the requested workspace. When implementation is ready, call plugin_development_register with the package root; the built-in tool validates the package, runs npm test, registers the exact tested bytes, and enables it only if this Worker was granted current-project auto-enable. Never request host credentials, broaden plugin scope, or bypass the development broker.`;
}

/**
 * A Computer Use Worker must see screenshots. The default preserves the legacy
 * text+image behavior for models saved before input modalities were exposed.
 */
function modelInputs(model: ResolvedModel): readonly ("text" | "image")[] {
  return model.model.input ?? ["text", "image"];
}

function assertImageCapableWorkerModel(model: ResolvedModel): void {
  if (!modelInputs(model).includes("image")) {
    throw new PersistenceError(
      "validation_failed",
      `Worker 模型 ${model.provider.id}/${model.model.id} 未声明 image 输入；Computer Use Worker 需要多模态模型`,
    );
  }
}

export interface WorkerExecutionExpectation {
  taskId: string;
  executionAttempt: number;
}

/** Accepts a task generation only while the Worker still owns exactly it. */
function assertExpectedExecution(
  active: { taskId: string | null; executionAttempt: number | null },
  expected?: WorkerExecutionExpectation,
): void {
  if (!expected) return;
  if (active.taskId !== expected.taskId || active.executionAttempt !== expected.executionAttempt) {
    throw new PersistenceError(
      "conflict",
      "Worker 已切换到其他任务或执行代际，拒绝把指令发送给当前回合",
    );
  }
}

@Injectable()
export class WorkerRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerRuntimeService.name);
  private readonly active = new Map<string, ActiveWorker>();
  private readonly tickIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatFailureThreshold: number;
  private readonly connectorFactory: (target: WorkerGuestTarget) => WorkerGuestConnection;
  private readonly now: () => Date;
  private readonly systemPrompt: string;
  private readonly brokerBaseUrlOverride?: string;
  private readonly cuaBrokerBaseUrlOverride?: string;
  private readonly lifecyclePolicyOverride?: WorkerLifecyclePolicy;
  private readonly idleCheckIntervalMs: number;
  private readonly resumeContextRoot: string;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private lastIdleCheckAt = 0;
  /** Last last_active_at write per Worker, so text deltas stop writing every event. */
  private readonly lastTouchAt = new Map<string, number>();
  /** Workers with a reconcile/claim in flight; one Worker never runs both. */
  private readonly busyWorkers = new Set<string>();

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly workers: WorkerRepository,
    private readonly outbox: OutboxRepository,
    private readonly tasks: TaskService,
    private readonly leases: LeaseService,
    private readonly leaseRepository: LeaseRepository,
    private readonly supervisor: SupervisorClient,
    private readonly providers: ModelProviderService,
    private readonly tokens: ModelTokenService,
    private readonly broker: ModelBrokerService,
    private readonly cuaTokens: CuaTokenService,
    private readonly cua: CuaExecutionService,
    private readonly cuaBrokerService: CuaBrokerService,
    private readonly archives: WorkerArchiveRepository,
    private readonly registry: WorkerRegistryService,
    private readonly guest: GuestService,
    private readonly database: DatabaseService,
    private readonly settings: SettingsService,
    @Optional() @Inject(WORKER_RUNTIME_OPTIONS) options: WorkerRuntimeOptions = {},
    @Optional() private readonly plugins?: PluginService,
    @Optional() private readonly development?: PluginDevelopmentService,
    // Appended last so existing positional construction in tests keeps working.
    @Optional()
    @Inject(ConversationRepository)
    private readonly conversations?: ConversationRepository,
  ) {
    this.tickIntervalMs = Math.max(250, options.tickIntervalMs ?? 750);
    this.heartbeatIntervalMs = Math.max(1000, options.heartbeatIntervalMs ?? 10_000);
    this.heartbeatFailureThreshold = Math.max(1, options.heartbeatFailureThreshold ?? 3);
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.now = options.now ?? (() => new Date());
    this.idleCheckIntervalMs = Math.max(1000, options.idleCheckIntervalMs ?? 10_000);
    if (options.workerLifecyclePolicy) this.lifecyclePolicyOverride = options.workerLifecyclePolicy;
    this.resumeContextRoot =
      options.resumeContextRoot ?? path.join(database.layout.archives, "resume-contexts");
    if (options.brokerBaseUrl) this.brokerBaseUrlOverride = options.brokerBaseUrl;
    if (options.cuaBrokerBaseUrl) this.cuaBrokerBaseUrlOverride = options.cuaBrokerBaseUrl;
    if (options.connectorFactory) {
      this.connectorFactory = options.connectorFactory;
    } else {
      this.connectorFactory = (target) =>
        new WorkerRpcClient({
          baseUrl: `http://${
            process.env.AGENT_IN_BOX_GUEST_LOOPBACK_HOST?.trim() || "127.0.0.2"
          }:${target.hostPort}`,
          tokenFile:
            process.env.AGENT_IN_BOX_WORKER_TOKEN_FILE?.trim() ||
            `${target.storageRoot}/worker-rpc.token`,
        });
    }
  }

  async onModuleInit(): Promise<void> {
    await this.reconcileRestart();
    this.timer = setInterval(() => void this.tick(), this.tickIntervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const worker of this.active.values()) worker.unsubscribe();
    this.active.clear();
    // Do not kill Guest Pi processes on control-plane exit. The next start
    // reconciles their persisted bindings instead of pretending they still run.
  }

  async create(input: WorkerCreateRequest): Promise<WorkerView> {
    const project = await this.db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", input?.projectId)
      .executeTakeFirst();
    if (!project) throw new PersistenceError("not_found", `项目不存在：${input?.projectId}`);
    if (project.archived_at) throw new PersistenceError("conflict", "已归档项目不能创建 Worker");
    if (input.developmentMode === true && !this.development) {
      throw new PersistenceError("unavailable", "插件开发 Broker 不可用");
    }
    const mcpEnabled = toProjectRecord(project).agentConfig.mcpEnabled;
    const binding = await this.db
      .selectFrom("project_vm_bindings")
      .select(["guest_workspace_path"])
      .where("project_id", "=", input.projectId)
      .where("vm_id", "=", input.vmId)
      .executeTakeFirst();
    if (!binding) throw new PersistenceError("validation_failed", "目标 VM 尚未绑定到该项目");
    const vm = await this.requireVm(input.vmId);
    if (vm.powerState !== "running") {
      throw new PersistenceError("conflict", "只有运行中的 VM 可以启动 Worker");
    }
    const archive = input.restoreArchiveId
      ? await this.requireArchiveForRestore(input.restoreArchiveId, input.projectId, input.vmId)
      : undefined;
    const conversationInput =
      archive && !input.conversationId
        ? { ...input, conversationId: archive.conversationId }
        : input;
    const conversationId = await this.resolveConversation(conversationInput);
    if (!archive && input.forceNew !== true) {
      const existing = await this.workers.findReusable(input.projectId, input.vmId, conversationId);
      if (existing) {
        if (!this.active.has(existing.id)) {
          throw new PersistenceError(
            "conflict",
            `Worker ${existing.id} 已存在（${existing.status}）；请恢复或归档后重试`,
          );
        }
        return this.view(existing);
      }
    }
    const model = await this.providers.resolve(input.providerId, input.model);
    assertImageCapableWorkerModel(model);
    const runtime = await this.supervisor.get(input.vmId);
    if (!runtime.workerHostPort) {
      throw new PersistenceError("unavailable", "该 VM 没有分配 Guest Worker RPC 回环端口");
    }
    const target: WorkerGuestTarget = {
      workerId: "",
      vmId: input.vmId,
      hostPort: runtime.workerHostPort,
      storageRoot: vm.storageRoot,
    };
    const connection = this.connectorFactory(target);
    const handshake = await connection.handshake().catch((error: unknown) => {
      throw new PersistenceError(
        "unavailable",
        `无法连接 Guest Worker RPC：${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (!handshake.compatible) {
      throw new PersistenceError(
        "conflict",
        `Worker RPC/Engine 版本不兼容（protocol=${handshake.protocolVersion}, engine=${handshake.engineVersion}, session=${handshake.sessionVersion}）`,
      );
    }
    if (
      handshake.engineVersion !== PI_ENGINE_VERSION ||
      handshake.sessionVersion !== PI_SESSION_FORMAT_VERSION
    ) {
      throw new PersistenceError(
        "conflict",
        `Worker 版本不兼容：要求 Pi ${PI_ENGINE_VERSION} / Session ${PI_SESSION_FORMAT_VERSION}，Guest 为 ${handshake.engineVersion} / ${handshake.sessionVersion}`,
      );
    }
    const worker = await this.workers.createWorker({
      projectId: input.projectId,
      vmId: input.vmId,
      conversationId,
      engineType: "pi-rpc",
      engineVersion: handshake.engineVersion,
      capabilitySet:
        input.developmentMode === true ? ["computer_use", "filesystem", "shell"] : ["computer_use"],
      developmentMode: input.developmentMode === true,
      developmentAutoEnable: input.developmentMode === true && input.aiPluginAutoEnable === true,
    });
    let issuedTokens: Awaited<ReturnType<WorkerRuntimeService["issueWorkerTokens"]>>;
    try {
      issuedTokens = await this.issueWorkerTokens(worker, model.provider.id, model.model.id);
    } catch (error) {
      await this.workers.updateRuntime(worker.id, {
        status: "failed",
        currentTaskId: null,
        lastErrorCode: "token_issue_failed",
        lastErrorMessage: errorMessage(error),
      });
      throw error;
    }
    const { token, cuaToken } = issuedTokens;
    try {
      const pluginSession = await this.newPluginSession(worker.id, worker.projectId);
      const development =
        input.developmentMode === true
          ? await this.development!.issue({
              workerId: worker.id,
              projectId: worker.projectId,
              autoEnable: input.aiPluginAutoEnable === true,
            })
          : null;
      const handle = await connection.startSession({
        workerId: worker.id,
        projectId: worker.projectId,
        vmId: worker.vmId,
        workspacePath: binding.guest_workspace_path,
        engineType: "pi-rpc",
        engineVersion: PI_ENGINE_VERSION,
        sessionVersion: PI_SESSION_FORMAT_VERSION,
        systemPrompt: archive
          ? summarySystemPrompt(systemPromptForOs(this.systemPrompt, vm.osFamily), archive.summary)
          : developmentSystemPrompt(
              systemPromptForOs(this.systemPrompt, vm.osFamily),
              input.developmentMode === true,
            ),
        capabilities:
          input.developmentMode === true
            ? ["computer_use", "filesystem", "shell"]
            : ["computer_use"],
        mcpEnabled,
        provider: model.provider.id,
        model: model.model.id,
        modelBroker: {
          baseUrl: this.brokerBaseUrl(),
          token: token.token,
          provider: model.provider.id,
          model: model.model.id,
          api: model.provider.api,
          reasoning: model.model.reasoning === true,
          input: [...modelInputs(model)],
        },
        computerUse: {
          baseUrl: this.cuaBrokerBaseUrl(),
          token: cuaToken.token,
        },
        ...pluginSession,
        ...(development
          ? {
              pluginDevelopment: {
                baseUrl: this.development!.guestBaseUrl(),
                token: development.token,
              },
            }
          : {}),
      });
      await Promise.all([
        this.tokens.bindSession(token.context.id, handle.sessionId),
        this.cuaTokens.bindSession(cuaToken.context.id, handle.sessionId),
      ]);
      const updated = await this.workers.updateRuntime(worker.id, {
        status: "idle",
        agentSessionRef: handle.archiveRef ?? null,
        sessionVersion: handle.sessionVersion ?? handshake.sessionVersion,
        pluginSnapshotId: pluginSession.pluginSnapshotId ?? null,
        lastHeartbeatAt: nowIso(),
        lastErrorCode: null,
        lastErrorMessage: null,
        brokerTokenId: token.context.id,
        providerId: model.provider.id,
        modelId: model.model.id,
      });
      this.attach(worker.id, connection, handle, token.context.id, cuaToken.context.id);
      if (archive) {
        await this.restoreContext(worker, binding.guest_workspace_path, archive, "summary", null);
        this.scheduleTick();
        return this.get(worker.id);
      }
      this.scheduleTick();
      return this.view(updated ?? worker);
    } catch (error) {
      this.detachActive(worker.id);
      await Promise.all([
        this.tokens.revoke(token.context.id, "worker_start_failed"),
        this.cuaTokens.revoke(cuaToken.context.id, "worker_start_failed"),
        this.development?.revokeWorker(worker.id) ?? Promise.resolve(),
      ]);
      await this.workers.updateRuntime(worker.id, {
        status: "failed",
        lastErrorCode: "worker_start_failed",
        lastErrorMessage: errorMessage(error),
      });
      throw new PersistenceError("unavailable", `Worker 会话启动失败：${errorMessage(error)}`);
    }
  }

  async list(projectId?: string): Promise<WorkerView[]> {
    const workers = projectId
      ? await this.workers.listByProject(projectId, 100)
      : await this.workers.listActive(undefined, 100);
    return workers.map((worker) => this.view(worker));
  }

  async get(workerId: string): Promise<WorkerView> {
    return this.view(await this.requireWorker(workerId));
  }

  async prompt(
    workerId: string,
    input: WorkerPromptRequest,
    idempotencyKey?: string,
  ): Promise<{ taskId: string; worker: WorkerView }> {
    const worker = await this.requireWorker(workerId);
    const active = this.active.get(workerId);
    if (!active || worker.status !== "idle") {
      throw new PersistenceError(
        "conflict",
        worker.status === "archived"
          ? "Worker 已归档，请先恢复会话"
          : worker.status === "failed"
            ? "Worker 已失败，请先恢复会话"
            : "Worker 正在执行任务，请使用 steer 或 follow-up",
      );
    }
    const text = validatePromptText(input?.text);
    const requestKey = idempotencyKey?.trim() || randomUUID();
    const messageKey = `worker-message:${workerId}:${requestKey}`;
    // The task and its user message are created in one transaction under stable
    // idempotency keys. A retry after "task created, message missing" appends the
    // message exactly once instead of duplicating it or losing it.
    const createInput: CreateTaskInput = {
      projectId: worker.projectId,
      vmId: worker.vmId,
      originConversationId: worker.conversationId,
      objective: text,
      idempotencyKey: `worker:${workerId}:${requestKey}`,
      initialMessage: {
        conversationId: worker.conversationId,
        taskId: null,
        role: "user",
        kind: "prompt",
        content: text,
        idempotencyKey: messageKey,
        workerId: worker.id,
      },
    };
    const task = await this.tasks.create(createInput);
    if (task.created) {
      // Same key as initialMessage: whichever path wrote it first, the other is
      // a no-op.
      await this.appendMessage(worker, task.task.id, "user", "prompt", text, messageKey);
    }
    await this.touchWorker(workerId, true);
    // Claim only this Worker: the HTTP call must not wait for a full tick over
    // every other Worker.
    await this.claimWorkerOnce(workerId);
    return { taskId: task.task.id, worker: await this.get(workerId) };
  }

  async steer(
    workerId: string,
    input: WorkerPromptRequest,
    expected?: WorkerExecutionExpectation,
  ): Promise<WorkerSteerResult> {
    const worker = await this.requireWorker(workerId);
    const active = this.active.get(workerId);
    if (!active || !active.taskId)
      throw new PersistenceError("conflict", "Worker 当前没有运行中的任务");
    assertExpectedExecution(active, expected);
    const task = await this.tasks.get(active.taskId);
    if (!task || task.status !== "running") {
      throw new PersistenceError("conflict", "Worker 当前任务不处于运行状态");
    }
    const taskId = active.taskId;
    const text = validatePromptText(input?.text);
    const turn = currentTurn(active);
    const disposition = await active.connection.steer(active.sessionId, {
      text,
      ...(turn ? { turn } : {}),
    });
    // Attribute the input to the generation captured before the RPC, never to
    // whatever the Worker happens to own when the call returns.
    await this.recordInput(workerId, "steer", text, disposition);
    await this.appendMessage(worker, taskId, "user", "steer", text);
    await this.tasks.recordWorkerEvent(taskId, "worker.steer", { disposition });
    return { disposition, taskId };
  }

  async followUp(
    workerId: string,
    input: WorkerPromptRequest,
    expected?: WorkerExecutionExpectation,
  ): Promise<WorkerSteerResult> {
    const worker = await this.requireWorker(workerId);
    const active = this.active.get(workerId);
    if (!active) throw new PersistenceError("conflict", "Worker 会话未连接");
    assertExpectedExecution(active, expected);
    const taskId = active.taskId;
    const text = validatePromptText(input?.text);
    const turn = currentTurn(active);
    const disposition = await active.connection.followUp(active.sessionId, {
      text,
      ...(turn ? { turn } : {}),
    });
    await this.recordInput(workerId, "follow_up", text, disposition);
    await this.appendMessage(worker, taskId, "user", "follow_up", text);
    if (taskId) {
      await this.tasks.recordWorkerEvent(taskId, "worker.follow_up", { disposition });
    }
    return { disposition, taskId };
  }

  async abort(workerId: string, reason = "用户中止 Worker 回合"): Promise<WorkerView> {
    const worker = await this.requireWorker(workerId);
    const active = this.active.get(workerId);
    if (!active) throw new PersistenceError("conflict", "Worker 会话未连接");
    await this.abortTurn(worker, active, "worker_aborted", reason, false);
    return this.get(workerId);
  }

  async archive(
    workerId: string,
    options: { source?: WorkerArchiveSource; reason?: string; signal?: AbortSignal } = {},
  ): Promise<WorkerView> {
    options.signal?.throwIfAborted();
    const worker = await this.requireWorker(workerId);
    const active = this.active.get(workerId);
    if (!active) throw new PersistenceError("conflict", "Worker 会话未连接，无法安全归档");
    if (active.taskId) throw new PersistenceError("conflict", "Worker 仍有运行任务，不能归档");
    if (active.leaseId) {
      throw new PersistenceError("conflict", "Worker 仍持有 Execution Lease，不能归档");
    }
    if (active.contextInjection) {
      throw new PersistenceError("conflict", "Worker 正在注入恢复上下文，不能归档");
    }
    const blockers = await this.registry.archiveBlockers(workerId);
    if (blockers.blocked) {
      throw new PersistenceError("conflict", `Worker 归档被阻止：${blockers.reasons.join("；")}`);
    }
    const binding = await this.db
      .selectFrom("project_vm_bindings")
      .select(["guest_workspace_path"])
      .where("project_id", "=", worker.projectId)
      .where("vm_id", "=", worker.vmId)
      .executeTakeFirst();
    const restorePoint = await this.buildRestorePoint(
      worker,
      binding?.guest_workspace_path ?? null,
    );
    const artifacts = await this.collectArtifacts(workerId);
    const latest = this.active.get(workerId);
    if (!latest || latest.taskId || latest.leaseId) {
      throw new PersistenceError("conflict", "Worker 正在开始执行任务，不能归档");
    }
    if (!(await this.workers.markArchivingIfIdle(workerId))) {
      throw new PersistenceError("conflict", "Worker 已认领任务，不能归档");
    }
    let archived: { archiveRef: string; summary: string };
    try {
      archived = await active.connection.archive(active.sessionId);
    } catch (error) {
      await this.workers.updateRuntime(workerId, { status: "idle", currentTaskId: null });
      throw new PersistenceError(
        "unavailable",
        `Worker 会话归档失败，未修改归档状态：${errorMessage(error)}`,
      );
    }
    // The Guest session is already stopped. Detach this exact generation before
    // any further await so aborts, slow summaries and SSE EOF cannot leave a
    // stale active entry or allow an old subscription to affect a later resume.
    active.unsubscribe();
    if (this.active.get(workerId) === active) {
      this.active.delete(workerId);
      this.lastTouchAt.delete(workerId);
    }
    let updated: WorkerRecord | undefined;
    try {
      const summary = await this.combineArchiveSummary(worker, archived.summary, restorePoint);
      await Promise.all([
        this.tokens.revoke(active.tokenId, "worker_archived"),
        this.cuaTokens.revoke(active.cuaTokenId, "worker_archived"),
        this.development?.revokeWorker(workerId) ?? Promise.resolve(),
      ]);
      if (active.leaseId) await this.leases.release(worker.vmId, active.leaseId);
      options.signal?.throwIfAborted();
      const archive = await this.archives.create({
        workerId,
        projectId: worker.projectId,
        vmId: worker.vmId,
        conversationId: worker.conversationId,
        archiveRef: archived.archiveRef,
        engineType: worker.engineType,
        engineVersion: worker.engineVersion,
        sessionVersion: worker.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
        summary,
        restorePoint,
        artifacts,
        source: options.source ?? "manual",
      });
      updated = await this.workers.updateRuntime(workerId, {
        status: "archived",
        currentTaskId: null,
        agentSessionRef: archived.archiveRef,
        archiveSummary: summary,
        lastHeartbeatAt: null,
        brokerTokenId: null,
      });
      await this.db
        .updateTable("workers")
        .set({ archived_at: nowIso() })
        .where("id", "=", workerId)
        .execute();
      await this.outbox.append(
        "worker.archived",
        {
          workerId,
          summaryRef: archived.archiveRef,
          archiveId: archive.id,
          source: archive.source,
        },
        nowIso(),
      );
    } catch (error) {
      // The Guest session is already stopped. Persist an explicit failure instead
      // of leaving the Worker stuck in "archiving" with no live session.
      await this.workers.updateRuntime(workerId, {
        status: "failed",
        currentTaskId: null,
        lastErrorCode: "worker_archive_persist_failed",
        lastErrorMessage: errorMessage(error),
      });
      throw new PersistenceError(
        "unavailable",
        `Worker 已停止但归档记录写入失败：${errorMessage(error)}`,
      );
    }
    // updateRuntime was read before archived_at was written, so re-read the row
    // to return the same archive state a subsequent GET would report.
    const final = (await this.workers.getWorker(workerId)) ?? updated ?? worker;
    return this.view(final);
  }

  async switchModel(workerId: string, input: WorkerModelSwitchRequest): Promise<WorkerView> {
    const worker = await this.requireWorker(workerId);
    if (worker.status !== "idle") {
      throw new PersistenceError("conflict", "只有空闲 Worker 可以切换模型");
    }
    const active = this.active.get(workerId);
    if (!active) throw new PersistenceError("conflict", "Worker 会话未连接");
    if (
      typeof input?.providerId !== "string" ||
      !input.providerId.trim() ||
      typeof input.model !== "string" ||
      !input.model.trim()
    ) {
      throw new PersistenceError("validation_failed", "切换模型必须指定 Provider 和模型");
    }
    // Validate the target before archiving so an invalid selection cannot stop
    // the current Worker.
    const model = await this.providers.resolve(
      input.providerId.trim(),
      input.model.trim(),
      "worker",
    );
    assertImageCapableWorkerModel(model);
    await this.archive(workerId, { source: "manual", reason: "model_switch" });
    try {
      return await this.create({
        projectId: worker.projectId,
        vmId: worker.vmId,
        conversationId: worker.conversationId,
        providerId: model.provider.id,
        model: model.model.id,
        forceNew: true,
      });
    } catch (error) {
      throw new PersistenceError(
        "unavailable",
        `旧 Worker 已归档，但新模型会话启动失败：${errorMessage(error)}`,
      );
    }
  }

  async resume(
    workerId: string,
    request: WorkerResumeRequest = {},
    signal?: AbortSignal,
  ): Promise<WorkerResumeResult> {
    signal?.throwIfAborted();
    const worker = await this.requireWorker(workerId);
    if (this.active.has(workerId)) throw new PersistenceError("conflict", "Worker 已经连接");
    if (worker.status !== "archived" && worker.status !== "failed") {
      throw new PersistenceError("conflict", `Worker 状态 ${worker.status} 不能恢复`);
    }
    const mode = normalizeResumeMode(request.mode);
    const archive = await this.archives.latestForWorker(workerId, "available");
    const nativeRef = worker.agentSessionRef ?? archive?.archiveRef ?? null;
    const summaryText = archive?.summary ?? worker.archiveSummary ?? null;
    const nativeCompatible =
      worker.engineType === "pi-rpc" &&
      worker.engineVersion === PI_ENGINE_VERSION &&
      (worker.sessionVersion === null || worker.sessionVersion === PI_SESSION_FORMAT_VERSION) &&
      (!archive ||
        (archive.engineVersion === PI_ENGINE_VERSION &&
          archive.sessionVersion === PI_SESSION_FORMAT_VERSION));
    let restoreMode: WorkerRestoreMode;
    let notice: string | null = null;
    if (mode === "native") {
      if (!nativeRef) throw new PersistenceError("conflict", "Worker 没有可恢复的原生会话");
      if (!nativeCompatible) {
        throw new PersistenceError(
          "conflict",
          `原生会话版本不兼容：要求 Pi ${PI_ENGINE_VERSION} / Session ${PI_SESSION_FORMAT_VERSION}`,
        );
      }
      restoreMode = "native";
    } else if (mode === "summary") {
      if (!summaryText) throw new PersistenceError("conflict", "Worker 没有可用的归档摘要");
      restoreMode = "summary";
    } else if (nativeRef && nativeCompatible) {
      restoreMode = "native";
    } else if (summaryText) {
      restoreMode = "summary";
      notice = nativeRef
        ? `原生会话版本不兼容（engine=${worker.engineVersion}, session=${worker.sessionVersion ?? "未知"}），已按归档摘要创建新的 Agent Session`
        : "Worker 没有可恢复的原生会话，已按归档摘要创建新的 Agent Session";
    } else {
      throw new PersistenceError("conflict", "Worker 没有可恢复的会话引用或摘要");
    }
    const [binding, vm, model, project] = await Promise.all([
      this.db
        .selectFrom("project_vm_bindings")
        .select(["guest_workspace_path"])
        .where("project_id", "=", worker.projectId)
        .where("vm_id", "=", worker.vmId)
        .executeTakeFirst(),
      this.requireVm(worker.vmId),
      this.providers.resolve(worker.providerId ?? undefined, worker.modelId ?? undefined),
      this.db
        .selectFrom("projects")
        .selectAll()
        .where("id", "=", worker.projectId)
        .executeTakeFirstOrThrow(),
    ]);
    if (!binding) throw new PersistenceError("conflict", "目标 VM 已解绑，不能恢复 Worker");
    assertImageCapableWorkerModel(model);
    if (vm.powerState !== "running") throw new PersistenceError("conflict", "目标 VM 未运行");
    const runtime = await this.supervisor.get(worker.vmId);
    if (!runtime.workerHostPort) {
      throw new PersistenceError("unavailable", "VM 没有 Worker RPC 端口");
    }
    signal?.throwIfAborted();
    await this.workers.updateRuntime(workerId, {
      status: worker.status === "failed" ? "starting" : "restoring",
      currentTaskId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    });
    const target: WorkerGuestTarget = {
      workerId,
      vmId: worker.vmId,
      hostPort: runtime.workerHostPort,
      storageRoot: vm.storageRoot,
    };
    let connection = this.connectorFactory(target);
    const { token, cuaToken } = await this.issueResumeTokens(
      worker,
      model.provider.id,
      model.model.id,
    );
    try {
      const development =
        worker.developmentMode === true
          ? await this.development?.issue({
              workerId,
              projectId: worker.projectId,
              autoEnable: worker.developmentAutoEnable === true,
            })
          : null;
      if (worker.developmentMode === true && !development) {
        throw new PersistenceError("unavailable", "插件开发 Broker 不可用");
      }
      const baseSpec = await this.existingPluginSession(
        worker,
        this.sessionSpec(
          worker,
          binding.guest_workspace_path,
          model.provider.id,
          model.model.id,
          token.token,
          cuaToken.token,
          model.provider.api,
          model.model.reasoning === true,
          restoreMode === "summary" && summaryText
            ? summarySystemPrompt(this.systemPrompt, summaryText)
            : undefined,
          toProjectRecord(project).agentConfig.mcpEnabled,
          modelInputs(model),
        ),
      );
      if (development) {
        baseSpec.pluginDevelopment = {
          baseUrl: this.development!.guestBaseUrl(),
          token: development.token,
        };
      }
      let handle: WorkerSessionHandle;
      if (restoreMode === "native" && nativeRef) {
        try {
          handle = await connection.resume(nativeRef, baseSpec);
        } catch (error) {
          if (mode !== "auto" || !summaryText) throw error;
          restoreMode = "summary";
          notice = `原生会话恢复失败（${errorMessage(error)}），已按归档摘要创建新的 Agent Session`;
          connection = this.connectorFactory(target);
          handle = await connection.startSession({
            ...baseSpec,
            systemPrompt: summarySystemPrompt(this.systemPrompt, summaryText),
          });
        }
      } else {
        handle = await connection.startSession(baseSpec);
      }
      await Promise.all([
        this.tokens.bindSession(token.context.id, handle.sessionId),
        this.cuaTokens.bindSession(cuaToken.context.id, handle.sessionId),
      ]);
      signal?.throwIfAborted();
      await this.workers.updateRuntime(workerId, {
        status: "restoring",
        currentTaskId: null,
        agentSessionRef: handle.archiveRef ?? nativeRef,
        sessionVersion: handle.sessionVersion ?? worker.sessionVersion,
        lastHeartbeatAt: nowIso(),
        lastErrorCode: null,
        lastErrorMessage: null,
        brokerTokenId: token.context.id,
      });
      await this.db
        .updateTable("workers")
        .set({ archived_at: null })
        .where("id", "=", workerId)
        .execute();
      this.attach(workerId, connection, handle, token.context.id, cuaToken.context.id);
      const context = await this.restoreContext(
        worker,
        binding.guest_workspace_path,
        archive ?? null,
        restoreMode,
        notice,
      );
      signal?.throwIfAborted();
      if (archive) await this.archives.markRestored(archive.id);
      if (!context.injected) {
        notice = `${notice ? `${notice}；` : ""}恢复环境注入失败，请在下一回合先调用 vm_screenshot 重新观察`;
        await this.workers.updateRuntime(workerId, { status: "idle", currentTaskId: null });
      }
      this.logger.log(
        `Worker ${workerId} restored with ${restoreMode} session${notice ? `: ${notice}` : ""}`,
      );
      await this.outbox.append(
        "worker.resumed",
        {
          workerId,
          restoreMode,
          archiveId: archive?.id ?? null,
          notice,
        },
        nowIso(),
      );
      this.scheduleTick();
      return {
        worker: await this.get(workerId),
        restoreMode,
        context: context.record,
        notice,
      };
    } catch (error) {
      const active = this.active.get(workerId);
      this.detachActive(workerId);
      if (active) {
        await active.connection.close(active.sessionId).catch(() => undefined);
      }
      await Promise.all([
        this.tokens.revoke(token.context.id, "worker_resume_failed"),
        this.cuaTokens.revoke(cuaToken.context.id, "worker_resume_failed"),
        this.development?.revokeWorker(workerId) ?? Promise.resolve(),
      ]);
      await this.workers.updateRuntime(workerId, {
        status: "failed",
        lastErrorCode: "worker_resume_failed",
        lastErrorMessage: errorMessage(error),
      });
      throw new PersistenceError("unavailable", `Worker 会话恢复失败：${errorMessage(error)}`);
    }
  }

  /**
   * Issues both tokens for resume. A CUA token failure used to leave the model
   * token valid and the Worker stuck in "restoring" until a control-plane
   * restart; now it revokes the issued token and marks the Worker failed.
   */
  private async issueResumeTokens(worker: WorkerRecord, providerId: string, modelId: string) {
    try {
      const token = await this.tokens.issue({
        workerId: worker.id,
        vmId: worker.vmId,
        sessionId: "pending",
        providerId,
        model: modelId,
        taskId: null,
      });
      try {
        const cuaToken = await this.cuaTokens.issue({
          workerId: worker.id,
          vmId: worker.vmId,
          sessionId: "pending",
          taskId: null,
        });
        return { token, cuaToken };
      } catch (error) {
        await this.tokens.revoke(token.context.id, "worker_resume_failed").catch(() => undefined);
        throw error;
      }
    } catch (error) {
      await this.workers.updateRuntime(worker.id, {
        status: "failed",
        currentTaskId: null,
        lastErrorCode: "worker_resume_token_failed",
        lastErrorMessage: errorMessage(error),
      });
      throw new PersistenceError("unavailable", `Worker 会话恢复失败：${errorMessage(error)}`);
    }
  }

  private async issueWorkerTokens(worker: WorkerRecord, providerId: string, modelId: string) {
    const token = await this.tokens.issue({
      workerId: worker.id,
      vmId: worker.vmId,
      sessionId: "pending",
      providerId,
      model: modelId,
      taskId: null,
    });
    try {
      const cuaToken = await this.cuaTokens.issue({
        workerId: worker.id,
        vmId: worker.vmId,
        sessionId: "pending",
        taskId: null,
      });
      return { token, cuaToken };
    } catch (error) {
      await this.tokens.revoke(token.context.id, "token_issue_failed").catch(() => undefined);
      throw error;
    }
  }

  private async newPluginSession(
    workerId: string,
    projectId: string,
  ): Promise<Pick<WorkerSessionSpec, "pluginSnapshotId" | "pluginPackages">> {
    if (!this.plugins) return {};
    const snapshot = await this.plugins.snapshot(workerId, projectId);
    return {
      pluginSnapshotId: snapshot.id,
      pluginPackages: await this.plugins.packages(snapshot),
    };
  }

  private async existingPluginSession(
    worker: WorkerRecord,
    spec: WorkerSessionSpec,
  ): Promise<WorkerSessionSpec> {
    if (!this.plugins || !worker.pluginSnapshotId) return spec;
    const snapshot = await this.plugins.snapshotById(worker.pluginSnapshotId);
    if (!snapshot) throw new PersistenceError("conflict", "Worker 的插件会话快照不存在");
    return {
      ...spec,
      pluginSnapshotId: snapshot.id,
      pluginPackages: await this.plugins.packages(snapshot),
    };
  }

  private detachActive(workerId: string): void {
    const active = this.active.get(workerId);
    if (!active) return;
    active.unsubscribe();
    this.active.delete(workerId);
  }

  async messages(workerId: string, limit = 100): Promise<ConversationMessageRecord[]> {
    const worker = await this.requireWorker(workerId);
    const rows = await this.db
      .selectFrom("conversation_messages")
      .selectAll()
      .where("conversation_id", "=", worker.conversationId)
      .where("worker_id", "=", workerId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(200, limit)))
      .execute();
    return rows.reverse().map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      workerId: row.worker_id,
      taskId: row.task_id,
      role: row.role === "user" ? "user" : "assistant",
      mode: row.mode as ConversationMessageRecord["mode"],
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  private async requireArchiveForRestore(
    archiveId: string,
    projectId: string,
    vmId: string,
  ): Promise<WorkerArchiveRecord> {
    const archive = await this.archives.get(archiveId);
    if (!archive) throw new PersistenceError("not_found", `归档不存在：${archiveId}`);
    if (archive.projectId !== projectId || archive.vmId !== vmId) {
      throw new PersistenceError("validation_failed", "归档不属于目标项目或 VM");
    }
    return archive;
  }

  private async restoreContext(
    worker: WorkerRecord,
    workspacePath: string,
    archive: WorkerArchiveRecord | null,
    restoreMode: WorkerRestoreMode,
    notice: string | null,
  ): Promise<CapturedResumeContext> {
    const environment = await this.buildResumeEnvironment(worker, workspacePath, archive);
    const contextId = randomUUID();
    const createdAt = nowIso();
    let imageBase64: string | null = null;
    let screenshot: WorkerResumeContextRecord["screenshot"] = null;
    let screenshotPath: string | null = null;
    try {
      const observed = await this.guest.observe(worker.vmId);
      const bytes = Buffer.from(observed.screenshot.dataBase64, "base64");
      if (bytes.byteLength > 0) {
        const hash = createHash("sha256").update(bytes).digest("hex");
        // Keep the base64 payload well below the 16 MiB Worker RPC body cap.
        if (bytes.byteLength <= 8 * 1024 * 1024) {
          await mkdir(this.resumeContextRoot, { recursive: true, mode: 0o700 });
          const file = path.join(
            this.resumeContextRoot,
            `${worker.id}-${Date.now()}-${randomUUID()}.png`,
          );
          await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
          screenshotPath = file;
          imageBase64 = observed.screenshot.dataBase64;
        }
        screenshot = {
          width: observed.screenshot.width,
          height: observed.screenshot.height,
          sha256: hash,
          capturedAt: observed.screenshot.capturedAt,
        };
      }
    } catch (error) {
      this.logger.warn(
        `Worker resume screenshot unavailable for ${worker.id}: ${errorMessage(error)}`,
      );
    }
    await this.db
      .insertInto("worker_resume_contexts")
      .values({
        id: contextId,
        worker_id: worker.id,
        archive_id: archive?.id ?? null,
        restore_mode: restoreMode,
        screenshot_path: screenshotPath,
        screenshot_sha256: screenshot?.sha256 ?? null,
        screenshot_width: screenshot?.width ?? null,
        screenshot_height: screenshot?.height ?? null,
        environment_json: JSON.stringify(environment),
        created_at: createdAt,
      })
      .execute();
    const record: WorkerResumeContextRecord = {
      id: contextId,
      workerId: worker.id,
      archiveId: archive?.id ?? null,
      restoreMode,
      screenshot,
      environment,
      createdAt,
    };
    const active = this.active.get(worker.id);
    if (!active) {
      return { record, imageBase64, injected: false };
    }
    active.restoreMode = restoreMode;
    active.restoredAt = record.createdAt;
    active.contextInjection = true;
    try {
      await this.workers.updateRuntime(
        worker.id,
        {
          status: "running",
          currentTaskId: null,
        },
        record.createdAt,
      );
      await active.connection.prompt(active.sessionId, {
        text: resumeBrief(restoreMode, environment, notice),
        ...(imageBase64 ? { images: [{ mimeType: "image/png" as const, data: imageBase64 }] } : {}),
      });
      return { record, imageBase64, injected: true };
    } catch (error) {
      this.logger.warn(`Worker resume context injection failed: ${errorMessage(error)}`);
      try {
        await active.connection.abort(active.sessionId);
      } catch {
        // The RPC may already be down; idle state still requires a fresh observation.
      }
      active.contextInjection = false;
      await this.workers.updateRuntime(worker.id, { status: "idle", currentTaskId: null });
      return { record, imageBase64, injected: false };
    }
  }

  private async buildResumeEnvironment(
    worker: WorkerRecord,
    workspacePath: string,
    archive: WorkerArchiveRecord | null,
  ): Promise<WorkerResumeEnvironment> {
    const archivedAt = archive?.createdAt ?? worker.archivedAt;
    const [vm, tasks, sharedBindings] = await Promise.all([
      this.db
        .selectFrom("vm_instances")
        .select(["name", "power_state", "guest_health"])
        .where("id", "=", worker.vmId)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom("tasks")
        .selectAll()
        .where("project_id", "=", worker.projectId)
        .where("vm_id", "=", worker.vmId)
        .orderBy("updated_at", "desc")
        .limit(10)
        .execute(),
      this.db
        .selectFrom("project_vm_bindings")
        .innerJoin("projects", "projects.id", "project_vm_bindings.project_id")
        .select([
          "projects.id as id",
          "projects.name as name",
          "projects.archived_at as archived_at",
        ])
        .where("project_vm_bindings.vm_id", "=", worker.vmId)
        .where("project_vm_bindings.project_id", "!=", worker.projectId)
        .orderBy("projects.created_at", "asc")
        .execute(),
    ]);
    const activeTaskIds = tasks
      .filter((task) =>
        ["running", "waiting_approval", "waiting_human", "blocked"].includes(task.status),
      )
      .map((task) => task.id);
    const sharedProjectIds = sharedBindings.map((project) => project.id);
    const [sharedTasks, ownActivities, sharedActivities] = await Promise.all([
      this.db
        .selectFrom("tasks")
        .select(["project_id", "status", "updated_at", "objective"])
        .where("vm_id", "=", worker.vmId)
        .where("project_id", "in", sharedProjectIds.length > 0 ? sharedProjectIds : [""])
        .where("status", "in", [
          "created",
          "waiting_resources",
          "waiting_vm",
          "queued",
          "running",
          "waiting_approval",
          "waiting_human",
          "blocked",
        ])
        .execute(),
      archivedAt
        ? this.db
            .selectFrom("project_activities")
            .select(["type", "created_at"])
            .where("project_id", "=", worker.projectId)
            .where("created_at", ">", archivedAt)
            .orderBy("created_at", "desc")
            .limit(50)
            .execute()
        : Promise.resolve([]),
      archivedAt && sharedProjectIds.length > 0
        ? this.db
            .selectFrom("project_activities")
            .select(["project_id", "type", "created_at"])
            .where("project_id", "in", sharedProjectIds)
            .where("created_at", ">", archivedAt)
            .orderBy("created_at", "desc")
            .limit(100)
            .execute()
        : Promise.resolve([]),
    ]);
    const changesSinceArchive: string[] = [];
    const restorePoint = archive?.restorePoint ?? null;
    if (restorePoint && restorePoint.vmPowerState !== vm.power_state) {
      changesSinceArchive.push(
        `VM 电源状态从 ${restorePoint.vmPowerState} 变为 ${vm.power_state}。`,
      );
    }
    const ownNewTasks = archivedAt ? tasks.filter((task) => task.created_at > archivedAt) : [];
    if (ownNewTasks.length > 0) {
      changesSinceArchive.push(
        `本项目在本 VM 上新增 ${ownNewTasks.length} 个任务：${ownNewTasks
          .slice(0, 3)
          .map((task) => `${task.objective.slice(0, 80)}（${task.status}）`)
          .join("；")}`,
      );
    }
    if (ownActivities.length > 0) {
      const counts = new Map<string, number>();
      for (const activity of ownActivities) {
        counts.set(activity.type, (counts.get(activity.type) ?? 0) + 1);
      }
      const summary = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([type, count]) => `${type}×${count}`)
        .join("、");
      changesSinceArchive.push(
        `本项目离开期间记录到最近 ${ownActivities.length} 条项目活动（${summary}）。`,
      );
    }
    for (const project of sharedBindings) {
      const projectActivities = sharedActivities.filter(
        (activity) => activity.project_id === project.id,
      );
      const projectTasks = sharedTasks.filter((task) => task.project_id === project.id);
      if (projectActivities.length === 0 && projectTasks.length === 0) continue;
      changesSinceArchive.push(
        `共享 VM 上的项目「${project.name}」离开期间记录到最近 ${projectActivities.length} 条活动和 ${projectTasks.length} 个未结束任务；其桌面输入与文件变化可能与你的记忆不同。`,
      );
    }
    if (changesSinceArchive.length === 0 && archivedAt) {
      changesSinceArchive.push("离开期间未记录到本项目或共享 VM 上其他项目的环境变化。");
    }
    return {
      vmId: worker.vmId,
      vmName: vm.name,
      powerState: vm.power_state as VmPowerState,
      guestHealth: vm.guest_health as GuestHealthState,
      workspacePath,
      activeTaskIds,
      recentTasks: tasks.map((task) => ({
        id: task.id,
        objective: task.objective.slice(0, 500),
        status: (isTaskStatus(task.status) ? task.status : "blocked") as ActiveTaskCard["status"],
        latestSummary: task.latest_summary ? task.latest_summary.slice(0, 500) : null,
        updatedAt: task.updated_at,
      })),
      archivedAt,
      archivedForMs: archivedAt
        ? Math.max(0, this.now().getTime() - new Date(archivedAt).getTime())
        : null,
      sharedVm: sharedBindings.length > 0,
      sharedProjects: sharedBindings.map((project) => ({
        id: project.id,
        name: project.name,
        archived: project.archived_at !== null,
        activeTaskCount: sharedTasks.filter((task) => task.project_id === project.id).length,
      })),
      changesSinceArchive: changesSinceArchive.map((line) => line.slice(0, 600)).slice(0, 12),
      capturedAt: nowIso(),
    };
  }

  private async buildRestorePoint(
    worker: WorkerRecord,
    workspacePath: string | null,
  ): Promise<WorkerRestorePoint | null> {
    const [vm, tasks, lastMessage] = await Promise.all([
      this.db
        .selectFrom("vm_instances")
        .select(["power_state", "guest_health"])
        .where("id", "=", worker.vmId)
        .executeTakeFirst(),
      this.db
        .selectFrom("tasks")
        .select(["id", "status"])
        .where("assigned_worker_id", "=", worker.id)
        .orderBy("updated_at", "desc")
        .limit(100)
        .execute(),
      this.db
        .selectFrom("conversation_messages")
        .select("created_at")
        .where("worker_id", "=", worker.id)
        .orderBy("created_at", "desc")
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (!vm) return null;
    const latest = tasks[0];
    return {
      vmPowerState: vm.power_state as VmPowerState,
      guestHealth: vm.guest_health as GuestHealthState,
      workspacePath: workspacePath ?? "",
      taskIds: tasks.map((task) => task.id),
      taskCount: tasks.length,
      latestTaskStatus: latest && isTaskStatus(latest.status) ? latest.status : null,
      lastMessageAt: lastMessage?.created_at ?? null,
      capturedAt: nowIso(),
    };
  }

  private async collectArtifacts(workerId: string): Promise<WorkerArchiveArtifactRef[]> {
    const rows = await this.db
      .selectFrom("task_artifacts")
      .innerJoin("tasks", "tasks.id", "task_artifacts.task_id")
      .select([
        "task_artifacts.task_id as task_id",
        "task_artifacts.name as name",
        "task_artifacts.relative_path as relative_path",
        "task_artifacts.sha256 as sha256",
        "task_artifacts.size_bytes as size_bytes",
      ])
      .where("tasks.assigned_worker_id", "=", workerId)
      .orderBy("task_artifacts.created_at", "desc")
      .limit(100)
      .execute();
    return rows.map((row) => ({
      taskId: row.task_id,
      name: row.name,
      relativePath: row.relative_path,
      sha256: row.sha256,
      sizeBytes: row.size_bytes,
    }));
  }

  private async combineArchiveSummary(
    worker: WorkerRecord,
    guestSummary: string,
    restorePoint: WorkerRestorePoint | null,
  ): Promise<string> {
    const [messages, tasks] = await Promise.all([
      this.db
        .selectFrom("conversation_messages")
        .select(["role", "content"])
        .where("worker_id", "=", worker.id)
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(12)
        .execute(),
      this.db
        .selectFrom("tasks")
        .select(["objective", "status", "latest_summary"])
        .where("assigned_worker_id", "=", worker.id)
        .orderBy("updated_at", "desc")
        .limit(5)
        .execute(),
    ]);
    const recent = messages.reverse().map((message) => {
      const role = message.role === "user" ? "User" : "Worker";
      return `${role}: ${message.content.slice(0, 300)}`;
    });
    const taskLines = tasks.map(
      (task) =>
        `- [${task.status}] ${task.objective.slice(0, 200)}${
          task.latest_summary ? ` — ${task.latest_summary.slice(0, 300)}` : ""
        }`,
    );
    const parts = [
      guestSummary.trim(),
      restorePoint
        ? `Environment: VM ${restorePoint.vmPowerState}, tasks=${restorePoint.taskCount}, workspace=${restorePoint.workspacePath || "unknown"}`
        : "",
      taskLines.length > 0 ? `Recent tasks:\n${taskLines.join("\n")}` : "",
      recent.length > 0 ? `Recent conversation:\n${recent.join("\n")}` : "",
    ].filter(Boolean);
    return parts.join("\n\n").slice(0, 4000);
  }

  private async recordInput(
    workerId: string,
    kind: "steer" | "follow_up",
    content: string,
    disposition: "queued" | "handled",
  ): Promise<void> {
    const now = nowIso();
    await this.db
      .insertInto("worker_inputs")
      .values({
        id: randomUUID(),
        worker_id: workerId,
        kind,
        content: content.slice(0, 100_000),
        status: disposition === "handled" ? "delivered" : "pending",
        created_at: now,
        delivered_at: disposition === "handled" ? now : null,
      })
      .execute();
  }

  private async markInputs(workerId: string, status: "delivered" | "cancelled"): Promise<void> {
    await this.db
      .updateTable("worker_inputs")
      .set({ status, delivered_at: status === "delivered" ? nowIso() : null })
      .where("worker_id", "=", workerId)
      .where("status", "=", "pending")
      .execute();
  }

  private async autoArchiveIdle(): Promise<void> {
    const now = this.now().getTime();
    if (now - this.lastIdleCheckAt < this.idleCheckIntervalMs) return;
    this.lastIdleCheckAt = now;
    const policy = this.lifecyclePolicyOverride ?? (await this.settings.workerLifecyclePolicy());
    if (!policy.autoArchiveEnabled) return;
    const workers = await this.workers.listForTick(500);
    for (const worker of workers) {
      if (worker.status !== "idle") continue;
      const active = this.active.get(worker.id);
      if (!active || active.taskId || active.leaseId || active.contextInjection) continue;
      const lastActive = Date.parse(worker.lastActiveAt);
      if (!Number.isFinite(lastActive) || now - lastActive < policy.idleTimeoutMs) continue;
      try {
        await this.archive(worker.id, { source: "auto", reason: "idle_timeout" });
      } catch (error) {
        this.logger.debug(`Worker ${worker.id} was not auto-archived: ${errorMessage(error)}`);
      }
    }
  }

  private view(worker: WorkerRecord): WorkerView {
    const active = this.active.get(worker.id);
    const runtime: WorkerRuntimeView = {
      connected: Boolean(active),
      protocolVersion: active ? "0.1.0" : null,
      engineVersion: worker.engineVersion || null,
      sessionVersion: worker.sessionVersion,
      lastError: worker.lastErrorMessage,
      restoreMode: active?.restoreMode ?? null,
      restoredAt: active?.restoredAt ?? null,
    };
    return { worker, runtime };
  }

  private async requireWorker(workerId: string): Promise<WorkerRecord> {
    const worker = await this.workers.getWorker(workerId);
    if (!worker) throw new PersistenceError("not_found", `Worker 不存在：${workerId}`);
    return worker;
  }

  private async requireVm(vmId: string): Promise<{
    id: string;
    powerState: string;
    storageRoot: string;
    osFamily: string;
  }> {
    const row = await this.db
      .selectFrom("vm_instances")
      .select(["id", "power_state", "storage_root", "os_family"])
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!row) throw new PersistenceError("not_found", `VM 不存在：${vmId}`);
    return {
      id: row.id,
      powerState: row.power_state,
      storageRoot: row.storage_root,
      osFamily: row.os_family,
    };
  }

  private async resolveConversation(input: WorkerCreateRequest): Promise<string> {
    if (input.conversationId) {
      const conversation = await this.db
        .selectFrom("conversations")
        .select(["id", "project_id", "kind"])
        .where("id", "=", input.conversationId)
        .executeTakeFirst();
      if (!conversation || conversation.project_id !== input.projectId) {
        throw new PersistenceError("validation_failed", "会话不属于该项目");
      }
      return conversation.id;
    }
    const existing = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("project_id", "=", input.projectId)
      .where("kind", "=", "project")
      .orderBy("last_message_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (existing) return existing.id;
    const now = nowIso();
    const id = randomUUID();
    await this.db
      .insertInto("conversations")
      .values({
        id,
        kind: "project",
        project_id: input.projectId,
        title: "项目 Worker 会话",
        created_at: now,
        last_message_at: now,
      })
      .execute();
    return id;
  }

  private brokerBaseUrl(): string {
    if (this.brokerBaseUrlOverride) return this.brokerBaseUrlOverride;
    const fromEnv = process.env.AGENT_IN_BOX_MODEL_BROKER_GUEST_URL?.trim();
    if (fromEnv) return fromEnv;
    return `http://10.0.2.2:${this.broker.port}`;
  }

  private cuaBrokerBaseUrl(): string {
    if (this.cuaBrokerBaseUrlOverride) return this.cuaBrokerBaseUrlOverride;
    return this.cuaBrokerService.guestBaseUrl();
  }

  private sessionSpec(
    worker: WorkerRecord,
    workspacePath: string,
    providerId: string,
    modelId: string,
    brokerToken: string,
    cuaToken: string,
    providerApi: "openai-completions" | "anthropic-messages" = "openai-completions",
    reasoning = false,
    systemPrompt?: string,
    mcpEnabled = false,
    inputModalities: readonly ("text" | "image")[] = ["text", "image"],
  ): WorkerSessionSpec {
    return {
      workerId: worker.id,
      projectId: worker.projectId,
      vmId: worker.vmId,
      workspacePath,
      engineType: "pi-rpc",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      systemPrompt: developmentSystemPrompt(
        systemPrompt ?? this.systemPrompt,
        worker.developmentMode === true,
      ),
      capabilities:
        worker.developmentMode === true
          ? ["computer_use", "filesystem", "shell"]
          : ["computer_use"],
      mcpEnabled,
      provider: providerId,
      model: modelId,
      modelBroker: {
        baseUrl: this.brokerBaseUrl(),
        token: brokerToken,
        provider: providerId,
        model: modelId,
        api: providerApi,
        reasoning,
        input: [...inputModalities],
      },
      computerUse: { baseUrl: this.cuaBrokerBaseUrl(), token: cuaToken },
    };
  }

  private attach(
    workerId: string,
    connection: WorkerGuestConnection,
    handle: WorkerSessionHandle,
    tokenId: string,
    cuaTokenId: string,
  ): void {
    const previous = this.active.get(workerId);
    previous?.unsubscribe();
    const active: ActiveWorker = {
      connection,
      sessionId: handle.sessionId,
      engineVersion: handle.engineVersion ?? PI_ENGINE_VERSION,
      sessionVersion: handle.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
      unsubscribe: () => undefined,
      tokenId,
      cuaTokenId,
      leaseId: null,
      taskId: null,
      executionAttempt: null,
      turnId: null,
      eventQueue: Promise.resolve(),
      textBuffer: "",
      aborting: false,
      finishing: false,
      finishingPromise: null,
      contextInjection: false,
      restoreMode: null,
      restoredAt: null,
      heartbeatFailures: 0,
      lastHeartbeatAt: Date.now(),
      lastRenewAt: Date.now(),
      lastLeaseRenewAt: Date.now(),
      completedTaskAt: null,
    };
    active.unsubscribe = connection.subscribe(handle.sessionId, (event) => {
      active.eventQueue = active.eventQueue.then(() =>
        this.handleEvent(workerId, active, event).catch((error: unknown) => {
          this.logger.error(`Worker event handling failed: ${errorMessage(error)}`);
        }),
      );
    });
    this.active.set(workerId, active);
  }

  private async handleEvent(
    workerId: string,
    expectedActive: ActiveWorker,
    event: WorkerEngineEvent,
  ): Promise<void> {
    const active = this.active.get(workerId);
    if (!active || active !== expectedActive) return;
    const turnEvent = [
      "text_delta",
      "tool_started",
      "tool_finished",
      "waiting_approval",
      "turn_finished",
    ].includes(event.type);
    if (
      turnEvent &&
      !active.contextInjection &&
      (!active.turnId ||
        !event.turn ||
        event.turn.turnId !== active.turnId ||
        event.turn.taskId !== active.taskId ||
        event.turn.executionAttempt !== active.executionAttempt)
    ) {
      return;
    }
    if (
      event.turn &&
      (event.turn.turnId !== active.turnId ||
        event.turn.taskId !== active.taskId ||
        event.turn.executionAttempt !== active.executionAttempt)
    ) {
      return;
    }
    const expectedTaskId = active.taskId;
    const expectedAttempt = active.executionAttempt;
    const expectedTurnId = active.turnId;
    // text_delta is throttled: idle archival only needs last_active_at to be
    // roughly current, while tool and turn events always refresh it.
    await this.touchWorker(workerId, event.type !== "text_delta");
    // Re-check ownership after the await: the session may have been reused for
    // a retry, and an event from the old turn must not tear down the new one.
    if (this.active.get(workerId) !== active) return;
    if (
      active.taskId !== expectedTaskId ||
      active.executionAttempt !== expectedAttempt ||
      active.turnId !== expectedTurnId
    ) {
      return;
    }
    active.lastHeartbeatAt = Date.now();
    switch (event.type) {
      case "text_delta":
        active.textBuffer = `${active.textBuffer}${event.delta}`.slice(-100_000);
        return;
      case "tool_started":
        if (active.taskId) {
          await this.tasks.recordWorkerEvent(active.taskId, "worker.tool_started", {
            toolName: event.toolName,
          });
        }
        return;
      case "tool_finished":
        if (active.taskId) {
          await this.tasks.recordWorkerEvent(active.taskId, "worker.tool_finished", {
            toolName: event.toolName,
            isError: event.isError,
          });
        }
        return;
      case "waiting_approval":
        if (active.taskId) {
          await this.tasks.recordWorkerEvent(active.taskId, "worker.waiting_approval", {
            reason: event.reason,
          });
        }
        return;
      case "turn_finished":
        // An explicit abort owns the resulting state; the engine's cancelled
        // turn event must not race it.
        if (active.aborting) return;
        await this.finishTurn(workerId, active);
        return;
      case "session_failed":
        await this.failWorker(workerId, active, "worker_rpc_failed", event.message);
        return;
      case "session_ended":
        await this.finishTurn(
          workerId,
          active,
          event.reason === "failed" ? "worker_rpc_exited" : undefined,
        );
        return;
      default:
        return;
    }
  }

  private async bestEffort(label: string, operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      this.logger.warn(`${label} failed: ${errorMessage(error)}`);
    }
  }

  private async finishTurn(
    workerId: string,
    active: ActiveWorker,
    interruptedCode?: string,
  ): Promise<void> {
    // Snapshot the owning generation synchronously. Everything below works
    // from this snapshot, never from mutable `active` fields that a later
    // claim could have replaced.
    const taskId = active.taskId;
    const executionAttempt = active.executionAttempt;
    const leaseId = active.leaseId;
    const tokenId = active.tokenId;
    const cuaTokenId = active.cuaTokenId;
    const summary = active.textBuffer.trim().slice(0, 4000);
    if (active.finishing) return active.finishingPromise ?? Promise.resolve();
    active.finishing = true;
    active.textBuffer = "";
    active.contextInjection = false;
    active.leaseId = null;
    active.taskId = null;
    active.executionAttempt = null;
    active.turnId = null;
    active.completedTaskAt = null;
    active.finishingPromise = (async () => {
      try {
        await this.finishTurnCleanup(
          workerId,
          { taskId, executionAttempt, leaseId, tokenId, cuaTokenId, summary },
          interruptedCode,
        );
      } finally {
        active.finishing = false;
        active.finishingPromise = null;
      }
    })();
    return active.finishingPromise;
  }

  private async finishTurnCleanup(
    workerId: string,
    snapshot: {
      taskId: string | null;
      executionAttempt: number | null;
      leaseId: string | null;
      tokenId: string;
      cuaTokenId: string;
      summary: string;
    },
    interruptedCode?: string,
  ): Promise<void> {
    const { taskId, executionAttempt, summary } = snapshot;
    const worker = await this.workers.getWorker(workerId);
    if (!worker) return;
    if (summary) {
      await this.bestEffort("append turn summary", () =>
        this.appendMessage(worker, taskId, "assistant", "event", summary),
      );
    }
    if (snapshot.leaseId) {
      const leaseId = snapshot.leaseId;
      await this.bestEffort("release execution lease", () =>
        this.leases.release(worker.vmId, leaseId),
      );
    }
    if (snapshot.tokenId) {
      await this.bestEffort("unbind model token", () =>
        taskId && executionAttempt !== null
          ? this.tokens.clearTask(snapshot.tokenId, taskId, executionAttempt)
          : Promise.resolve(),
      );
    }
    if (snapshot.cuaTokenId) {
      await this.bestEffort("unbind cua token", () =>
        taskId && executionAttempt !== null
          ? this.cuaTokens.clearTask(snapshot.cuaTokenId, taskId, executionAttempt)
          : Promise.resolve(),
      );
    }
    await this.bestEffort("mark inputs delivered", () => this.markInputs(workerId, "delivered"));
    await this.bestEffort("update worker runtime", async () => {
      if (taskId !== null && executionAttempt !== null) {
        const cleared = await this.workers.finishTurnIfCurrent(workerId, taskId, executionAttempt);
        if (!cleared) {
          this.logger.warn(`Worker ${workerId} 已由新任务代际接管，跳过旧回合的 idle 写入`);
        }
        return;
      }
      await this.workers.updateRuntime(workerId, {
        status: "idle",
        currentTaskId: null,
        currentExecutionAttempt: null,
        lastHeartbeatAt: nowIso(),
      });
    });
    if (taskId) {
      const task = await this.tasks.get(taskId).catch(() => null);
      if (task?.status === "completed") {
        await this.bestEffort("finish cua execution", () =>
          this.cua.finishExecution(taskId, "completed", executionAttempt ?? undefined),
        );
        return;
      }
      if (task && (task.status === "running" || task.status === "waiting_approval")) {
        await this.bestEffort("record turn finished", () =>
          this.tasks.recordWorkerEvent(taskId, "worker.turn_finished", {
            summary: summary || null,
          }),
        );
        await this.bestEffort("block unverified task", () =>
          this.tasks.block(
            taskId,
            interruptedCode ?? "awaiting_verification",
            interruptedCode
              ? "Worker 回合异常结束，需要重新观察 VM 后再重试"
              : "Worker 回合结束但没有通过独立完成校验，任务保持 Blocked",
            summary || undefined,
            executionAttempt === null ? undefined : { workerId, executionAttempt },
          ),
        );
        await this.bestEffort("finish cua execution", () =>
          this.cua.finishExecution(
            taskId,
            interruptedCode ? "failed" : "blocked",
            executionAttempt ?? undefined,
          ),
        );
      }
    }
  }

  private async abortTurn(
    worker: WorkerRecord,
    active: ActiveWorker,
    code: string,
    message: string,
    alreadyTerminal: boolean,
  ): Promise<void> {
    const taskId = active.taskId;
    const executionAttempt = active.executionAttempt;
    const turn = currentTurn(active);
    active.aborting = true;
    active.contextInjection = false;
    await this.bestEffort("mark inputs cancelled", () => this.markInputs(worker.id, "cancelled"));
    let abortError: unknown = null;
    try {
      await active.connection.abort(active.sessionId, turn ?? undefined);
    } catch (error) {
      abortError = error;
      this.logger.warn(`Worker abort RPC failed: ${errorMessage(error)}`);
    }
    if (active.textBuffer.trim()) {
      const partial = active.textBuffer.trim().slice(0, 4000);
      await this.bestEffort("append aborted turn", () =>
        this.appendMessage(worker, taskId, "assistant", "event", partial),
      );
    }
    if (taskId && executionAttempt !== null) {
      await this.bestEffort("finish aborted execution", async () => {
        const task = await this.tasks.get(taskId);
        if (
          !alreadyTerminal &&
          task &&
          (task.status === "running" || task.status === "waiting_approval")
        ) {
          await this.tasks.recordWorkerEvent(taskId, "worker.aborted", { code, message });
        }
      });
    }
    if (abortError) {
      // The engine did not confirm that the old turn stopped. Reusing this Pi
      // session could interleave two turns, so fail the Worker and rebuild it.
      await this.failWorker(worker.id, active, code, message, "block");
      return;
    }
    // The turn is confirmed stopped: release the lease/tokens and return the
    // Worker to the idle pool. finishTurn blocks an unfinished task, which is
    // exactly the conservative outcome for a user-initiated abort.
    active.textBuffer = "";
    await this.finishTurn(worker.id, active, code);
    active.aborting = false;
  }

  private async failWorker(
    workerId: string,
    active: ActiveWorker,
    code: string,
    message: string,
    taskOutcome: "fail" | "block" = "fail",
  ): Promise<void> {
    const worker = await this.workers.getWorker(workerId);
    if (!worker) return;
    const taskId = active.taskId;
    const executionAttempt = active.executionAttempt;
    active.unsubscribe();
    if (this.active.get(workerId) === active) this.active.delete(workerId);
    await this.bestEffort("close failed Worker session", () =>
      active.connection.close(active.sessionId),
    );
    await this.markInputs(workerId, "cancelled");
    if (active.leaseId) await this.leases.release(worker.vmId, active.leaseId);
    if (active.tokenId) await this.tokens.revoke(active.tokenId, code);
    await this.cuaTokens.revoke(active.cuaTokenId, code);
    active.leaseId = null;
    active.taskId = null;
    active.executionAttempt = null;
    active.turnId = null;
    active.aborting = false;
    if (taskId) {
      const task = await this.tasks.get(taskId);
      if (task && (task.status === "running" || task.status === "waiting_approval")) {
        await this.tasks.recordWorkerEvent(taskId, "worker.failed", { code, message });
        if (taskOutcome === "block") {
          await this.tasks.block(taskId, code, message, message, {
            workerId,
            executionAttempt: executionAttempt ?? task.attemptCount,
          });
          await this.cua.finishExecution(taskId, "blocked", executionAttempt ?? undefined);
        } else {
          await this.tasks.fail(taskId, code, message, {
            workerId,
            executionAttempt: executionAttempt ?? task.attemptCount,
          });
          await this.cua.finishExecution(taskId, "failed", executionAttempt ?? undefined);
        }
      } else if (task) {
        const outcome =
          task.status === "completed"
            ? "completed"
            : task.status === "cancelled"
              ? "cancelled"
              : task.status === "waiting_human"
                ? "waiting_human"
                : task.status === "blocked"
                  ? "blocked"
                  : "failed";
        await this.cua.finishExecution(taskId, outcome, executionAttempt ?? undefined);
      }
    }
    await this.workers.updateRuntime(workerId, {
      status: "failed",
      currentTaskId: null,
      currentExecutionAttempt: null,
      lastErrorCode: code,
      lastErrorMessage: message.slice(0, 2000),
      lastHeartbeatAt: null,
      brokerTokenId: null,
    });
  }

  private async reconcileRestart(): Promise<void> {
    const stale = await this.db
      .selectFrom("workers")
      .selectAll()
      .where("status", "in", ["starting", "running", "idle", "archiving", "restoring"])
      .execute();
    for (const row of stale) {
      await this.workers.updateRuntime(row.id, {
        status: "failed",
        currentTaskId: null,
        lastHeartbeatAt: null,
        brokerTokenId: null,
        lastErrorCode: "control_plane_restarted",
        lastErrorMessage: "控制平面重启；Guest Pi 进程状态未知，绑定已保留，可显式恢复会话",
      });
      await this.cuaTokens.revokeWorker(row.id, "control_plane_restarted");
      await this.markInputs(row.id, "cancelled");
      const taskId = row.current_task_id;
      if (taskId) {
        const task = await this.tasks.get(taskId);
        if (task && (task.status === "running" || task.status === "waiting_approval")) {
          await this.tasks.recordWorkerEvent(taskId, "worker.runtime_restarted", {
            workerId: row.id,
          });
          await this.tasks.fail(
            taskId,
            "worker_runtime_restarted",
            "控制平面重启导致 Worker 回合中断；不会假定旧桌面动作成功，请重试",
          );
        }
        const lease = await this.leaseRepository.getByVm(row.vm_id);
        if (lease && lease.taskId === taskId) await this.leases.release(row.vm_id, lease.id);
        await this.cua.finishExecution(taskId, "failed");
      }
    }

    // A crash can happen after claimNext marked the task running but before
    // current_task_id was persisted (or after finishTurn cleared it before the
    // block/failure write). Reconcile every running task, not only rows reached
    // through a stale Worker's current_task_id, or the VM queue stays blocked
    // by an orphan forever.
    const orphaned = await this.db
      .selectFrom("tasks")
      .select(["id", "vm_id"])
      .where("status", "in", ["running", "waiting_approval"])
      .execute();
    for (const task of orphaned) {
      await this.tasks.recordWorkerEvent(task.id, "worker.runtime_restarted", {
        taskId: task.id,
      });
      await this.tasks.fail(
        task.id,
        "worker_runtime_restarted",
        "控制平面重启导致任务回合中断；不会假定旧桌面动作成功，请重试",
      );
      const lease = await this.leaseRepository.getByVm(task.vm_id);
      if (lease && lease.taskId === task.id) {
        await this.leases.release(task.vm_id, lease.id);
      }
      await this.cua.finishExecution(task.id, "failed");
    }
  }

  private scheduleTick(): void {
    if (this.stopped) return;
    setTimeout(() => void this.tick(), 0).unref();
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const workers = await this.workers.listForTick(500);
      const vmIds = [...new Set(workers.map((worker) => worker.vmId))];
      const vmRows = vmIds.length
        ? await this.db
            .selectFrom("vm_instances")
            .select(["id", "power_state"])
            .where("id", "in", vmIds)
            .execute()
        : [];
      const vmPowerById = new Map(vmRows.map((vm) => [vm.id, vm.power_state]));
      // Bounded concurrency instead of a serial loop: one Guest RPC that blocks
      // for 15s no longer delays token/lease renewal for every other Worker.
      // per-worker calls stay serialized through busyWorkers.
      await forEachWithConcurrency(workers, WORKER_TICK_CONCURRENCY, async (worker) => {
        const active = this.active.get(worker.id);
        if (!active) return;
        try {
          await this.withWorkerGuard(worker.id, () =>
            this.reconcileActive(worker, active, vmPowerById),
          );
        } catch (error) {
          this.logger.warn(`Worker ${worker.id} reconcile failed: ${errorMessage(error)}`);
        }
      });
      const isClaimCandidate = (worker: WorkerRecord): boolean => {
        const active = this.active.get(worker.id);
        return Boolean(
          worker.status === "idle" &&
          active &&
          !active.taskId &&
          !active.turnId &&
          !active.contextInjection,
        );
      };
      const claimCandidates = workers.filter(isClaimCandidate);
      const queuedVmIds = await this.queuedVmIds(claimCandidates.map((worker) => worker.vmId));
      await forEachWithConcurrency(claimCandidates, WORKER_TICK_CONCURRENCY, async (worker) => {
        if (!isClaimCandidate(worker)) return;
        try {
          await this.withWorkerGuard(worker.id, () =>
            this.claimAndRun(worker, vmPowerById, queuedVmIds),
          );
        } catch (error) {
          this.logger.warn(`Worker ${worker.id} claim failed: ${errorMessage(error)}`);
        }
      });
      await this.autoArchiveIdle();
    } catch (error) {
      this.logger.error(`Worker tick failed: ${errorMessage(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Runs an operation only when nothing else is touching the same Worker row. */
  private async withWorkerGuard(workerId: string, operation: () => Promise<void>): Promise<void> {
    if (this.busyWorkers.has(workerId)) return;
    this.busyWorkers.add(workerId);
    try {
      await operation();
    } finally {
      this.busyWorkers.delete(workerId);
    }
  }

  /** Claims at most one task for one Worker; used by prompt() instead of a tick. */
  private async claimWorkerOnce(workerId: string): Promise<void> {
    if (this.stopped) return;
    const worker = await this.workers.getWorker(workerId);
    if (!worker || worker.status !== "idle") return;
    const active = this.active.get(workerId);
    if (!active || active.taskId || active.turnId || active.contextInjection) return;
    try {
      await this.withWorkerGuard(workerId, () => this.claimAndRun(worker));
    } catch (error) {
      this.logger.warn(`Worker ${workerId} claim failed: ${errorMessage(error)}`);
    }
  }

  private async touchWorker(workerId: string, force = false): Promise<void> {
    const now = this.now().getTime();
    const last = this.lastTouchAt.get(workerId) ?? 0;
    if (!force && now - last < TOUCH_INTERVAL_MS) return;
    this.lastTouchAt.set(workerId, now);
    await this.workers.touch(workerId, new Date(now).toISOString());
  }

  private async reconcileActive(
    worker: WorkerRecord,
    active: ActiveWorker,
    vmPowerById?: ReadonlyMap<string, string>,
  ): Promise<void> {
    const now = Date.now();
    if (active.taskId) {
      const task = await this.tasks.get(active.taskId);
      if (task && ["running", "waiting_approval"].includes(task.status)) {
        const expired = await this.cua.expireIfNeeded(task.id);
        if (expired) {
          await this.abortTurn(
            worker,
            active,
            "cua_execution_timeout",
            "任务超过最大执行时间，Worker 已停止工具执行",
            true,
          );
          return;
        }
        active.completedTaskAt = null;
      } else if (task?.status === "completed") {
        // The completion verifier already closed the task. Let Pi settle
        // normally; only force it down if the turn hangs after completion.
        active.completedTaskAt ??= now;
        if (now - active.completedTaskAt > 60_000) {
          await this.abortTurn(
            worker,
            active,
            "task_completed",
            "任务已完成，Worker 回合结束",
            true,
          );
          return;
        }
      } else if (task?.status === "waiting_human") {
        // The verification request already persisted the task state. Stop the
        // Worker turn and release its lease so a human can take over the VM.
        await this.abortTurn(
          worker,
          active,
          "waiting_human",
          "任务等待人工处理，Worker 已停止桌面操作",
          true,
        );
        return;
      } else {
        const reason =
          task?.status === "cancelled"
            ? "任务已取消，Worker 已停止工具执行"
            : "任务已离开运行状态，Worker 已停止";
        await this.abortTurn(worker, active, "task_cancelled", reason, true);
        return;
      }
    }
    const vmPowerState = vmPowerById
      ? vmPowerById.get(worker.vmId)
      : (
          await this.db
            .selectFrom("vm_instances")
            .select("power_state")
            .where("id", "=", worker.vmId)
            .executeTakeFirst()
        )?.power_state;
    if (vmPowerState !== "running") {
      await this.failWorker(
        worker.id,
        active,
        "worker_vm_stopped",
        "目标 VM 已停止；任务已 Blocked，启动 VM 后可重新排队并重新观察",
        "block",
      );
      return;
    }
    // Token and Execution Lease renewal must not be gated by the RPC heartbeat.
    // Tool events also refresh lastHeartbeatAt, so a busy Worker can stream
    // events continuously while the 30s lease would otherwise expire and every
    // vm_* call would fail with lease_conflict.
    if (!active.aborting && now - active.lastRenewAt >= 30_000) {
      try {
        await Promise.all([
          this.tokens.renew(active.tokenId),
          this.cuaTokens.renew(active.cuaTokenId),
        ]);
        active.lastRenewAt = now;
      } catch (error) {
        this.logger.warn(`Worker ${worker.id} broker token renewal failed: ${errorMessage(error)}`);
      }
    }
    if (active.leaseId && now - active.lastLeaseRenewAt >= 10_000) {
      try {
        await this.leases.renew(active.leaseId, 30_000);
        active.lastLeaseRenewAt = now;
      } catch (error) {
        this.logger.warn(
          `Worker ${worker.id} execution lease renewal failed: ${errorMessage(error)}`,
        );
      }
    }
    if (now - active.lastHeartbeatAt >= this.heartbeatIntervalMs) {
      try {
        await active.connection.session(active.sessionId);
        active.heartbeatFailures = 0;
        active.lastHeartbeatAt = now;
        await this.workers.updateHeartbeat(worker.id, nowIso());
      } catch (error) {
        active.heartbeatFailures += 1;
        if (active.heartbeatFailures >= this.heartbeatFailureThreshold) {
          await this.failWorker(worker.id, active, "worker_rpc_disconnected", errorMessage(error));
        }
      }
    }
  }

  private async claimAndRun(
    worker: WorkerRecord,
    vmPowerById?: ReadonlyMap<string, string>,
    queuedVmIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (worker.status !== "idle") return;
    const vmPowerState = vmPowerById
      ? vmPowerById.get(worker.vmId)
      : (
          await this.db
            .selectFrom("vm_instances")
            .select("power_state")
            .where("id", "=", worker.vmId)
            .executeTakeFirst()
        )?.power_state;
    if (vmPowerState !== "running") return;
    // Read-only queue gate: an idle Worker on an empty queue used to rewrite its
    // own row (running → idle) every 750ms tick. A batch snapshot is only an
    // advisory gate; claimNext still performs the authoritative transaction.
    const hasQueuedTask = queuedVmIds
      ? queuedVmIds.has(worker.vmId)
      : await this.hasQueuedTask(worker.vmId);
    if (!hasQueuedTask) return;
    // Claim the Worker row before claiming a task. Archive transitions from
    // idle to archiving with the same precondition, so exactly one wins.
    if (!(await this.workers.claimIdle(worker.id))) return;
    let claimed: TaskRecord | null;
    try {
      claimed = await this.tasks.claimNext(worker.vmId, worker.id);
    } catch (error) {
      await this.workers.releaseClaim(worker.id);
      throw error;
    }
    if (!claimed) {
      await this.workers.releaseClaim(worker.id);
      return;
    }
    const active = this.active.get(worker.id);
    if (!active) {
      await this.tasks.fail(claimed.id, "worker_not_connected", "任务认领后 Worker 会话不存在");
      await this.workers.releaseClaim(worker.id);
      return;
    }
    if (active.finishing) {
      // A previous turn is still tearing down; starting a new prompt now would
      // interleave two turns on the same session.
      await this.tasks.fail(
        claimed.id,
        "worker_finishing",
        "Worker 正在结束上一回合，任务未启动；请重试",
      );
      await this.workers.releaseClaim(worker.id);
      return;
    }
    try {
      const lease = await this.leases.acquire({
        vmId: worker.vmId,
        owner: "worker",
        taskId: claimed.id,
      });
      if (active.finishing) {
        await this.leases.release(worker.vmId, lease.id).catch(() => undefined);
        await this.tasks.fail(
          claimed.id,
          "worker_finishing",
          "Worker 正在结束上一回合，任务未启动；请重试",
        );
        await this.workers.releaseClaim(worker.id);
        return;
      }
      const executionAttempt = claimed.attemptCount;
      const turnId = randomUUID();
      active.leaseId = lease.id;
      active.taskId = claimed.id;
      active.executionAttempt = executionAttempt;
      active.turnId = turnId;
      active.aborting = false;
      active.textBuffer = "";
      active.completedTaskAt = null;
      active.lastLeaseRenewAt = Date.now();
      await Promise.all([
        this.tokens.bindTask(active.tokenId, claimed.id, executionAttempt),
        this.cuaTokens.bindTask(active.cuaTokenId, claimed.id, executionAttempt),
      ]);
      await this.cua.startExecution({
        taskId: claimed.id,
        workerId: worker.id,
        vmId: worker.vmId,
        executionAttempt,
      });
      await this.workers.updateRuntime(worker.id, {
        status: "running",
        currentTaskId: claimed.id,
        currentExecutionAttempt: executionAttempt,
        lastHeartbeatAt: nowIso(),
      });
      await this.ensureUserMessage(worker, claimed.id);
      await this.tasks.recordWorkerEvent(claimed.id, "worker.turn_started", {
        workerId: worker.id,
        turnId,
        executionAttempt,
      });
      await active.connection.prompt(active.sessionId, {
        text: await this.claimPrompt(claimed),
        turn: { turnId, taskId: claimed.id, executionAttempt },
      });
    } catch (error) {
      if (error instanceof PersistenceError && error.code === "lease_conflict") {
        if (active.leaseId) await this.leases.release(worker.vmId, active.leaseId);
        active.leaseId = null;
        active.taskId = null;
        active.executionAttempt = null;
        active.turnId = null;
        await this.tasks.releaseClaim(claimed.id, worker.id);
        await this.workers.releaseClaim(worker.id);
        return;
      }
      // Prompt acceptance is unknown after a transport failure. Never reuse the
      // Pi session or unbind whatever task a newer turn may have installed.
      await this.failWorker(worker.id, active, "worker_prompt_failed", errorMessage(error));
    }
  }

  private async hasQueuedTask(vmId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("tasks")
      .select("id")
      .where("vm_id", "=", vmId)
      .where("status", "=", "queued")
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  private async queuedVmIds(vmIds: readonly string[]): Promise<ReadonlySet<string>> {
    const uniqueVmIds = [...new Set(vmIds)];
    if (uniqueVmIds.length === 0) return new Set<string>();
    const rows = await this.db
      .selectFrom("tasks")
      .select("vm_id")
      .where("vm_id", "in", uniqueVmIds)
      .where("status", "=", "queued")
      .groupBy("vm_id")
      .execute();
    return new Set(rows.map((row) => row.vm_id));
  }

  /**
   * A task resumed after human verification starts a fresh Worker turn. Tell
   * the model to observe again instead of replaying pre-verification actions.
   */
  private async claimPrompt(task: TaskRecord): Promise<string> {
    const resolved = await this.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", task.id)
      .where("type", "=", "task.human_verification_resolved")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!resolved) return task.objective;
    return [
      "[Host] 人工已完成此前的扫码/验证码处理，任务已恢复。",
      "请先调用 vm_screenshot 重新观察当前 VM 屏幕，确认人工处理后的状态，再继续原任务。",
      "不要重放人工处理前的桌面动作。",
      "",
      task.objective,
    ].join("\n");
  }

  private async ensureUserMessage(worker: WorkerRecord, taskId: string): Promise<void> {
    const existing = await this.db
      .selectFrom("conversation_messages")
      .select("id")
      .where("task_id", "=", taskId)
      .where("role", "=", "user")
      .executeTakeFirst();
    if (existing) return;
    const task = await this.tasks.get(taskId);
    if (!task) return;
    // Deterministic key: a retry of this backfill cannot insert a second copy.
    await this.appendMessage(worker, taskId, "user", "prompt", task.objective, `prompt:${taskId}`);
  }

  private async appendMessage(
    worker: WorkerRecord,
    taskId: string | null,
    role: "user" | "assistant",
    mode: ConversationMessageRecord["mode"],
    content: string,
    idempotencyKey: string = randomUUID(),
  ): Promise<void> {
    const now = nowIso();
    const input: AppendConversationMessageInput = {
      conversationId: worker.conversationId,
      taskId,
      role,
      kind: mode,
      content,
      idempotencyKey,
      workerId: worker.id,
    };
    // appendConversationMessage dedupes on idempotencyKey, so a retried steer or
    // follow-up cannot insert the same user message twice.
    const inserted = this.conversations
      ? (await this.conversations.appendConversationMessage(input)).inserted
      : await this.insertConversationMessage(input, now);
    if (!inserted) return;
    await this.outbox.append("worker.message", { workerId: worker.id, taskId, role }, now);
  }

  /** Fallback for tests that construct the runtime without repositories. */
  private async insertConversationMessage(
    input: AppendConversationMessageInput,
    now: string,
  ): Promise<boolean> {
    const idempotencyKey =
      typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
        ? input.idempotencyKey.trim()
        : null;
    if (idempotencyKey) {
      const existing = await this.db
        .selectFrom("conversation_messages")
        .select("id")
        .where("idempotency_key", "=", idempotencyKey)
        .executeTakeFirst();
      if (existing) return false;
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("conversation_messages")
        .values({
          id: randomUUID(),
          conversation_id: input.conversationId,
          worker_id: input.workerId ?? "local",
          task_id: input.taskId,
          role: input.role,
          mode: input.kind,
          content: input.content.slice(0, 100_000),
          created_at: now,
          idempotency_key: idempotencyKey,
        })
        .execute();
      await trx
        .updateTable("conversations")
        .set({ last_message_at: now })
        .where("id", "=", input.conversationId)
        .execute();
    });
    return true;
  }
}

async function forEachWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const lanes = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await run(items[current]!);
    }
  });
  await Promise.all(lanes);
}

function normalizeResumeMode(value: unknown): WorkerResumeMode {
  if (value === undefined || value === null) return "auto";
  if (value === "auto" || value === "native" || value === "summary") return value;
  throw new PersistenceError("validation_failed", "恢复模式必须是 auto、native 或 summary");
}

function summarySystemPrompt(base: string, summary: string): string {
  return [
    base,
    "",
    "## Archived Worker session summary",
    summary.slice(0, 4000),
    "",
    "This is a semantic restore into a new Agent Session, not a lossless native resume.",
    "The VM environment may have changed since the archive. Do not assume old screenshots or UI state.",
    "Call vm_screenshot before performing any desktop action.",
  ].join("\n");
}

function resumeBrief(
  restoreMode: WorkerRestoreMode,
  environment: WorkerResumeEnvironment,
  notice: string | null,
): string {
  const tasks = environment.recentTasks
    .map((task) => `- [${task.status}] ${task.objective}`)
    .join("\n");
  return [
    `[Agent-in-Box resume context: ${restoreMode}]`,
    notice ?? "",
    `VM: ${environment.vmName} (${environment.vmId}) power=${environment.powerState} health=${environment.guestHealth}`,
    `Workspace: ${environment.workspacePath}`,
    environment.archivedForMs !== null
      ? `Archived for ${Math.round(environment.archivedForMs / 60000)} minutes.`
      : "",
    `Active tasks: ${environment.activeTaskIds.length > 0 ? environment.activeTaskIds.join(", ") : "none"}`,
    tasks ? `Recent tasks:\n${tasks}` : "",
    environment.sharedVm
      ? `Shared VM projects: ${environment.sharedProjects
          .map((project) => `${project.name} (${project.activeTaskCount} active tasks)`)
          .join(", ")}. Other projects may have changed the shared desktop and system state.`
      : "",
    environment.changesSinceArchive.length > 0
      ? `Changes since archive:\n${environment.changesSinceArchive
          .map((change) => `- ${change}`)
          .join("\n")}`
      : "",
    "The attached image is the host's latest observation; it may already be stale.",
    "Do not start or continue any desktop work yet. Call vm_screenshot before any future input,",
    "then reply with one short paragraph acknowledging the restored context.",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 6000);
}

function validatePromptText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 100_000) {
    throw new PersistenceError("validation_failed", "Worker 消息必须为 1～100000 个字符");
  }
  return text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
