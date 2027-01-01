import type {
  ResourcePolicy,
  RouterAutonomyPolicy,
  SecuritySettings,
  WorkerLifecyclePolicy,
} from "@agent-in-box/protocol";

export const GIB = 1024 * 1024 * 1024;

export const MIN_HOST_RESERVE_BYTES = 512 * 1024 * 1024;
export const MIN_SOFT_MEMORY_BUDGET_BYTES = GIB;
export const MIN_VM_IDLE_SUSPEND_TIMEOUT_MS = 5 * 60_000;
export const MAX_VM_IDLE_SUSPEND_TIMEOUT_MS = 24 * 60 * 60_000;
export const DEFAULT_VM_IDLE_SUSPEND_TIMEOUT_MS = 60 * 60_000;

export function defaultResourcePolicy(totalMemoryBytes: number): ResourcePolicy {
  const quarter = Math.floor(totalMemoryBytes / 4);
  const reserve = Math.min(4 * GIB, Math.max(GIB, quarter));
  return {
    hostReserveBytes: totalMemoryBytes > 0 ? Math.min(reserve, totalMemoryBytes) : reserve,
    softMemoryBudgetBytes: 0,
    autoStartPolicy: "manual",
    idleSuspendEnabled: false,
    idleSuspendTimeoutMs: DEFAULT_VM_IDLE_SUSPEND_TIMEOUT_MS,
  };
}

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  requireApprovalForSensitiveActions: true,
};

export const MIN_WORKER_IDLE_TIMEOUT_MS = 60_000;
export const MAX_WORKER_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;

export const DEFAULT_WORKER_LIFECYCLE_POLICY: WorkerLifecyclePolicy = {
  autoArchiveEnabled: true,
  idleTimeoutMs: 30 * 60_000,
};

export const MIN_ROUTER_AUTONOMY_TURNS_PER_HOUR = 1;
export const MAX_ROUTER_AUTONOMY_TURNS_PER_HOUR = 60;
export const MIN_ROUTER_AUTONOMY_NO_OPS = 1;
export const MAX_ROUTER_AUTONOMY_NO_OPS = 10;
export const MIN_ROUTER_AUTONOMY_INTERVAL_MS = 5_000;
export const MAX_ROUTER_AUTONOMY_INTERVAL_MS = 3_600_000;

/**
 * Optional proactive exploration / background autonomy stays opt-in (off by
 * default) because the user has not authorized open-ended exploration.
 * Mandatory responsibility for dispatched tasks (completion, failure,
 * blockage and acceptance) is enforced independently of this switch in
 * RouterAutonomyService and remains enabled by default within budget.
 */
export const DEFAULT_ROUTER_AUTONOMY_POLICY: RouterAutonomyPolicy = {
  enabled: false,
  maxTurnsPerHour: 6,
  maxConsecutiveNoOps: 2,
  minIntervalMs: 30_000,
};
