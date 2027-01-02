/**
 * Engine-neutral contracts. Pi is the first implementation candidate, not a hard dependency
 * of the domain, task service or UI.
 */

export const WORKER_RPC_PROTOCOL_VERSION = "0.2.0" as const;
export const PI_ENGINE_VERSION = "1.5.1" as const;
export const PI_SESSION_FORMAT_VERSION = "1" as const;

export type WorkerCapability =
  | "filesystem"
  | "shell"
  | "computer_use"
  | "browser"
  | "read_only"
  | "remote_workspace"
  /** Cloud-offline session: direct model access and native tools; no host-brokered tools. */
  | "offline";
export type WorkerModelApi = "openai-completions" | "anthropic-messages";

/** Short-lived, host-issued broker access. The upstream credential never enters this object. */
export interface WorkerModelBrokerSpec {
  baseUrl: string;
  token: string;
  provider: string;
  model: string;
  api: WorkerModelApi;
  /** Display name in Pi models.json; defaults to model id when omitted. */
  name?: string;
  reasoning?: boolean;
  /** Declared Pi model input modalities; text+image when omitted. */
  input?: readonly ("text" | "image")[];
  /** Pi contextWindow in tokens; omitted lets Pi use its own default. */
  contextWindow?: number;
  /** Pi maxTokens in tokens; omitted lets Pi use its own default. */
  maxTokens?: number;
}

/**
 * Cloud-offline model gateway access. The credential is held only in this
 * process's memory and is never written to the remote disk or handed to the
 * engine directly; the runtime starts a loopback proxy that injects it.
 */
export interface WorkerModelDirectSpec {
  /** Gateway base URL. Must be HTTPS and not a loopback address. */
  baseUrl: string;
  api: WorkerModelApi;
  provider: string;
  model: string;
  /** Gateway credential (main key or scoped sub-key). Held in this process's memory only. */
  credential: string;
  name?: string;
  reasoning?: boolean;
  input?: readonly ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

/** Abort a session that has no host subscriber for longer than budgetMs. */
export interface WorkerOfflineSpec {
  budgetMs: number;
}

/**
 * Loopback completion/decision sinks for an offline session. The runtime hands
 * these coordinates to the engine only; they are never journaled, emitted or
 * logged.
 */
export interface WorkerLocalSinkSpec {
  baseUrl: string;
  token: string;
}

export interface WorkerCompletionEvidenceFile {
  type: "file";
  path: string;
  sha256?: string;
  sizeBytes?: number;
}

export interface WorkerCompletionEvidenceProcess {
  type: "process";
  name: string;
}

export interface WorkerCompletionArtifact {
  path: string;
  sha256: string;
  sizeBytes: number;
  name?: string;
}

export interface WorkerCompletionHandoff {
  done: string;
  left: string;
  where: string;
  gotchas: string;
  next: string;
}

/** A local completion sink request; recording it never marks the session completed. */
export interface WorkerCompletionRequest {
  requestId: string;
  summary: string;
  evidence: readonly (WorkerCompletionEvidenceFile | WorkerCompletionEvidenceProcess)[];
  artifacts?: readonly WorkerCompletionArtifact[];
  handoff?: WorkerCompletionHandoff;
}

/** A local decision sink request; the runtime records it for later host reconciliation. */
export interface WorkerDecisionRequest {
  requestId: string;
  what: string;
  why: string;
  impact: string;
}

/**
 * Short-lived, task-scoped access to the host Computer Use broker. Like the
 * Model Broker token, this is not an upstream credential and is never archived.
 */
export interface WorkerComputerUseSpec {
  baseUrl: string;
  token: string;
  /**
   * Server-edition (headless) VMs set this to true: the Guest extension
   * registers only the task completion tool (no screenshot, desktop action or
   * human verification tools) and the host CUA broker only accepts /v1/complete
   * for that VM's tokens. Local filesystem/shell tools stay native to the VM.
   */
  completionOnly?: boolean;
}

/**
 * Short-lived access to the host Workspace Broker for remote SSH execution
 * targets. Workspace tools are brokered back to the target over host-held SSH;
 * no SSH credentials enter the Worker process and Pi built-ins stay disabled.
 */
export interface WorkerWorkspaceBrokerSpec {
  baseUrl: string;
  token: string;
}

export interface WorkerPluginPackageFile {
  path: string;
  dataBase64: string;
}

export interface WorkerPluginPackageSpec {
  pluginId: string;
  version: string;
  packageSha256: string;
  entryPath: string;
  files: readonly WorkerPluginPackageFile[];
}

export interface WorkerPluginDevelopmentSpec {
  baseUrl: string;
  token: string;
}

export interface WorkerSessionSpec {
  workerId: string;
  projectId: string;
  vmId: string;
  workspacePath: string;
  engineType: string;
  engineVersion?: string;
  sessionVersion?: string;
  systemPrompt: string;
  capabilities: readonly WorkerCapability[];
  /** MCP is disabled unless the owning project explicitly enables it. */
  mcpEnabled?: boolean;
  provider?: string;
  model?: string;
  modelBroker?: WorkerModelBrokerSpec;
  /** Offline gateway access; mutually exclusive with modelBroker. */
  modelDirect?: WorkerModelDirectSpec;
  /** Abort the session after this long without a host event subscriber. */
  offline?: WorkerOfflineSpec;
  /** Runtime-injected sink coordinates; present only on an offline engine spec. */
  localSink?: WorkerLocalSinkSpec;
  /**
   * Target-local memory admission policy. When present, the target requires its
   * own available memory minus reserveBytes to cover estimateBytes before
   * starting/resuming a session and before spawning Pi subagents. Omitted by
   * legacy hosts; 0 estimateBytes means "not measured" and skips the check.
   */
  memoryAdmission?: { estimateBytes: number; reserveBytes: number };
  computerUse?: WorkerComputerUseSpec;
  workspaceBroker?: WorkerWorkspaceBrokerSpec;
  /** Immutable, host-validated plugin package set for this Worker session. */
  pluginSnapshotId?: string;
  pluginPackages?: readonly WorkerPluginPackageSpec[];
  /** Present only for an explicitly created Development Worker. */
  pluginDevelopment?: WorkerPluginDevelopmentSpec;
}

export interface WorkerInlineImage {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
}

export interface WorkerTurnContext {
  turnId: string;
  taskId: string;
  executionAttempt: number;
}

export interface WorkerInput {
  text: string;
  /** Present on task execution and expected-turn operations. */
  turn?: WorkerTurnContext;
  /** Guest-local absolute image paths. */
  attachments?: readonly string[];
  /** Host-captured images sent inline for resume/environment injection. */
  images?: readonly WorkerInlineImage[];
}

export type WorkerEngineEvent = (
  | { type: "session_started"; sessionId: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_started"; toolName: string; input: unknown }
  | { type: "tool_finished"; toolName: string; output: unknown; isError: boolean }
  | { type: "waiting_approval"; reason: string }
  | { type: "turn_finished" }
  | { type: "stream_gap"; oldestEventId: number; latestEventId: number }
  | { type: "session_failed"; message: string }
  | { type: "session_ended"; reason: "completed" | "cancelled" | "failed" }
  | { type: "completion_requested"; request: WorkerCompletionRequest }
  | { type: "decision_requested"; request: WorkerDecisionRequest }
  | { type: "offline_budget_exhausted"; budgetMs: number }
) & {
  /** Task events always carry their immutable execution identity. */
  turn?: WorkerTurnContext;
};

export interface WorkerSessionHandle {
  sessionId: string;
  /** Opaque to the host. It is a guest-local live or archived session reference. */
  archiveRef?: string;
  engineVersion?: string;
  sessionVersion?: string;
}

export interface WorkerEngine {
  readonly type: string;
  /** Adapter-declared engine version; falls back to PI_ENGINE_VERSION when absent. */
  readonly engineVersion?: string;
  /** Adapter-declared session format version; falls back to PI_SESSION_FORMAT_VERSION when absent. */
  readonly sessionVersion?: string;
  startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle>;
  prompt(sessionId: string, input: WorkerInput): Promise<void>;
  steer(sessionId: string, input: WorkerInput): Promise<"queued" | "handled">;
  followUp(sessionId: string, input: WorkerInput): Promise<"queued" | "handled">;
  abort(sessionId: string, expectedTurn?: WorkerTurnContext): Promise<void>;
  close(sessionId: string): Promise<void>;
  subscribe(sessionId: string, listener: (event: WorkerEngineEvent) => void): () => void;
  archive(sessionId: string): Promise<{ archiveRef: string; summary: string }>;
  resume(
    archiveRef: string,
    spec?: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: "native" | "summary" }>;
  /** Release engine-owned processes/files. Optional for remote engine adapters. */
  dispose?(): Promise<void>;
}

export interface WorkerEngineRegistry {
  register(engine: WorkerEngine): void;
  get(type: string): WorkerEngine | undefined;
  list(): readonly WorkerEngine[];
}

export function createWorkerEngineRegistry(): WorkerEngineRegistry {
  const engines = new Map<string, WorkerEngine>();
  return {
    register(engine) {
      if (engines.has(engine.type)) {
        throw new Error(`Worker engine already registered: ${engine.type}`);
      }
      engines.set(engine.type, engine);
    },
    get(type) {
      return engines.get(type);
    },
    list() {
      return [...engines.values()];
    },
  };
}

export { PiRpcProcess } from "./pi-rpc-process";
export { PiWorkerEngine, type PiWorkerEngineOptions } from "./pi-engine";
export {
  ClaudeCodeEngine,
  CLAUDE_CODE_ENGINE_VERSION,
  CLAUDE_CODE_SESSION_FORMAT_VERSION,
  resolveClaudeBinary,
  type ClaudeCodeEngineOptions,
} from "./claude-code-engine";
export { assertPiLaunchSupported, resolvePiLaunch, type PiLaunchCommand } from "./pi-launch";
export {
  WorkerRpcClient,
  WorkerRpcError,
  type WorkerEventSubscriptionOptions,
  type WorkerRpcClientOptions,
  type WorkerRpcMetrics,
  type WorkerSessionView,
} from "./worker-rpc-client";
export {
  WorkerRpcServer,
  describeOfflinePermissionCategory,
  evaluateOfflineToolPermission,
  normalizeOfflineToolName,
  type OfflinePermissionCategory,
  type OfflineToolPermissionDecision,
  type OfflineToolPermissionInput,
  type WorkerRpcServerOptions,
} from "./worker-rpc-server";
export {
  startModelProxy,
  validateModelProxyConfig,
  type ModelProxy,
  type ModelProxyConfigInput,
  type ModelProxyInput,
} from "./model-proxy";
export { validModelTokenLimits } from "./model-limits";
export {
  MAX_WORKSPACE_DIRECTORY_ENTRIES,
  WORKSPACE_FS_FEATURE,
  WorkspaceFsError,
  createWorkspaceDirectory,
  isDirectoryWithinOrEqual,
  listWorkspaceDirectories,
  prepareWorkspaceDirectory,
  validateWorkspaceFolderName,
  type WorkspaceFsListResult,
  type WorkspaceFsMkdirResult,
  type WorkspaceFsPrepareResult,
} from "./workspace-directories";
export {
  SessionJournal,
  type SessionJournalInput,
  type SessionJournalKind,
  type SessionJournalOptions,
  type SessionJournalPage,
  type SessionJournalRecord,
} from "./session-journal";
