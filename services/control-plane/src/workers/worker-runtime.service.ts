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
import type {
  ConversationMessageRecord,
  WorkerArchiveSource,
  WorkerCreateRequest,
  WorkerModelSwitchRequest,
  WorkerPromptRequest,
  WorkerResumeRequest,
  WorkerResumeResult,
  WorkerSteerResult,
  WorkerView,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { DatabaseService } from "../persistence/database.service";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { ModelBrokerService } from "../models/model-broker.service";
import { ModelProviderService } from "../models/model-provider.service";
import { ModelTokenService } from "../models/model-token.service";
import { MODEL_CREDENTIAL_PROVIDER } from "../models/tokens";
import type { ModelCredentialProvider } from "../models/credential-provider";
import { CuaBrokerService } from "../computer-use/cua-broker.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { CuaTokenService } from "../computer-use/cua-token.service";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { TaskFileService } from "../tasks/task-file.service";
import { SettingsService } from "../settings/settings.service";
import { SupervisorClient } from "../vms/supervisor.client";
import { GuestService } from "../vms/guest.service";
import { PluginService } from "../plugins/plugin.service";
import { PluginDevelopmentService } from "../plugins/plugin-development.service";
import { PeriodicTask } from "../runtime/periodic-task";
import { WorkerRegistryService } from "./worker-registry.service";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { AgentProfileService } from "../agents/agent-profile.service";
import { DecisionRequestService } from "../governance/decision-request.service";
import { HandoffService } from "../governance/handoff.service";
import { RouterEventService } from "../governance/router-event.service";
import { DEFAULT_SYSTEM_PROMPT } from "./worker-runtime.policy";
import { archiveWorker, switchWorkerModel } from "./worker-runtime/archive";
import {
  reconcileRestart,
  scheduleTick,
  tick as runTick,
  tickOfflineOutbox,
} from "./worker-runtime/claim";
import { createWorker } from "./worker-runtime/create";
import { createConnectionFactory } from "./worker-runtime/connection";
import { abortTurn } from "./worker-runtime/lifecycle";
import { runMemoryPressureMaintenance } from "./worker-runtime/memory-pressure";
import { followUpWorker, listMessages, promptWorker, steerWorker } from "./worker-runtime/messages";
import { resumeWorker } from "./worker-runtime/resume";
import {
  ensureWorkerTimer,
  requireWorker,
  touchWorker as touchWorkerState,
  view,
} from "./worker-runtime/shared";
import {
  OFFLINE_COMPLETION_VERIFIER,
  WORKER_RUNTIME_OPTIONS,
  type ActiveWorker,
  type OfflineCompletionVerifier,
  type WorkerExecutionExpectation,
  type WorkerGuestConnection,
  type WorkerGuestTarget,
  type WorkerRuntimeContext,
  type WorkerRuntimeOptions,
} from "./worker-runtime/types";

export { WORKER_RUNTIME_OPTIONS };
export type {
  WorkerExecutionExpectation,
  WorkerGuestConnection,
  WorkerGuestTarget,
  WorkerRuntimeOptions,
};

@Injectable()
export class WorkerRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerRuntimeService.name);
  private readonly active = new Map<string, ActiveWorker>();
  /** Last last_active_at write per Worker, so text deltas stop writing every event. */
  private readonly lastTouchAt = new Map<string, number>();
  /** Workers with a reconcile/claim in flight; one Worker never runs both. */
  private readonly busyWorkers = new Set<string>();
  private readonly ctx: WorkerRuntimeContext;
  private readonly tickTask: PeriodicTask;
  /** Durable Outbox watcher for offline disconnects/reconnects. */
  private readonly offlineTask: PeriodicTask;
  private ticking = false;
  private stopped = false;
  private lastIdleCheckAt = 0;

  constructor(
    @Inject(KYSELY) db: Kysely<DatabaseSchema>,
    workers: WorkerRepository,
    outbox: OutboxRepository,
    tasks: TaskService,
    leases: LeaseService,
    leaseRepository: LeaseRepository,
    supervisor: SupervisorClient,
    providers: ModelProviderService,
    tokens: ModelTokenService,
    broker: ModelBrokerService,
    cuaTokens: CuaTokenService,
    cua: CuaExecutionService,
    cuaBrokerService: CuaBrokerService,
    archives: WorkerArchiveRepository,
    registry: WorkerRegistryService,
    guest: GuestService,
    database: DatabaseService,
    settings: SettingsService,
    @Optional() @Inject(WORKER_RUNTIME_OPTIONS) options: WorkerRuntimeOptions = {},
    @Optional() plugins?: PluginService,
    @Optional() development?: PluginDevelopmentService,
    // Appended last so existing positional construction in tests keeps working.
    @Optional()
    @Inject(ConversationRepository)
    conversations?: ConversationRepository,
    @Optional() taskFiles?: TaskFileService,
    @Optional() sshTargets?: SshTargetRuntimeService,
    @Optional() profiles?: AgentProfileService,
    @Optional()
    @Inject(MODEL_CREDENTIAL_PROVIDER)
    credentials?: ModelCredentialProvider,
    @Optional()
    @Inject(DecisionRequestService)
    decisionRequests?: DecisionRequestService,
    @Optional()
    @Inject(HandoffService)
    handoffs?: HandoffService,
    @Optional()
    @Inject(RouterEventService)
    routerEvents?: RouterEventService,
    @Optional()
    @Inject(OFFLINE_COMPLETION_VERIFIER)
    offlineVerifier?: OfflineCompletionVerifier,
  ) {
    const tickIntervalMs = Math.max(250, options.tickIntervalMs ?? 750);
    const heartbeatIntervalMs = Math.max(1000, options.heartbeatIntervalMs ?? 10_000);
    const heartbeatFailureThreshold = Math.max(1, options.heartbeatFailureThreshold ?? 3);
    const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const now = options.now ?? (() => new Date());
    const idleCheckIntervalMs = Math.max(1000, options.idleCheckIntervalMs ?? 10_000);
    const resumeContextRoot =
      options.resumeContextRoot ?? path.join(database.layout.archives, "resume-contexts");
    const offlineTickIntervalMs = Math.max(1, options.offlineTickIntervalMs ?? 2_000);
    const decisionPauseTimeoutMs = Math.max(1, options.decisionPauseTimeoutMs ?? 30 * 60_000);
    const state = {
      active: this.active,
      lastTouchAt: this.lastTouchAt,
      busyWorkers: this.busyWorkers,
      ticking: this.ticking,
      stopped: this.stopped,
      lastIdleCheckAt: this.lastIdleCheckAt,
      offlineOutboxCursor: 0,
      offlineStartupBoundaryId: 0,
      offlineOutboxBackfillDone: false,
      lastOfflineSweepAt: 0,
      offlinePending: new Map(),
      decisionDeliveryInFlight: new Set<string>(),
      decisionDeliveredKeys: new Set<string>(),
    };
    this.tickTask = new PeriodicTask({
      name: "workers.reconcile",
      intervalMs: tickIntervalMs,
      logger: this.logger,
      task: () => this.tick(),
    });
    this.offlineTask = new PeriodicTask({
      name: "workers.offline",
      intervalMs: offlineTickIntervalMs,
      runImmediately: true,
      logger: this.logger,
      task: () => tickOfflineOutbox(this.ctx),
    });
    Object.defineProperties(state, {
      ticking: {
        get: () => this.ticking,
        set: (value: boolean) => {
          this.ticking = value;
        },
      },
      stopped: {
        get: () => this.stopped,
        set: (value: boolean) => {
          this.stopped = value;
        },
      },
      lastIdleCheckAt: {
        get: () => this.lastIdleCheckAt,
        set: (value: number) => {
          this.lastIdleCheckAt = value;
        },
      },
    });
    this.ctx = {
      logger: this.logger,
      state,
      db,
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
      cuaBrokerService,
      archives,
      registry,
      guest,
      database,
      settings,
      plugins,
      development,
      conversations,
      taskFiles,
      ...(sshTargets ? { sshTargets } : {}),
      ...(profiles ? { profiles } : {}),
      ...(credentials ? { credentials } : {}),
      ...(decisionRequests ? { decisionRequests } : {}),
      ...(handoffs ? { handoffs } : {}),
      ...(routerEvents ? { routerEvents } : {}),
      ...((options.offlineVerifier ?? offlineVerifier)
        ? { offlineVerifier: options.offlineVerifier ?? offlineVerifier }
        : {}),
      connectorFactory: createConnectionFactory(options),
      tickTask: this.tickTask,
      tickIntervalMs,
      heartbeatIntervalMs,
      heartbeatFailureThreshold,
      now,
      systemPrompt,
      brokerBaseUrlOverride: options.brokerBaseUrl,
      cuaBrokerBaseUrlOverride: options.cuaBrokerBaseUrl,
      lifecyclePolicyOverride: options.workerLifecyclePolicy,
      idleCheckIntervalMs,
      resumeContextRoot,
      decisionPauseTimeoutMs,
      ...(options.offlineVerificationRetryMs !== undefined
        ? { offlineVerificationRetryMs: Math.max(1, options.offlineVerificationRetryMs) }
        : {}),
    };
  }

  async onModuleInit(): Promise<void> {
    await reconcileRestart(this.ctx);
    // reconcileRestart() leaves no attached sessions, so the timer starts
    // lazily when the first Worker attaches; an empty active set has nothing
    // for a tick to service.
    ensureWorkerTimer(this.ctx);
    // The offline Outbox watcher is always running: it must also recover
    // Workers that have no attached session after a host restart. Rows up to
    // this boundary predate the restart; the watcher's first pass scans them
    // asynchronously instead of skipping them via the cursor.
    this.ctx.state.offlineStartupBoundaryId = await this.ctx.outbox.latestId();
    this.offlineTask.start();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.tickTask.stop();
    this.offlineTask.stop();
    for (const worker of this.active.values()) {
      worker.unsubscribe();
      worker.activityHints.clear();
    }
    this.active.clear();
    // Do not kill Guest Pi processes on control-plane exit. The next start
    // reconciles their persisted bindings instead of pretending they still run.
  }

  async create(input: WorkerCreateRequest): Promise<WorkerView> {
    return createWorker(this.ctx, input);
  }

  async list(projectId?: string): Promise<WorkerView[]> {
    const workers = projectId
      ? await this.ctx.workers.listByProject(projectId, 100)
      : await this.ctx.workers.listActive(undefined, 100);
    return workers.map((worker) => view(this.ctx, worker));
  }

  async get(workerId: string): Promise<WorkerView> {
    return view(this.ctx, await requireWorker(this.ctx, workerId));
  }

  async prompt(
    workerId: string,
    input: WorkerPromptRequest,
    idempotencyKey?: string,
  ): Promise<{ taskId: string; worker: WorkerView }> {
    return promptWorker(this.ctx, workerId, input, idempotencyKey);
  }

  async steer(
    workerId: string,
    input: WorkerPromptRequest,
    expected?: WorkerExecutionExpectation,
  ): Promise<WorkerSteerResult> {
    return steerWorker(this.ctx, workerId, input, expected);
  }

  async followUp(
    workerId: string,
    input: WorkerPromptRequest,
    expected?: WorkerExecutionExpectation,
  ): Promise<WorkerSteerResult> {
    return followUpWorker(this.ctx, workerId, input, expected);
  }

  async abort(workerId: string, reason = "用户中止 Worker 回合"): Promise<WorkerView> {
    const worker = await requireWorker(this.ctx, workerId);
    const active = this.active.get(workerId);
    if (!active) throw new PersistenceError("conflict", "Worker 会话未连接");
    await abortTurn(this.ctx, worker, active, "worker_aborted", reason, false);
    return this.get(workerId);
  }

  async archive(
    workerId: string,
    options: { source?: WorkerArchiveSource; reason?: string; signal?: AbortSignal } = {},
  ): Promise<WorkerView> {
    return archiveWorker(this.ctx, workerId, options);
  }

  async switchModel(workerId: string, input: WorkerModelSwitchRequest): Promise<WorkerView> {
    return switchWorkerModel(this.ctx, workerId, input);
  }

  async resume(
    workerId: string,
    request: WorkerResumeRequest = {},
    signal?: AbortSignal,
  ): Promise<WorkerResumeResult> {
    return resumeWorker(this.ctx, workerId, request, signal);
  }

  async messages(workerId: string, limit = 100): Promise<ConversationMessageRecord[]> {
    return listMessages(this.ctx, workerId, limit);
  }

  /** Schedules a prompt claim/reconcile pass without bypassing the VM queue or lease rules. */
  requestTick(): void {
    scheduleTick(this.ctx);
  }

  private async tick(): Promise<void> {
    await runTick(this.ctx);
    try {
      await runMemoryPressureMaintenance(this.ctx);
    } catch (error) {
      this.logger.warn(`内存维护失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async touchWorker(workerId: string, force = false): Promise<void> {
    await touchWorkerState(this.ctx, workerId, force);
  }
}
