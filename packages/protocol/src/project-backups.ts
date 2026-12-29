// Project-level workspace backups independent from whole-VM snapshots.

import type { Id, IsoTimestamp } from "./common";
import type { VmProjectReference } from "./vm-lifecycle";

/* Phase 9: project-level workspace backups independent from whole-VM snapshots. */
export type ProjectBackupStatus = "creating" | "available" | "failed" | "restoring" | "restored";
export type ProjectBackupBindingStatus = "pending" | "available" | "failed" | "restored";

export interface ProjectBackupBindingRecord {
  id: Id;
  backupId: Id;
  bindingId: Id;
  vmId: Id;
  vmName: string;
  guestWorkspacePath: string;
  sizeBytes: number | null;
  fileCount: number | null;
  sha256: string | null;
  status: ProjectBackupBindingStatus;
  errorMessage: string | null;
}

export interface ProjectBackupArtifactRef {
  artifactId: Id;
  taskId: Id;
  name: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
}

export interface ProjectBackupRecord {
  id: Id;
  projectId: Id;
  label: string;
  status: ProjectBackupStatus;
  bindings: ProjectBackupBindingRecord[];
  artifactSnapshot: ProjectBackupArtifactRef[];
  createdAt: IsoTimestamp;
  completedAt: IsoTimestamp | null;
  restoredAt: IsoTimestamp | null;
  errorMessage: string | null;
}

export interface ProjectBackupConflict {
  bindingId: Id;
  vmId: Id;
  vmName: string;
  reason:
    | "binding_missing"
    | "workspace_path_changed"
    | "shared_workspace_path"
    | "vm_not_running"
    | "active_tasks"
    | "lease_active"
    | "missing_file";
  message: string;
  affectedProjects: VmProjectReference[];
}

export interface ProjectBackupImpact {
  backup: ProjectBackupRecord;
  blocked: boolean;
  conflicts: ProjectBackupConflict[];
  /** Other projects sharing the affected VMs; their directories are not restored. */
  otherProjects: VmProjectReference[];
  warning: string;
}

export interface CreateProjectBackupRequest {
  label?: string;
}

export interface RestoreProjectBackupRequest {
  confirm: boolean;
}

export interface ProjectBackupVerifyBinding {
  bindingId: Id;
  vmId: Id;
  exists: boolean;
  sha256Matches: boolean;
  sizeMatches: boolean;
}

export interface ProjectBackupVerifyArtifact {
  artifactId: Id;
  relativePath: string;
  exists: boolean;
  sha256Matches: boolean;
  sizeMatches: boolean;
}

export interface ProjectBackupVerifyResult {
  backupId: Id;
  ok: boolean;
  bindings: ProjectBackupVerifyBinding[];
  artifacts: ProjectBackupVerifyArtifact[];
  checkedAt: IsoTimestamp;
}
