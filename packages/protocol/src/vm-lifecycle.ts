// Host VM provider contract, image catalogs, VM views and snapshots.

import type {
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
import type { ImageRecord, VmInstanceRecord } from "./records";
import type { SshTargetInfo } from "./ssh";
import type { AutoStartPolicy } from "./host";

/**
 * Host-side VM provider contract. Every implementation must enforce the same
 * power/health semantics and must never accept model-generated commands.
 */
export type VirtualizationSupport = "available" | "unavailable" | "unknown";

export interface HostInspection {
  providerId: string;
  platform: string;
  virtualization: VirtualizationSupport;
  details: Record<string, string>;
}

export interface VmCreateSpec {
  name: string;
  imageId: Id;
  osFamily: OsFamily;
  cpuCount: number;
  memoryBytes: number;
  diskBytes: number;
  storageRoot: string;
}

export interface VmRuntimeState {
  vmId: Id;
  powerState: VmPowerState;
  guestHealth: GuestHealthState;
  providerVmId: string | null;
}

export interface VmProvider {
  readonly providerId: string;
  inspectHost(): Promise<HostInspection>;
  createVm(spec: VmCreateSpec): Promise<VmRuntimeState>;
  startVm(vmId: Id): Promise<VmRuntimeState>;
  stopVm(vmId: Id, mode: "graceful" | "force"): Promise<VmRuntimeState>;
  suspendVm(vmId: Id): Promise<VmRuntimeState>;
  resumeVm(vmId: Id): Promise<VmRuntimeState>;
  deleteVm(vmId: Id): Promise<void>;
  createSnapshot(vmId: Id): Promise<{ snapshotId: string }>;
  restoreSnapshot(vmId: Id, snapshotId: string): Promise<VmRuntimeState>;
  getVmState(vmId: Id): Promise<VmRuntimeState>;
  attachConsole(vmId: Id): Promise<{ consoleUrl: string }>;
}

/* ------------------------------------------------------------------------- */
/* Phase 3: immutable image catalogs and supervised Linux VM lifecycle.       */
/* ------------------------------------------------------------------------- */

export interface ImageArtifactManifest {
  url: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
}

export interface ImageManifestEntry extends ImageArtifactManifest {
  id: Id;
  name: string;
  osFamily: OsFamily;
  osVersion: string;
  architecture: "amd64" | "arm64";
  version: string;
  seed?: ImageArtifactManifest;
  /** Built-in cloud-init provisioning profile; never inferred from model input. */
  provisioning?: string;
}

export interface ImageManifest {
  schemaVersion: 1;
  allowedHosts: string[];
  images: ImageManifestEntry[];
}

export interface ImageCatalog {
  source: string;
  allowedHosts: string[];
  items: ImageRecord[];
}

export interface ImageDownloadEvent {
  imageId: Id;
  status: ImageStatus;
  downloadedBytes: number;
  totalBytes: number;
  errorCode: string | null;
  errorMessage: string | null;
  occurredAt: IsoTimestamp;
}

export interface SupervisorVmState {
  id: Id;
  powerState: VmPowerState;
  pid: number;
  qmpPort: number;
  sshHostPort: number;
  guestHostPort: number;
  workerHostPort: number;
  consoleUrl: string;
  diskPath: string;
  guestHealth: GuestHealthState;
  lastError: string;
  updatedAt: IsoTimestamp;
  /**
   * True when the supervisor could not refresh this VM within its budget and
   * returned the last persisted state instead. Callers must not treat a stale
   * entry as a fresh observation (for example by persisting it as an error).
   */
  stale?: boolean;
}

export interface VmCreateRequest {
  name: string;
  imageId: Id;
  cpuCount: number;
  memoryGb: number;
  diskGb: number;
  /**
   * Optional Linux NoCloud or controlled Windows provisioning artifact.
   * It is never generated from model input.
   */
  seedImagePath?: string;
  /**
   * "auto" enables the image's built-in cloud-init provisioning profile.
   * "none" forces a plain image even when the profile is advertised.
   */
  provisioning?: "auto" | "none";
  /**
   * "desktop" (default) creates a graphical VM; "server" creates a headless
   * VM without Computer Use and provisions from the linux-server-worker image.
   */
  edition?: VmEdition;
}

export interface VmProjectReference {
  id: Id;
  name: string;
  isPrimary: boolean;
  archivedAt: IsoTimestamp | null;
}

export interface VmTaskReference {
  id: Id;
  objective: string;
  status: TaskStatus;
}

export interface VmQueueItem {
  taskId: Id;
  projectId: Id;
  projectName: string;
  objective: string;
  status: TaskStatus;
  priority: number;
  /** One-based position among runnable queued tasks; null for non-queued states. */
  queuePosition: number | null;
  createdAt: IsoTimestamp;
}

export interface VmActiveWorkerView {
  workerId: Id;
  projectId: Id;
  projectName: string;
  status: WorkerStatus;
  currentTaskId: Id | null;
  lastActiveAt: IsoTimestamp;
}

export interface VmSharingView {
  shared: boolean;
  projectCount: number;
  projects: VmProjectReference[];
  warning: string | null;
}

export interface VmSchedulingView {
  autoStartPolicy: AutoStartPolicy;
  canAutoStart: boolean;
  blockedReason: string | null;
  idleSuspendEnabled: boolean;
  idleSuspendEligibleAt: IsoTimestamp | null;
  idleSuspendBlockers: string[];
  warnings: string[];
}

export interface VmInstanceView {
  vm: VmInstanceRecord;
  runtime: SupervisorVmState | null;
  /** Populated when vm.targetKind === "ssh"; runtime (VNC/QEMU) stays null. */
  ssh?: SshTargetInfo | null;
  diskUsageBytes: number;
  boundProjects: VmProjectReference[];
  currentTask: VmTaskReference | null;
  queue: VmQueueItem[];
  activeWorkers: VmActiveWorkerView[];
  sharing: VmSharingView;
  scheduling: VmSchedulingView;
}

export interface SupervisorAvailability {
  available: boolean;
  message: string | null;
}

export interface VmListResponse {
  items: VmInstanceView[];
  supervisor: SupervisorAvailability;
}

export interface VmConsole {
  vmId: Id;
  consoleUrl: string;
  message: string;
}

/* Phase 9: whole-VM snapshots with explicit shared-VM impact. */
export type VmSnapshotStatus = "creating" | "available" | "failed";

export interface VmSnapshotRecord {
  id: Id;
  vmId: Id;
  tag: string;
  label: string;
  status: VmSnapshotStatus;
  /** Projects bound to the VM when the snapshot was taken. */
  affectedProjects: VmProjectReference[];
  sizeBytes: number | null;
  errorMessage: string | null;
  createdAt: IsoTimestamp;
  restoredAt: IsoTimestamp | null;
}

export interface VmSnapshotProjectImpact extends VmProjectReference {
  activeTaskCount: number;
  lastActivityAt: IsoTimestamp | null;
}

export interface VmSnapshotConflict {
  reason: "vm_not_stopped" | "active_tasks" | "execution_lease";
  message: string;
}

export interface VmSnapshotImpact {
  snapshot: VmSnapshotRecord;
  vmId: Id;
  vmName: string;
  vmPowerState: VmPowerState;
  affectedProjects: VmSnapshotProjectImpact[];
  /** Projects bound now but not when the snapshot was created, or vice versa. */
  bindingSetChanged: boolean;
  activeTaskCount: number;
  requiresConfirmation: boolean;
  warning: string;
  blocked: boolean;
  conflicts: VmSnapshotConflict[];
}

export interface CreateVmSnapshotRequest {
  label?: string;
}

export interface RestoreVmSnapshotRequest {
  confirmSharedImpact?: boolean;
}
