import type { Logger } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  WorkerEngineEvent,
  WorkerInput,
  WorkerSessionHandle,
  WorkerSessionSpec,
  WorkerTurnContext,
} from "@agent-in-box/agent-runtime";
import type {
  WorkerLifecyclePolicy,
  WorkerRestoreMode,
  WorkerResumeContextRecord,
} from "@agent-in-box/protocol";
import type { DatabaseService } from "../../persistence/database.service";
import type { OutboxRepository } from "../../persistence/repositories/outbox-repository";
import type { WorkerArchiveRepository } from "../../persistence/repositories/worker-archive-repository";
import type { WorkerRepository } from "../../persistence/repositories/worker-repository";
import type { ConversationRepository } from "../../persistence/repositories/conversation-repository";
import type { DatabaseSchema } from "../../persistence/schema";
import type { LeaseRepository } from "../../persistence/repositories/lease-repository";
import type { LeaseService } from "../../persistence/services/lease-service";
import type { TaskService } from "../../persistence/services/task-service";
import type { ModelBrokerService } from "../../models/model-broker.service";
import type { ModelProviderService } from "../../models/model-provider.service";
import type { ModelTokenService } from "../../models/model-token.service";
import type { CuaBrokerService } from "../../computer-use/cua-broker.service";
import type { CuaExecutionService } from "../../computer-use/cua-execution.service";
import type { CuaTokenService } from "../../computer-use/cua-token.service";
import type { SettingsService } from "../../settings/settings.service";
import type { SupervisorClient } from "../../vms/supervisor.client";
import type { GuestService } from "../../vms/guest.service";
import type { PluginService } from "../../plugins/plugin.service";
import type { PluginDevelopmentService } from "../../plugins/plugin-development.service";
import type { PeriodicTask } from "../../runtime/periodic-task";
import type { TaskFileService } from "../../tasks/task-file.service";
import type { WorkerRegistryService } from "../worker-registry.service";

export const WORKER_RUNTIME_OPTIONS = Symbol("AGENT_IN_BOX_WORKER_RUNTIME_OPTIONS");

export interface WorkerGuestTarget {
  workerId: string;
  vmId: string;
  hostPort: number;
  storageRoot: string;
  /** Defaults to 127.0.0.2 (QEMU host loopback alias); SSH tunnels use 127.0.0.1. */
  host?: string;
  /** Optional explicit local RPC token file (used by SSH tunnel targets). */
  tokenFile?: string;
}

/** Structural bridge for SSH targets, keeping WorkerRuntime tests dependency-light. */
export interface WorkerSshBridgeInfo {
  localWorkerPort: number;
  storageRoot: string;
  tokenFile: string;
  modelBrokerBaseUrl: string;
  workspaceBrokerBaseUrl: string;
  shellPath: string | null;
}

export interface WorkerSshBridge {
  ensureRunning(targetId: string): Promise<unknown>;
  getWorkerBridgeInfo(targetId: string): Promise<WorkerSshBridgeInfo>;
}

export interface WorkerGuestConnection {
  handshake(): Promise<{
    protocolVersion: string;
    engineType: string;
    engineVersion: string;
    sessionVersion: string;
    compatible: boolean;
    features?: string[];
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

export interface WorkerExecutionExpectation {
  taskId: string;
  executionAttempt: number;
}

export interface ActiveWorker {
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

export interface CapturedResumeContext {
  record: WorkerResumeContextRecord;
  imageBase64: string | null;
  injected: boolean;
}

export interface WorkerRuntimeState {
  active: Map<string, ActiveWorker>;
  /** Last last_active_at write per Worker, so text deltas stop writing every event. */
  lastTouchAt: Map<string, number>;
  /** Workers with a reconcile/claim in flight; one Worker never runs both. */
  busyWorkers: Set<string>;
  ticking: boolean;
  stopped: boolean;
  lastIdleCheckAt: number;
}

export interface WorkerRuntimeContext {
  logger: Logger;
  state: WorkerRuntimeState;
  db: Kysely<DatabaseSchema>;
  workers: WorkerRepository;
  outbox: OutboxRepository;
  tasks: TaskService;
  leases: LeaseService;
  leaseRepository: LeaseRepository;
  supervisor: SupervisorClient;
  providers: ModelProviderService;
  tokens: ModelTokenService;
  broker: ModelBrokerService;
  cuaTokens: CuaTokenService;
  cua: CuaExecutionService;
  cuaBrokerService: CuaBrokerService;
  archives: WorkerArchiveRepository;
  registry: WorkerRegistryService;
  guest: GuestService;
  database: DatabaseService;
  settings: SettingsService;
  plugins?: PluginService | undefined;
  development?: PluginDevelopmentService | undefined;
  conversations?: ConversationRepository | undefined;
  taskFiles?: TaskFileService | undefined;
  sshTargets?: WorkerSshBridge | undefined;
  connectorFactory: (target: WorkerGuestTarget) => WorkerGuestConnection;
  /** Reconcile task; started lazily only while at least one Worker is attached. */
  tickTask: PeriodicTask;
  tickIntervalMs: number;
  heartbeatIntervalMs: number;
  heartbeatFailureThreshold: number;
  now: () => Date;
  systemPrompt: string;
  brokerBaseUrlOverride?: string | undefined;
  cuaBrokerBaseUrlOverride?: string | undefined;
  lifecyclePolicyOverride?: WorkerLifecyclePolicy | undefined;
  idleCheckIntervalMs: number;
  resumeContextRoot: string;
}
