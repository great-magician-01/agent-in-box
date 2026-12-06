import {
  type ResourceBlockedStart,
  type ResourcePolicy,
  type ResourcePressure,
  type ResourceReport,
  type VmPowerState,
  type VmResourceAllocation,
} from "@agent-in-box/protocol";
export const SUSPEND_BLOCKING_WORKER_STATUSES = [
  "starting",
  "running",
  "idle",
  "archiving",
  "restoring",
] as const;

export interface ResourceVmRow {
  id: string;
  name: string;
  power_state: string;
  memory_bytes: number;
  created_at: string;
  last_started_at: string | null;
}

export interface ResourceTaskCounts {
  vmId: string;
  activeTaskCount: number;
  queuedTaskCount: number;
  waitingVmTaskCount: number;
  waitingResourceTaskCount: number;
}

export interface ResourceWorkerCounts {
  vmId: string;
  activeWorkerCount: number;
}

export interface BuildResourceReportInput {
  now: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  policy: ResourcePolicy;
  vms: readonly ResourceVmRow[];
  tasks: readonly ResourceTaskCounts[];
  workers: readonly ResourceWorkerCounts[];
}

export function effectiveBudgetBytes(policy: ResourcePolicy, totalMemoryBytes: number): number {
  if (policy.softMemoryBudgetBytes > 0) {
    return totalMemoryBytes > 0
      ? Math.min(policy.softMemoryBudgetBytes, totalMemoryBytes)
      : policy.softMemoryBudgetBytes;
  }
  return Math.max(0, totalMemoryBytes - policy.hostReserveBytes);
}

export function isVmPowerStartable(powerState: string): boolean {
  return powerState === "stopped" || powerState === "suspended";
}

export function buildResourceReport(input: BuildResourceReportInput): ResourceReport {
  const budgetBytes = effectiveBudgetBytes(input.policy, input.totalMemoryBytes);
  const taskCounts = new Map(input.tasks.map((row) => [row.vmId, row]));
  const workerCounts = new Map(input.workers.map((row) => [row.vmId, row]));

  const allocations: VmResourceAllocation[] = input.vms.map((vm) => {
    const tasks = taskCounts.get(vm.id);
    return {
      vmId: vm.id,
      vmName: vm.name,
      powerState: vm.power_state as VmPowerState,
      memoryBytes: vm.memory_bytes,
      activeTaskCount: tasks?.activeTaskCount ?? 0,
      queuedTaskCount: tasks?.queuedTaskCount ?? 0,
      activeWorkerCount: workerCounts.get(vm.id)?.activeWorkerCount ?? 0,
    };
  });

  const allocatedMemoryBytes = input.vms
    .filter((vm) => vm.power_state === "running" || vm.power_state === "starting")
    .reduce((total, vm) => total + vm.memory_bytes, 0);
  const remainingBudgetBytes = Math.max(0, budgetBytes - allocatedMemoryBytes);
  const blockedAutoStarts: ResourceBlockedStart[] = [];

  if (input.policy.autoStartPolicy === "when_needed") {
    for (const vm of input.vms) {
      if (!isVmPowerStartable(vm.power_state)) continue;
      const tasks = taskCounts.get(vm.id);
      const waiting = (tasks?.waitingVmTaskCount ?? 0) + (tasks?.waitingResourceTaskCount ?? 0);
      if (waiting === 0) continue;
      const decision = autoStartDecision({
        requiredBytes: vm.memory_bytes,
        allocatedBytes: allocatedMemoryBytes,
        budgetBytes,
        freeMemoryBytes: input.freeMemoryBytes,
        hostReserveBytes: input.policy.hostReserveBytes,
      });
      if (!decision.canStart) {
        blockedAutoStarts.push({
          vmId: vm.id,
          vmName: vm.name,
          requiredBytes: vm.memory_bytes,
          allocatedBytes: allocatedMemoryBytes,
          budgetBytes,
          reason: decision.reason ?? "宿主资源不足",
        });
      }
    }
  }

  const pressure = resourcePressure({
    allocatedMemoryBytes,
    budgetBytes,
    freeMemoryBytes: input.freeMemoryBytes,
    hostReserveBytes: input.policy.hostReserveBytes,
  });

  return {
    capturedAt: input.now,
    totalMemoryBytes: input.totalMemoryBytes,
    freeMemoryBytes: input.freeMemoryBytes,
    hostReserveBytes: input.policy.hostReserveBytes,
    softMemoryBudgetBytes: input.policy.softMemoryBudgetBytes,
    effectiveBudgetBytes: budgetBytes,
    allocatedMemoryBytes,
    remainingBudgetBytes,
    pressure,
    runningVmCount: input.vms.filter((vm) => vm.power_state === "running").length,
    suspendedVmCount: input.vms.filter((vm) => vm.power_state === "suspended").length,
    totalVmCount: input.vms.length,
    waitingResourceTaskCount: input.tasks.reduce(
      (total, row) => total + row.waitingResourceTaskCount,
      0,
    ),
    waitingVmTaskCount: input.tasks.reduce((total, row) => total + row.waitingVmTaskCount, 0),
    queuedTaskCount: input.tasks.reduce((total, row) => total + row.queuedTaskCount, 0),
    blockedAutoStarts,
    autoStartPolicy: input.policy.autoStartPolicy,
    idleSuspendEnabled: input.policy.idleSuspendEnabled,
    idleSuspendTimeoutMs: input.policy.idleSuspendTimeoutMs,
    allocations,
  };
}

export interface AutoStartDecision {
  canStart: boolean;
  reason: string | null;
}

export function autoStartDecision(input: {
  requiredBytes: number;
  allocatedBytes: number;
  budgetBytes: number;
  freeMemoryBytes: number;
  hostReserveBytes: number;
}): AutoStartDecision {
  const remaining = input.budgetBytes - input.allocatedBytes;
  if (input.requiredBytes > remaining) {
    return {
      canStart: false,
      reason: `Soft Memory Budget 不足：需要 ${formatBytes(input.requiredBytes)}，预算剩余 ${formatBytes(
        Math.max(0, remaining),
      )}`,
    };
  }
  const hostAvailable = input.freeMemoryBytes - input.hostReserveBytes;
  if (input.requiredBytes > hostAvailable) {
    return {
      canStart: false,
      reason: `宿主可用内存低于 Host Reserve 要求：可用 ${formatBytes(
        Math.max(0, hostAvailable),
      )}，需要 ${formatBytes(input.requiredBytes)}`,
    };
  }
  return { canStart: true, reason: null };
}

function resourcePressure(input: {
  allocatedMemoryBytes: number;
  budgetBytes: number;
  freeMemoryBytes: number;
  hostReserveBytes: number;
}): ResourcePressure {
  if (input.budgetBytes > 0) {
    const ratio = input.allocatedMemoryBytes / input.budgetBytes;
    if (ratio >= 0.9) return "critical";
    if (ratio >= 0.75) return "warning";
  }
  if (input.freeMemoryBytes > 0 && input.freeMemoryBytes <= input.hostReserveBytes) {
    return "critical";
  }
  if (
    input.freeMemoryBytes > 0 &&
    input.freeMemoryBytes <= input.hostReserveBytes + 512 * 1024 * 1024
  ) {
    return "warning";
  }
  return "ok";
}

export interface IdleSuspendDecision {
  eligible: boolean;
  eligibleAt: string;
  blockers: string[];
}

export function idleSuspendDecision(input: {
  now: Date;
  idleSince: Date;
  policy: ResourcePolicy;
  blockers: readonly string[];
}): IdleSuspendDecision {
  const eligibleAt = new Date(input.idleSince.getTime() + input.policy.idleSuspendTimeoutMs);
  return {
    eligible:
      input.policy.idleSuspendEnabled &&
      input.blockers.length === 0 &&
      input.now.getTime() >= eligibleAt.getTime(),
    eligibleAt: eligibleAt.toISOString(),
    blockers: [...input.blockers],
  };
}

export function isWorkerAttached(status: string): boolean {
  return status !== "archived" && status !== "failed";
}

export function isSuspendBlockingWorkerStatus(status: string): boolean {
  return (SUSPEND_BLOCKING_WORKER_STATUSES as readonly string[]).includes(status);
}

export function maxIsoTimestamp(values: readonly (string | null | undefined)[]): string | null {
  let winner: string | null = null;
  for (const value of values) {
    if (!value) continue;
    if (winner === null || value > winner) winner = value;
  }
  return winner;
}

function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${Math.round(gib * 10) / 10} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}
