// Host inspection, resource policy and host-wide settings primitives.

import type { Id, IsoTimestamp, VmPowerState } from "./common";

/* ------------------------------------------------------------------------- */
/* Phase 2: host inspection, storage, onboarding and the Electron bridge.     */
/* ------------------------------------------------------------------------- */

export type HostCheckStatus = "ok" | "warning" | "error" | "unknown";

export interface HostCheck {
  id: string;
  status: HostCheckStatus;
  message: string;
  details?: Record<string, string>;
}

export interface HostInspectionReport {
  platform: string;
  release: string;
  architecture: string;
  supported: boolean;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  dataRoot: string;
  freeDiskBytes: number;
  ready: boolean;
  recommendedProvider: "qemu-whpx" | "qemu-kvm" | "hyperv" | null;
  checks: HostCheck[];
  inspectedAt: IsoTimestamp;
}

export type AutoStartPolicy = "manual" | "when_needed";

export interface ResourcePolicy {
  /** Memory the host scheduler must keep available for the operating system. */
  hostReserveBytes: number;
  /**
   * Soft memory budget for running VMs. Zero derives the budget from total
   * memory minus the host reserve. Manual starts may exceed the budget.
   */
  softMemoryBudgetBytes: number;
  autoStartPolicy: AutoStartPolicy;
  /** Suspends a running VM after the idle timeout when no task or Worker needs it. */
  idleSuspendEnabled: boolean;
  idleSuspendTimeoutMs: number;
}

export type ResourcePressure = "ok" | "warning" | "critical";

export interface VmResourceAllocation {
  vmId: Id;
  vmName: string;
  powerState: VmPowerState;
  memoryBytes: number;
  activeTaskCount: number;
  queuedTaskCount: number;
  activeWorkerCount: number;
}

export interface ResourceBlockedStart {
  vmId: Id;
  vmName: string;
  requiredBytes: number;
  allocatedBytes: number;
  budgetBytes: number;
  reason: string;
}

/** Host-wide read model rebuilt from the database and live host memory counters. */
export interface ResourceReport {
  capturedAt: IsoTimestamp;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  hostReserveBytes: number;
  softMemoryBudgetBytes: number;
  effectiveBudgetBytes: number;
  allocatedMemoryBytes: number;
  remainingBudgetBytes: number;
  pressure: ResourcePressure;
  runningVmCount: number;
  suspendedVmCount: number;
  totalVmCount: number;
  waitingResourceTaskCount: number;
  waitingVmTaskCount: number;
  queuedTaskCount: number;
  blockedAutoStarts: ResourceBlockedStart[];
  autoStartPolicy: AutoStartPolicy;
  idleSuspendEnabled: boolean;
  idleSuspendTimeoutMs: number;
  allocations: VmResourceAllocation[];
}

export interface ResourceReconcileResult {
  report: ResourceReport;
  startedVmIds: Id[];
  resumedVmIds: Id[];
  suspendedVmIds: Id[];
  waitingTaskIds: Id[];
}

export interface SecuritySettings {
  requireApprovalForSensitiveActions: boolean;
}

/**
 * Idle Worker archiving. The policy is a host-wide setting; a Worker is only
 * archived after the idle timeout and only when no execution blocker exists.
 */
export interface WorkerLifecyclePolicy {
  autoArchiveEnabled: boolean;
  idleTimeoutMs: number;
}
