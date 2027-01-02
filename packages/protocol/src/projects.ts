// Projects, task board projections and task commands.

import type { Id, IsoTimestamp, OsFamily, VmPowerState } from "./common";
import type {
  ConversationRecord,
  ProjectAgentConfig,
  ProjectRecord,
  ProjectVmBindingRecord,
  ProjectWorkspaceConfig,
  TaskEventRecord,
  TaskRecord,
  VmInstanceRecord,
  WorkerRecord,
} from "./records";
import type { VmActiveWorkerView, VmProjectReference } from "./vm-lifecycle";
import type { ResourceReport } from "./host";
import type { InboxFileRecord } from "./notifications";

/* Phase 5: projects, durable per-VM queues and task board projections. */
export interface ProjectActivityRecord {
  id: number;
  projectId: Id;
  type: string;
  payload: unknown;
  createdAt: IsoTimestamp;
}

export interface TaskAttachmentRecord {
  taskId: Id;
  inboxFileId: Id;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  /** Absolute task-local input path after the attachment is staged in Guest. */
  guestPath: string | null;
  createdAt: IsoTimestamp;
}

export interface TaskArtifactRecord {
  id: Id;
  projectId: Id;
  taskId: Id;
  name: string;
  relativePath: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: IsoTimestamp;
  verifiedAt: IsoTimestamp | null;
}

export interface ProjectBindingView {
  binding: ProjectVmBindingRecord;
  vm: VmInstanceRecord;
  sharedProjects: VmProjectReference[];
  sharedActiveTaskCount: number;
  /** Workers of this project currently attached to this VM. */
  activeWorkers: VmActiveWorkerView[];
  /** Active tasks of this project on this VM, including waiting states. */
  queueDepth: number;
}

export interface ProjectView {
  project: ProjectRecord;
  bindings: ProjectBindingView[];
  conversationCount: number;
  activeTaskCount: number;
  activeWorkerCount: number;
}

export interface ProjectDetail extends ProjectView {
  conversations: ConversationRecord[];
  activities: ProjectActivityRecord[];
  artifacts: TaskArtifactRecord[];
}

export interface ProjectCreateRequest {
  name: string;
  description?: string;
  workspaceConfig?: ProjectWorkspaceConfig;
  agentConfig?: ProjectAgentConfig;
}

export interface ProjectUpdateRequest {
  name?: string;
  description?: string;
  workspaceConfig?: ProjectWorkspaceConfig;
  agentConfig?: ProjectAgentConfig;
}

export interface ProjectBindingRequest {
  vmId: Id;
  /** Optional: omitted or blank creates an isolated per-project directory on the target. */
  guestWorkspacePath?: string;
  isPrimary?: boolean;
}

export interface ProjectBindingUpdateRequest {
  guestWorkspacePath?: string;
  isPrimary?: boolean;
}

export interface TaskCreateRequest {
  projectId: Id;
  vmId: Id;
  originConversationId?: Id;
  objective: string;
  priority?: number;
  parentTaskId?: Id | null;
  dependsOn?: Id[];
  /** Up to eight Inbox files from the same project. */
  attachmentIds?: Id[];
}

export interface TaskCreateResult {
  task: TaskRecord;
  created: boolean;
}

export interface TaskBoardItem extends TaskRecord {
  dependencyIds: Id[];
  /** One-based position among runnable queued tasks on this VM; null otherwise. */
  queuePosition: number | null;
  /** Power state of the task's target VM at snapshot time. */
  vmPowerState: VmPowerState;
  /** Guest OS of the task's target VM at snapshot time. */
  vmOsFamily: OsFamily;
}

export interface TaskBoardSnapshot {
  tasks: TaskBoardItem[];
  projects: ProjectRecord[];
  vms: VmInstanceRecord[];
  workers: WorkerRecord[];
  /**
   * Conversation id to title for the workers in this snapshot, so every page
   * can name a Worker session the same way. Optional for older control planes.
   */
  conversationTitles?: Record<Id, string>;
  /** Filled by the HTTP board route so all pages share one resource read model. */
  resources?: ResourceReport;
  snapshotAt: IsoTimestamp;
  eventCursor: number;
}

export interface TaskDetail {
  task: TaskBoardItem;
  dependencies: TaskRecord[];
  events: TaskEventRecord[];
  attachments: TaskAttachmentRecord[];
  artifacts: TaskArtifactRecord[];
  /** True when older events exist beyond the returned page. */
  eventsTruncated: boolean;
  /**
   * Offset for the next older events page (`eventOffset` query parameter);
   * null when the returned page already reaches the oldest event.
   */
  eventsNextOffset: number | null;
}

export interface TaskArtifactInput {
  relativePath: string;
  sha256: string;
  sizeBytes?: number;
  name?: string;
  mediaType?: string;
}

export interface TaskCompletionInput {
  summary: string;
  result?: unknown;
  artifacts?: TaskArtifactInput[];
}

export interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
}

export interface WorkspaceDirectoryBrowseRequest {
  path?: string;
  includeHidden?: boolean;
}

export interface WorkspaceDirectoryBrowseResult {
  targetId: Id;
  targetKind: "vm" | "ssh";
  path: string;
  parent: string | null;
  homePath: string | null;
  defaultPath: string;
  selectionRoot: string | null;
  writable: boolean | null;
  canSelect: boolean;
  selectDisabledReason: string | null;
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
  /** False on older Guest Worker runtimes without the optional workspace_fs feature. */
  browseSupported: boolean;
  message?: string | null;
}

export interface WorkspaceDirectoryCreateRequest {
  parentPath: string;
  name: string;
}

export interface WorkspaceDirectoryCreateResult {
  path: string;
  created: boolean;
  writable: boolean | null;
}

export interface WorkspaceDirectoryPrepareRequest {
  path: string;
  create?: boolean;
}

export interface WorkspaceDirectoryPrepareResult {
  path: string;
  writable: boolean | null;
  created: boolean;
}

export interface ProjectLocalFileEntry {
  name: string;
  sizeBytes: number;
  modifiedAt: IsoTimestamp;
}

export interface ProjectLocalFilesResponse {
  directory: string | null;
  exists: boolean;
  files: ProjectLocalFileEntry[];
}

export interface ImportProjectLocalFilesRequest {
  names: string[];
}

export interface ImportProjectLocalFilesResult {
  imported: InboxFileRecord[];
  failures: Array<{ name: string; message: string }>;
}

export interface SaveProjectDeliverablesRequest {
  items: Array<{ taskId: Id; artifactId: Id }>;
  overwrite?: boolean;
}

export interface SaveProjectDeliverablesResult {
  directory: string;
  saved: Array<{
    taskId: Id;
    artifactId: Id;
    fileName: string;
    path: string;
    sizeBytes: number;
    sha256: string;
    overwritten: boolean;
  }>;
  conflicts: Array<{ taskId: Id; artifactId: Id; fileName: string; path: string }>;
  failures: Array<{ taskId: Id; artifactId: Id; message: string }>;
}
