// Core persisted records shared across control plane, UI and tests.

import type {
  ConversationKind,
  GuestHealthState,
  Id,
  ImageStatus,
  IsoTimestamp,
  OsFamily,
  TaskStatus,
  VmEdition,
  VmPowerState,
  WorkerStatus,
} from "./common";

export interface ImageRecord {
  id: Id;
  name: string;
  osFamily: OsFamily;
  osVersion: string;
  architecture: string;
  version: string;
  status: ImageStatus;
  sizeBytes: number;
  checksum: string;
  localPath: string | null;
  createdAt: IsoTimestamp;
  verifiedAt: IsoTimestamp | null;
  sourceUrl: string;
  fileName: string;
  downloadedBytes: number;
  errorCode: string | null;
  errorMessage: string | null;
  updatedAt: IsoTimestamp;
  seedLocalPath: string | null;
  provisioningProfile: string | null;
}

export type VmProvisioningState = "none" | "waiting" | "installing" | "ready" | "failed";

export interface VmProvisioningRecord {
  state: VmProvisioningState;
  message: string | null;
  startedAt: IsoTimestamp | null;
}

export interface VmInstanceRecord {
  id: Id;
  name: string;
  /** Execution environment kind: local QEMU VM (default/omitted) or outbound SSH Linux host. */
  targetKind?: "vm" | "ssh";
  /**
   * VM edition: "desktop" (graphical desktop) or "server" (headless, no
   * Computer Use). Optional so fixtures written before the column default
   * still type-check; persisted rows always resolve to "desktop" or "server".
   */
  edition?: VmEdition;
  /** Null for SSH execution targets that are not created from a local VM image. */
  imageId: Id | null;
  osFamily: OsFamily;
  cpuCount: number;
  memoryBytes: number;
  diskBytes: number;
  storageRoot: string;
  powerState: VmPowerState;
  guestHealth: GuestHealthState;
  createdAt: IsoTimestamp;
  lastStartedAt: IsoTimestamp | null;
  provisioning: VmProvisioningRecord;
  /**
   * Bytes reserved for this target during Worker startup memory admission.
   * Always populated by API responses; kept optional on the record type so
   * persisted-row fixtures that predate the column still type-check.
   */
  memoryReserveBytes?: number;
}

export interface ProjectWorkspaceConfig {
  /**
   * Legacy project-level Guest default. New projects omit it and derive an
   * isolated directory per bound target instead; old rows keep their value.
   */
  defaultGuestWorkspacePath?: string;
  /**
   * Host-local folder chosen by the user for reference materials and delivered
   * files. Never mounted into or shared automatically with a VM/target.
   */
  localDirectoryPath?: string | null;
}

export interface ProjectAgentConfig {
  /** Subagents are always installed; MCP discovery is explicitly opt-in per project. */
  mcpEnabled: boolean;
}

export interface ProjectRecord {
  id: Id;
  name: string;
  description: string;
  defaultVmBindingId: Id | null;
  workspaceConfig: ProjectWorkspaceConfig;
  agentConfig: ProjectAgentConfig;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  archivedAt: IsoTimestamp | null;
}

export interface ProjectVmBindingRecord {
  id: Id;
  projectId: Id;
  vmId: Id;
  guestWorkspacePath: string;
  isPrimary: boolean;
  createdAt: IsoTimestamp;
}

export interface TaskRecord {
  id: Id;
  projectId: Id;
  vmId: Id;
  originConversationId: Id;
  /** Bot/Router turn that requested this task, when known. */
  originTurnId?: Id | null;
  assignedWorkerId: Id | null;
  targetWorkerId: Id | null;
  parentTaskId: Id | null;
  objective: string;
  status: TaskStatus;
  priority: number;
  attemptCount: number;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  startedAt: IsoTimestamp | null;
  completedAt: IsoTimestamp | null;
  latestSummary: string | null;
  result: unknown | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface TaskEventRecord {
  id: number;
  taskId: Id;
  type: string;
  payload: unknown;
  createdAt: IsoTimestamp;
}

export interface WorkerRecord {
  id: Id;
  projectId: Id;
  vmId: Id;
  conversationId: Id;
  engineType: string;
  engineVersion: string;
  status: WorkerStatus;
  currentTaskId: Id | null;
  currentExecutionAttempt: number | null;
  capabilitySet: string[];
  createdAt: IsoTimestamp;
  lastActiveAt: IsoTimestamp;
  archivedAt: IsoTimestamp | null;
  agentSessionRef: string | null;
  sessionVersion: string | null;
  pluginSnapshotId?: string | null;
  developmentMode?: boolean;
  developmentAutoEnable?: boolean;
  lastHeartbeatAt: IsoTimestamp | null;
  archiveSummary: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  providerId: string | null;
  modelId: string | null;
  /** Agent profile the Worker was created from; absent on legacy rows. */
  agentProfileId?: string | null;
}

export interface ConversationRecord {
  id: Id;
  kind: ConversationKind;
  projectId: Id | null;
  title: string;
  createdAt: IsoTimestamp;
  lastMessageAt: IsoTimestamp;
}
