// In-guest Worker sessions, registry, archives and resume contexts.

import type {
  GuestHealthState,
  Id,
  IsoTimestamp,
  TaskStatus,
  VmPowerState,
  WorkerStatus,
} from "./common";
import type { WorkerRecord } from "./records";
import type { TurnActivityView } from "./router";

/* Phase 6: in-guest Worker sessions and the host-side Model Broker. */
export type WorkerModelApi = "openai-completions" | "anthropic-messages";

export interface WorkerCreateRequest {
  projectId: Id;
  vmId: Id;
  conversationId?: Id;
  /** Agent profile that selects the engine, model source and memory estimate. */
  agentProfileId?: string;
  providerId?: string;
  model?: string;
  /** Create a fresh Worker from a searchable archive summary instead of reusing a session. */
  restoreArchiveId?: Id;
  /** Skip reuse of an existing Worker in the same conversation (used by model switching). */
  forceNew?: boolean;
  /** Explicitly create a Guest-side plugin development Worker. */
  developmentMode?: boolean;
  /** Allow the built-in development tool to enable tested plugins in this project only. */
  aiPluginAutoEnable?: boolean;
}

export type WorkerRestoreMode = "native" | "summary";
export type WorkerResumeMode = "auto" | WorkerRestoreMode;

export interface WorkerRuntimeView {
  connected: boolean;
  protocolVersion: string | null;
  engineVersion: string | null;
  sessionVersion: string | null;
  lastError: string | null;
  restoreMode: WorkerRestoreMode | null;
  restoredAt: IsoTimestamp | null;
}

export interface WorkerView {
  worker: WorkerRecord;
  runtime: WorkerRuntimeView;
  /** Present only while a Worker turn is running on the host. */
  activity?: TurnActivityView | null;
}

export interface WorkerPromptRequest {
  text: string;
  attachments?: string[];
}

export interface WorkerSteerResult {
  disposition: "queued" | "handled" | "started";
  /** Null when a follow-up targets the idle conversation rather than a task. */
  taskId: Id | null;
}

export interface ConversationMessageRecord {
  id: Id;
  conversationId: Id;
  workerId: Id;
  taskId: Id | null;
  role: "user" | "assistant";
  mode: "prompt" | "steer" | "follow_up" | "event";
  content: string;
  createdAt: IsoTimestamp;
}

/* Phase 8: Worker Registry, archives, restore contexts and the local Router. */

export type WorkerArchiveStatus = "available" | "restored" | "superseded";
export type WorkerArchiveSource = "manual" | "auto";

export interface WorkerArchiveArtifactRef {
  taskId: Id;
  name: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
}

export interface WorkerRestorePoint {
  vmPowerState: VmPowerState;
  guestHealth: GuestHealthState;
  workspacePath: string;
  taskIds: Id[];
  taskCount: number;
  latestTaskStatus: TaskStatus | null;
  lastMessageAt: IsoTimestamp | null;
  capturedAt: IsoTimestamp;
}

export interface WorkerArchiveRecord {
  id: Id;
  workerId: Id;
  projectId: Id;
  vmId: Id;
  conversationId: Id;
  archiveRef: string;
  engineType: string;
  engineVersion: string;
  sessionVersion: string;
  summary: string;
  restorePoint: WorkerRestorePoint | null;
  artifacts: WorkerArchiveArtifactRef[];
  source: WorkerArchiveSource;
  status: WorkerArchiveStatus;
  createdAt: IsoTimestamp;
  restoredAt: IsoTimestamp | null;
}

export interface WorkerArchiveSearchResult {
  items: WorkerArchiveRecord[];
  /** Archives matching the query, ignoring limit and offset. */
  total: number;
  query: string;
  projectId: Id | null;
  searchedAt: IsoTimestamp;
}

export interface ActiveTaskCard {
  id: Id;
  objective: string;
  status: TaskStatus;
  latestSummary: string | null;
  updatedAt: IsoTimestamp;
}

/** Compact, rebuildable read model for the Router. It never contains screenshots or full history. */
export interface ActiveWorkerCard {
  workerId: Id;
  projectId: Id;
  projectName: string;
  vmId: Id;
  vmName: string;
  vmPowerState: VmPowerState;
  conversationId: Id;
  status: WorkerStatus;
  engineType: string;
  engineVersion: string;
  sessionVersion: string | null;
  capabilities: string[];
  currentTask: ActiveTaskCard | null;
  recentTask: ActiveTaskCard | null;
  queueDepth: number;
  pendingApprovals: number;
  pendingInputs: number;
  lastActiveAt: IsoTimestamp;
  lastHeartbeatAt: IsoTimestamp | null;
}

export interface ActiveRosterView {
  workers: ActiveWorkerCard[];
  snapshotAt: IsoTimestamp;
}

export interface WorkerRelationSuggestion {
  workerId: Id;
  archiveId: Id | null;
  projectId: Id;
  vmId: Id;
  status: WorkerStatus | "archived";
  score: number;
  reasons: string[];
  recommendation: "reuse" | "resume";
  summary: string | null;
}

export interface WorkerRelationView {
  conversationId: Id;
  objective: string;
  projectId: Id | null;
  suggestions: WorkerRelationSuggestion[];
  fallback: "create_new" | "none";
  searchedAt: IsoTimestamp;
}

export interface WorkerArchiveBlockers {
  blocked: boolean;
  reasons: string[];
}

export interface WorkerSummaryView {
  worker: WorkerRecord;
  card: ActiveWorkerCard | null;
  recentTasks: ActiveTaskCard[];
  recentMessages: ConversationMessageRecord[];
  latestArchive: WorkerArchiveRecord | null;
  archiveBlockers: WorkerArchiveBlockers;
}

export interface WorkerResumeRequest {
  mode?: WorkerResumeMode;
}

export interface WorkerResumeEnvironment {
  vmId: Id;
  vmName: string;
  powerState: VmPowerState;
  guestHealth: GuestHealthState;
  workspacePath: string;
  activeTaskIds: Id[];
  recentTasks: ActiveTaskCard[];
  archivedAt: IsoTimestamp | null;
  archivedForMs: number | null;
  /** True when other projects are bound to the same VM. */
  sharedVm: boolean;
  sharedProjects: Array<{
    id: Id;
    name: string;
    archived: boolean;
    activeTaskCount: number;
  }>;
  /** Deterministic environment delta since the archive timestamp. */
  changesSinceArchive: string[];
  capturedAt: IsoTimestamp;
}

export interface WorkerResumeContextRecord {
  id: Id;
  workerId: Id;
  archiveId: Id | null;
  restoreMode: WorkerRestoreMode;
  screenshot: {
    width: number;
    height: number;
    sha256: string;
    capturedAt: IsoTimestamp;
  } | null;
  environment: WorkerResumeEnvironment;
  createdAt: IsoTimestamp;
}

export interface WorkerResumeResult {
  worker: WorkerView;
  restoreMode: WorkerRestoreMode;
  context: WorkerResumeContextRecord;
  /** Human-readable explanation when auto mode fell back to summary restore. */
  notice: string | null;
}
