// Target memory admission: refuse to start an agent when the target cannot fit
// the profile's estimated footprint above the configured reserve.

import { PersistenceError } from "../../persistence/errors";
import type { WorkerRuntimeContext } from "./types";

/** Non-zero fallback footprint (1 GiB) used when a profile has no estimate or 0. */
export const DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES = 1024 ** 3;

export interface TargetMemoryAdmissionInput {
  availableBytes: number | null;
  reserveBytes: number;
  /** Estimated footprint in bytes; 0 disables the check (callers use effectiveMemoryEstimateBytes). */
  estimateBytes: number;
}

export interface TargetMemoryAdmission {
  allowed: boolean;
  reason: string | null;
}

/** Shape of WorkerSessionSpec.memoryAdmission sent to every Worker session. */
export interface WorkerMemoryAdmissionSpec {
  estimateBytes: number;
  reserveBytes: number;
}

/**
 * Resolves the footprint used for admission and sent to the target. An unset or
 * non-positive profile estimate means "unmeasured", never "uses no memory", so
 * it falls back to a non-zero default shared by create, resume and routing.
 */
export function effectiveMemoryEstimateBytes(
  profile?: { memoryEstimateBytes?: number | null | undefined } | null | undefined,
): number {
  const estimate = profile?.memoryEstimateBytes;
  if (typeof estimate === "number" && Number.isFinite(estimate) && estimate > 0) {
    return Math.max(1, Math.round(estimate));
  }
  return DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES;
}

export function normalizeMemoryReserveBytes(value: unknown): number {
  const reserve = Number(value ?? 0);
  return Number.isFinite(reserve) && reserve > 0 ? Math.floor(reserve) : 0;
}

export function normalizeAvailableMemoryBytes(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export function admitTargetMemory(input: TargetMemoryAdmissionInput): TargetMemoryAdmission {
  // 0 disables the primitive; host create/resume/routing pass effectiveMemoryEstimateBytes.
  if (input.estimateBytes <= 0) return { allowed: true, reason: null };
  // Without telemetry the check is skipped instead of guessing availability.
  if (input.availableBytes === null) return { allowed: true, reason: null };
  const usableBytes = input.availableBytes - input.reserveBytes;
  if (usableBytes >= input.estimateBytes) return { allowed: true, reason: null };
  return {
    allowed: false,
    reason: `目标可用内存不足：可用 ${formatGiB(input.availableBytes)}，预留 ${formatGiB(input.reserveBytes)}，需要 ${formatGiB(input.estimateBytes)}`,
  };
}

/** Reads target available memory from SSH targetResources or Guest heartbeat. */
export async function readTargetAvailableMemoryBytes(
  ctx: Pick<WorkerRuntimeContext, "guest" | "sshTargets" | "logger">,
  vmId: string,
  isSsh: boolean,
): Promise<number | null> {
  try {
    if (isSsh) {
      if (!ctx.sshTargets?.targetResources) return null;
      const resources = await ctx.sshTargets.targetResources(vmId);
      return normalizeAvailableMemoryBytes(resources?.memoryAvailableBytes);
    }
    const heartbeat = await ctx.guest.heartbeat(vmId);
    const memory = heartbeat.memory;
    // The Guest Agent always serializes a memory block; "unavailable" means
    // collection failed, which is no telemetry rather than zero free memory.
    if (!memory || memory.source === "unavailable" || memory.totalBytes <= 0) return null;
    return normalizeAvailableMemoryBytes(memory.availableBytes);
  } catch (error) {
    // Telemetry failures mean "no telemetry"; they must never block admission.
    const reason = error instanceof Error ? error.message : String(error);
    ctx.logger.warn(`读取目标内存遥测失败：${reason}`);
    return null;
  }
}

/**
 * Shared host preflight for create and resume. Always returns the effective
 * { estimateBytes, reserveBytes } pair so the session spec hands the exact same
 * policy numbers to the target runtime.
 */
export async function admitWorkerTargetMemory(
  ctx: Pick<WorkerRuntimeContext, "db" | "guest" | "sshTargets" | "logger">,
  input: {
    vmId: string;
    isSsh: boolean;
    profile?: { memoryEstimateBytes?: number | null | undefined } | null | undefined;
  },
): Promise<WorkerMemoryAdmissionSpec> {
  const estimateBytes = effectiveMemoryEstimateBytes(input.profile);
  const reserveRow = await ctx.db
    .selectFrom("vm_instances")
    .select(["memory_reserve_bytes"])
    .where("id", "=", input.vmId)
    .executeTakeFirst();
  const reserveBytes = normalizeMemoryReserveBytes(reserveRow?.memory_reserve_bytes);
  const admission = admitTargetMemory({
    availableBytes: await readTargetAvailableMemoryBytes(ctx, input.vmId, input.isSsh),
    reserveBytes,
    estimateBytes,
  });
  if (!admission.allowed) {
    throw new PersistenceError(
      "conflict",
      admission.reason ?? "目标可用内存不足，无法启动该 Worker",
    );
  }
  return { estimateBytes, reserveBytes };
}
