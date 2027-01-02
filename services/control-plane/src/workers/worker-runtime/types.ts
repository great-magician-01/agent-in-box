import type { Logger } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  SessionJournalPage,
  WorkerEngineEvent,
  WorkerInput,
  WorkerRpcMetrics,
  WorkerSessionHandle,
  WorkerSessionSpec,
  WorkerTurnContext,
} from "@agent-in-box/agent-runtime";
import type {
  CuaArtifactInput,
  CuaEvidenceResult,
  WorkerLifecyclePolicy,
  WorkerRestoreMode,
  WorkerResumeContextRecord,
} from "@agent-in-box/protocol";
import type { DatabaseService } from "../../persistence/database.service";
import type {
  OutboxMessage,
  OutboxRepository,
} from "../../persistence/repositories/outbox-repository";
import type { WorkerArchiveRepository } from "../../persistence/repositories/worker-archive-repository";
import type { WorkerRepository } from "../../persistence/repositories/worker-repository";
import type { ConversationRepository } from "../../persistence/repositories/conversation-repository";
import type { DatabaseSchema } from "../../persistence/schema";
import type { LeaseRepository } from "../../persistence/repositories/lease-repository";
import type { LeaseService } from "../../persistence/services/lease-service";
import type { TaskService } from "../../persistence/services/task-service";
import type { ModelBrokerService } from "../../models/model-broker.service";
import type { ModelProviderService } from "../../models/model-provider.service";
import type { ModelCredentialProvider } from "../../models/credential-provider";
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
import type { AgentProfileService } from "../../agents/agent-profile.service";
import type { WorkerRegistryService } from "../worker-registry.service";
import type { DecisionRequestService } from "../../governance/decision-request.service";
import type { HandoffService } from "../../governance/handoff.service";
import type { RouterEventService } from "../../governance/router-event.service";
import type { ActivityHintSink } from "../../runtime/turn-activity";

export const WORKER_RUNTIME_OPTIONS = Symbol("AGENT_IN_BOX_WORKER_RUNTIME_OPTIONS");

/** Injection token for the host-side verifier of offline completion evidence. */
export const OFFLINE_COMPLETION_VERIFIER = Symbol("AGENT_IN_BOX_OFFLINE_COMPLETION_VERIFIER");

export interface OfflineCompletionVerification {
  summary: string;
  evidence: CuaEvidenceResult[];
  /** Validated handoff content, or null when the Worker sent none. */
  handoff: unknown;
  /** Artifacts the Worker declared and the host validated. */
  artifacts: CuaArtifactInput[];
  /** True when the host pulled and verified those artifacts into the task's artifacts. */
  artifactsPulled: boolean;
  /** Why artifacts could not be pulled; null when they were, or none were declared. */
  artifactError: string | null;
}

/**
 * Verifies an offline Worker's completion evidence on its target without
 * landing the task. Registered by the SSH module; absent in lightweight tests.
 */
export interface OfflineCompletionVerifier {
  verify(input: {
    workerId: string;
    vmId: string;
    sessionId: string;
    taskId: string;
    executionAttempt: number;
    request: {
      requestId: string;
      summary: string;
      evidence: readonly unknown[];
      artifacts?: readonly unknown[];
      handoff?: unknown;
    };
  }): Promise<OfflineCompletionVerification>;
}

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
  offlineBudgetMs: number;
}

export interface WorkerSshTargetResources {
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
  workerRssBytes: number | null;
  capturedAt: string | null;
}

export interface WorkerSshBridge {
  ensureRunning(targetId: string): Promise<unknown>;
  getWorkerBridgeInfo(targetId: string): Promise<WorkerSshBridgeInfo>;
  /** Run a fixed preflight command on the target; absent in lightweight test bridges. */
  exec?(
    targetId: string,
    command: string,
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Optional read-only resource snapshot; absent in lightweight test bridges. */
  targetResources?(targetId: string): Promise<WorkerSshTargetResources | null>;
  /** Creates/checks a project binding workspace over SSH before Worker spawn. */
  ensureWorkspaceReady?(
    targetId: string,
    workspacePath?: string | null,
    options?: { create?: boolean; ensureConnected?: boolean },
  ): Promise<{ path: string; created: boolean; writable: boolean; noexec: boolean }>;
}

export interface WorkerGuestConnection {
  handshake(): Promise<{
    protocolVersion: string;
    engineType: string;
    engineVersion: string;
    sessionVersion: string;
    compatible: boolean;
    features?: string[];
    engines?: Array<{ engineType: string; engineVersion: string; sessionVersion: string }>;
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
  /** Optional host-only grant for the permission gate on offline runtimes. */
  grantDecision?(
    sessionId: string,
    requestId: string,
    options?: { allowContinuation?: boolean },
  ): Promise<{ granted: boolean; mode?: string }>;
  close(sessionId: string): Promise<void>;
  archive(sessionId: string): Promise<{ archiveRef: string; summary: string }>;
  session(sessionId: string): Promise<unknown>;
  subscribe(
    sessionId: string,
    listener: (event: WorkerEngineEvent, eventId: number | null) => void,
    options?: { after?: number },
  ): () => void;
  journal(sessionId: string, after?: number, limit?: number): Promise<SessionJournalPage>;
  /** Optional Worker RPC /v1/metrics snapshot (absent on lightweight test fakes). */
  metrics?(): Promise<WorkerRpcMetrics>;
  /** Optional workspace_fs directory preparation (present on new runtimes and real client). */
  prepareWorkspace?(input: { path: string; create?: boolean }): Promise<{
    path: string;
    writable: boolean;
    created: boolean;
  }>;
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
  /** Interval of the durable Outbox watcher; defaults to 2s. */
  offlineTickIntervalMs?: number;
  /** How long a paused offline turn waits for a host decision; defaults to 30 minutes. */
  decisionPauseTimeoutMs?: number;
  /** Test hook overriding the injected offline completion verifier. */
  offlineVerifier?: OfflineCompletionVerifier;
  /** Base backoff delay (ms) for retrying offline completion evidence that was unreachable. */
  offlineVerificationRetryMs?: number;
}

export interface WorkerExecutionExpectation {
  taskId: string;
  executionAttempt: number;
}

/** Which credential an offline (direct) session received. Never the secret itself. */
export interface OfflineCredentialSource {
  source: "profile_sub_key" | "provider_main_key";
  credentialRef: string | null;
  providerId: string;
}

export interface ActiveWorker {
  connection: WorkerGuestConnection;
  sessionId: string;
  engineVersion: string;
  sessionVersion: string;
  unsubscribe: () => void;
  tokenId: string;
  /** Absent for server-edition Workers: they have no Computer Use surface. */
  cuaTokenId: string | null;
  leaseId: string | null;
  taskId: string | null;
  executionAttempt: number | null;
  turnId: string | null;
  eventQueue: Promise<void>;
  textBuffer: string;
  /** ISO start time of the running turn; null when no turn is running. */
  turnStartedAt: string | null;
  /** Tool call currently in flight; null while the model is thinking or writing. */
  lastTool: string | null;
  /** Throttled live-activity invalidation hints for the running turn. */
  activityHints: ActivityHintSink;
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
  /** True for a cloud-offline Worker whose task continues on the remote target. */
  offline: boolean;
  /** True while the host has lost contact with the remote target. */
  disconnected: boolean;
  /** When the host lost contact with the remote target, or null while connected. */
  disconnectedAt: number | null;
  /** Last applied journal/event id; events at or below it are ignored. */
  lastEventId: number;
  /**
   * True while replaying missed events from the journal after a host restart
   * (the host missed every event, including turn boundaries); skips timeline
   * deltas. In-process reconnects keep this false so missed tool events land.
   */
  recovering: boolean;
  /** True after an offline Worker requested a host decision for this task. */
  decisionPending: boolean;
  /** When the offline turn was paused waiting for a host decision. */
  pausedAt: number | null;
  /** Completion request id already verified for the current task generation. */
  completionRequestId: string | null;
  /** Which credential the offline session received; null for brokered sessions. */
  offlineCredentialSource: OfflineCredentialSource | null;
  /** Stream/journal event ids already persisted for tool/approval events (dedup across restart). */
  recordedStreamEventIds?: Set<number>;
  /** True once persisted stream event ids were loaded from task_events for this attachment. */
  streamEventIdsLoaded?: boolean;
  /** Turn ids already checked for an existing persisted summary message. */
  checkedTextSummaryTurns?: Set<string>;
  /** Per-turn result of whether the summary message is already persisted. */
  persistedSummaryTurns?: Set<string>;
  /** True once the runtime's offline budget exhausted this turn. */
  budgetExhausted?: boolean;
  /** Completion request ids already processed for this task generation. */
  completionRequestIds?: Set<string>;
  /** Decision requestIds whose worker.decision_requested audit event was written. */
  decisionAuditIds?: Set<string>;
  decisionAuditIdsLoaded?: boolean;
  /** Last forced-abort timestamp while restoring a pending-decision pause. */
  decisionAbortAt?: number | null;
}

export interface CapturedResumeContext {
  record: WorkerResumeContextRecord;
  imageBase64: string | null;
  injected: boolean;
}

export interface OfflinePendingMessage {
  message: OutboxMessage;
  attempts: number;
  firstSeenAt: number;
  nextAttemptAt?: number;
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
  /** Outbox id already read by the offline reconcile watcher. */
  offlineOutboxCursor: number;
  /** Outbox id at service start; older rows are handled by the startup scan. */
  offlineStartupBoundaryId: number;
  /** True after the first offline watcher pass scanned the Outbox from id 0. */
  offlineOutboxBackfillDone: boolean;
  /** Last sweep for offline Workers that have no attached session. */
  lastOfflineSweepAt: number;
  /** Relevant Outbox rows not yet delivered, keyed by Outbox id. */
  offlinePending: Map<number, OfflinePendingMessage>;
  /** Decision keys currently being delivered (serializes Outbox and sweep paths). */
  decisionDeliveryInFlight?: Set<string>;
  /** Decision keys delivered in this process (supplements DB delivery markers). */
  decisionDeliveredKeys?: Set<string>;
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
  profiles?: AgentProfileService | undefined;
  credentials?: ModelCredentialProvider | undefined;
  decisionRequests?: DecisionRequestService | undefined;
  handoffs?: HandoffService | undefined;
  routerEvents?: RouterEventService | undefined;
  offlineVerifier?: OfflineCompletionVerifier | undefined;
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
  decisionPauseTimeoutMs: number;
  /** Base backoff delay (ms) for unreachable offline evidence verification retries. */
  offlineVerificationRetryMs?: number;
}
