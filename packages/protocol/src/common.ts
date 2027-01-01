// Shared wire primitives: identifiers, timestamps, status unions, pagination and type guards.

export const IDEMPOTENCY_KEY_HEADER = "x-idempotency-key" as const;

export type Id = string;
export type IsoTimestamp = string;

export type OsFamily = "linux" | "windows";
export const OS_FAMILIES = ["linux", "windows"] as const;

/** "desktop" ships a graphical session; "server" is a headless guest without Computer Use. */
export const VM_EDITIONS = ["desktop", "server"] as const;
export type VmEdition = (typeof VM_EDITIONS)[number];
export function isVmEdition(value: unknown): value is VmEdition {
  return typeof value === "string" && (VM_EDITIONS as readonly string[]).includes(value);
}

export type ImageStatus =
  "not_downloaded" | "downloading" | "verifying" | "available" | "cancelled" | "failed";

export const VM_POWER_STATES = [
  "stopped",
  "starting",
  "running",
  "stopping",
  "suspended",
  "error",
] as const;
export type VmPowerState = (typeof VM_POWER_STATES)[number];

export const GUEST_HEALTH_STATES = [
  "unknown",
  "starting",
  "healthy",
  "degraded",
  "unreachable",
] as const;
export type GuestHealthState = (typeof GUEST_HEALTH_STATES)[number];

export const TASK_STATUSES = [
  "created",
  "waiting_resources",
  "waiting_vm",
  "queued",
  "running",
  "waiting_approval",
  "waiting_human",
  "blocked",
  "disconnected",
  "awaiting_acceptance",
  "completed",
  "failed",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const ACTIVE_TASK_STATUSES = [
  "created",
  "waiting_resources",
  "waiting_vm",
  "queued",
  "running",
  "waiting_approval",
  "waiting_human",
  "blocked",
  "disconnected",
  "awaiting_acceptance",
] as const satisfies readonly TaskStatus[];

export const WORKER_STATUSES = [
  "starting",
  "running",
  "idle",
  "archiving",
  "archived",
  "restoring",
  "failed",
] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

export type ConversationKind = "router" | "project";

export const MAX_PAGE_SIZE = 200;
export const DEFAULT_PAGE_SIZE = 50;

export interface PageRequest {
  cursor: string | null;
  limit: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function normalizePageRequest(input?: {
  cursor?: string | null;
  limit?: number;
}): PageRequest {
  const rawLimit = input?.limit;
  const limit =
    rawLimit === undefined || !Number.isFinite(rawLimit)
      ? DEFAULT_PAGE_SIZE
      : Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(rawLimit)));

  return {
    cursor: input?.cursor?.trim() || null,
    limit,
  };
}

export type TaskStreamState = "live" | "reconnecting";

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isWorkerStatus(value: unknown): value is WorkerStatus {
  return typeof value === "string" && (WORKER_STATUSES as readonly string[]).includes(value);
}

export function isVmPowerState(value: unknown): value is VmPowerState {
  return typeof value === "string" && (VM_POWER_STATES as readonly string[]).includes(value);
}
