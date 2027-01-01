// Memory-pressure maintenance (docs/11 §3.7 and §4):
// 1. Backfills an unmeasured agent profile's memory estimate from trusted
//    single-session RSS P95 samples, never overwriting a manual estimate.
// 2. Under target memory pressure, archives genuinely idle Workers first so
//    their guest session processes are released (resumable from the archive
//    summary). Running tasks are never interrupted, and this safety-driven
//    reclaim runs independently of `autoArchiveEnabled` / `idleTimeoutMs`.

import type { WorkerRpcMetrics } from "@agent-in-box/agent-runtime";
import type { WorkerRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import {
  DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
  normalizeMemoryReserveBytes,
  readTargetAvailableMemoryBytes,
} from "./admission";
import { archiveWorker } from "./archive";
import type { ActiveWorker, WorkerRuntimeContext } from "./types";

/** Upper bound shared with AgentProfileService validation (64 GiB). */
export const MAX_MEMORY_ESTIMATE_BYTES = 64 * 1024 ** 3;

/** Persisted sliding window size for trusted per-profile RSS samples. */
export const MAX_MEMORY_RSS_SAMPLES = 64;
/** Minimum sample count before a P95 estimate is written back to the profile. */
export const MIN_MEMORY_RSS_SAMPLES_FOR_P95 = 3;

/** Periodic RSS sampling throttle (global pass interval and per-worker spacing). */
export const MEMORY_RSS_SAMPLE_INTERVAL_MS = 30_000;
/** Periodic target memory-pressure check throttle. */
export const MEMORY_PRESSURE_CHECK_INTERVAL_MS = 15_000;
/**
 * Pressure threshold on usable memory (`available - reserve`). When the margin
 * above the target's reserve can no longer fit even one default (unmeasured)
 * agent footprint (1 GiB), the target is under memory pressure. Mirrors
 * `admitTargetMemory`'s boundary: `usable >= floor` is not pressure, `<` is.
 */
export const MEMORY_PRESSURE_USABLE_FLOOR_BYTES = DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES;
/** Gradual (ladder) release: at most this many idle Workers reclaimed per target per pass. */
export const MEMORY_PRESSURE_MAX_RECLAIM_PER_PASS = 1;
/** Per-target cooldown after a successful pressure reclaim before reclaiming more. */
export const MEMORY_PRESSURE_RECLAIM_COOLDOWN_MS = 60_000;

interface MaintenanceClocks {
  lastRssPassAt: number | undefined;
  lastPressureCheckAt: number | undefined;
}

// Module-level WeakMaps keyed by ctx keep throttle/cooldown state without adding
// fields to WorkerRuntimeState or touching its initialization sites.
const maintenanceClocksByCtx = new WeakMap<object, MaintenanceClocks>();
const lastRssSampleAtByWorker = new WeakMap<object, Map<string, number>>();
const lastReclaimAtByTarget = new WeakMap<object, Map<string, number>>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contextNowMs(ctx: WorkerRuntimeContext, explicitNowMs?: number): number {
  if (explicitNowMs !== undefined) return explicitNowMs;
  return typeof ctx.now === "function" ? ctx.now().getTime() : Date.now();
}

// ---------------------------------------------------------------------------
// Pure RSS sample / P95 helpers
// ---------------------------------------------------------------------------

/** Only positive safe integers within the service's 64 GiB bound are trusted. */
export function isValidMemoryRssSampleBytes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_MEMORY_ESTIMATE_BYTES
  );
}

/** Parses the persisted JSON sample window; corrupt/empty values become []. */
export function parseMemoryRssSamples(json: string | null | undefined): number[] {
  if (typeof json !== "string" || !json.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isValidMemoryRssSampleBytes).slice(-MAX_MEMORY_RSS_SAMPLES);
}

/** Appends a sample and keeps only the newest MAX_MEMORY_RSS_SAMPLES entries. */
export function appendMemoryRssSample(window: readonly number[], sampleBytes: number): number[] {
  return [...window, sampleBytes].slice(-MAX_MEMORY_RSS_SAMPLES);
}

/** Nearest-rank percentile: sorted[Math.max(0, ceil(p * n) - 1)]. */
export function nearestRankPercentile(values: readonly number[], percentile = 0.95): number | null {
  if (values.length === 0 || !Number.isFinite(percentile) || percentile <= 0 || percentile > 1) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1));
  return Math.round(sorted[index]!);
}

/**
 * P95 of a sample set once at least MIN_MEMORY_RSS_SAMPLES_FOR_P95 valid samples
 * exist; returns null (meaning "do not backfill the estimate yet") below that.
 */
export function computeMemoryRssP95(samples: readonly number[]): number | null {
  const valid = samples.filter(isValidMemoryRssSampleBytes);
  if (valid.length < MIN_MEMORY_RSS_SAMPLES_FOR_P95) return null;
  return nearestRankPercentile(valid, 0.95);
}

/**
 * Single-session process footprint in bytes, or null when it cannot be
 * attributed to one session or is implausible.
 *
 * Footprint definition: `processRssBytes` is the Worker RPC host process RSS
 * (`process.memoryUsage().rss`); `childRssBytes` is the summed child-process RSS
 * on Linux (and `null` on platforms without child RSS collection, where the RPC
 * process value is used alone, hence `childRssBytes ?? 0`).
 *
 * Why `sessions === 1` is mandatory: one Worker RPC process can host multiple
 * agent sessions, and `/v1/metrics` only exposes process-wide RSS (plus child
 * RSS totals). Only when the RPC process hosts exactly one session can that RSS
 * be attributed to that single session without mixing in other sessions.
 */
export function singleSessionProcessRssBytes(
  metrics:
    Pick<WorkerRpcMetrics, "processRssBytes" | "childRssBytes" | "sessions"> | null | undefined,
): number | null {
  if (!metrics || metrics.sessions !== 1) return null;
  const processRss = metrics.processRssBytes;
  const childRss = metrics.childRssBytes;
  if (typeof processRss !== "number" || !Number.isFinite(processRss) || processRss < 0) return null;
  if (
    childRss !== null &&
    (typeof childRss !== "number" || !Number.isFinite(childRss) || childRss < 0)
  ) {
    return null;
  }
  const rssBytes = processRss + (childRss ?? 0);
  return isValidMemoryRssSampleBytes(rssBytes) ? rssBytes : null;
}

// ---------------------------------------------------------------------------
// Pure target memory-pressure decision
// ---------------------------------------------------------------------------

export interface TargetMemoryPressureInput {
  availableBytes: number | null;
  reserveBytes: number;
  totalBytes?: number | null;
  /** Overrides MEMORY_PRESSURE_USABLE_FLOOR_BYTES (mainly for tests). */
  pressureFloorBytes?: number;
}

export interface TargetMemoryPressureDecision {
  pressured: boolean;
  /** availableBytes - reserveBytes, or null when telemetry is unavailable. */
  usableBytes: number | null;
  reason: string | null;
}

export function evaluateTargetMemoryPressure(
  input: TargetMemoryPressureInput,
): TargetMemoryPressureDecision {
  // Like admission: without telemetry we never guess pressure.
  if (
    input.availableBytes === null ||
    typeof input.availableBytes !== "number" ||
    !Number.isFinite(input.availableBytes) ||
    input.availableBytes < 0
  ) {
    return { pressured: false, usableBytes: null, reason: null };
  }
  const reserveBytes = normalizeMemoryReserveBytes(input.reserveBytes);
  const usableBytes = input.availableBytes - reserveBytes;
  const floorBytes =
    input.pressureFloorBytes !== undefined &&
    Number.isFinite(input.pressureFloorBytes) &&
    input.pressureFloorBytes >= 0
      ? input.pressureFloorBytes
      : MEMORY_PRESSURE_USABLE_FLOOR_BYTES;
  if (usableBytes < floorBytes) {
    return {
      pressured: true,
      usableBytes,
      reason: `目标内存压力：预留外可用余量 ${(usableBytes / 1024 ** 3).toFixed(2)} GiB 低于阈值 ${(floorBytes / 1024 ** 3).toFixed(2)} GiB`,
    };
  }
  return { pressured: false, usableBytes, reason: null };
}

// ---------------------------------------------------------------------------
// Trusted single-session RSS sampling and P95 backfill
// ---------------------------------------------------------------------------

export interface MemoryRssSampleOptions {
  /** Restricts sampling to workers passing this predicate (used for throttling). */
  shouldSampleWorker?: (worker: WorkerRecord) => boolean;
}

export interface MemoryRssSampleResult {
  /** Workers for which a new trusted RSS sample was persisted. */
  sampledWorkerIds: string[];
  /** Profile ids whose memory_estimate_bytes was backfilled/updated with P95. */
  updatedProfileIds: string[];
}

/** True when this Worker is executing a real task with a connected session. */
function isRunningTaskForSampling(
  worker: WorkerRecord,
  active: ActiveWorker | undefined,
): active is ActiveWorker {
  return Boolean(
    active &&
    worker.status === "running" &&
    !worker.archivedAt &&
    typeof active.taskId === "string" &&
    active.taskId.length > 0 &&
    typeof active.sessionId === "string" &&
    active.sessionId.length > 0 &&
    active.connection &&
    typeof active.connection.metrics === "function",
  );
}

/**
 * Collects at most one trusted RSS sample per eligible Worker and persists it in
 * a transaction. The transaction re-reads `memory_estimate_manual` so a manual
 * edit that landed after sampling started is never overwritten.
 */
export async function recordMemoryRssSamples(
  ctx: WorkerRuntimeContext,
  options: MemoryRssSampleOptions = {},
): Promise<MemoryRssSampleResult> {
  const result: MemoryRssSampleResult = { sampledWorkerIds: [], updatedProfileIds: [] };
  const workers = await ctx.workers.listForTick(500);
  const candidates = workers.filter((worker) => {
    if (!worker.agentProfileId) return false;
    if (!isRunningTaskForSampling(worker, ctx.state.active.get(worker.id))) return false;
    return options.shouldSampleWorker ? options.shouldSampleWorker(worker) : true;
  });
  if (candidates.length === 0) return result;

  const profileIds = [...new Set(candidates.map((worker) => worker.agentProfileId!))];
  const profileRows = await ctx.db
    .selectFrom("agent_profiles")
    .select(["id", "engine_type", "memory_estimate_manual"])
    .where("id", "in", profileIds)
    .execute();
  const profileById = new Map(profileRows.map((row) => [row.id, row]));

  // Skip manual profiles and engine-mismatched profiles BEFORE calling metrics().
  const eligible = candidates.filter((worker) => {
    const row = profileById.get(worker.agentProfileId!);
    return Boolean(
      row && row.engine_type === worker.engineType && Number(row.memory_estimate_manual) === 0,
    );
  });

  for (const worker of eligible) {
    const profileId = worker.agentProfileId!;
    const activeAtStart = ctx.state.active.get(worker.id);
    if (!isRunningTaskForSampling(worker, activeAtStart)) continue;
    const connection = activeAtStart.connection;
    const metricsFn = connection.metrics;
    if (!metricsFn) continue;

    let metrics: WorkerRpcMetrics;
    try {
      metrics = await metricsFn.call(connection);
    } catch (error) {
      ctx.logger.debug(
        `Worker ${worker.id} 读取内存 metrics 失败，跳过本次采样：${errorMessage(error)}`,
      );
      continue;
    }

    // Reject samples if the attachment/task changed while metrics() was in flight.
    const current = ctx.state.active.get(worker.id);
    if (
      current !== activeAtStart ||
      current.taskId !== activeAtStart.taskId ||
      current.sessionId !== activeAtStart.sessionId
    ) {
      continue;
    }

    const rssBytes = singleSessionProcessRssBytes(metrics);
    if (rssBytes === null) continue;

    const appended = await ctx.db.transaction().execute(async (trx) => {
      const fresh = await trx
        .selectFrom("agent_profiles")
        .select(["memory_estimate_manual", "memory_rss_samples_json"])
        .where("id", "=", profileId)
        .executeTakeFirst();
      // Atomic guard against manual input written concurrently with sampling.
      if (!fresh || Number(fresh.memory_estimate_manual) !== 0) {
        return { appended: false, updatedEstimate: false };
      }

      const nextWindow = appendMemoryRssSample(
        parseMemoryRssSamples(fresh.memory_rss_samples_json),
        rssBytes,
      );
      const p95 = computeMemoryRssP95(nextWindow);
      const patch: {
        memory_rss_samples_json: string;
        memory_estimate_bytes?: number;
        updated_at?: string;
      } = { memory_rss_samples_json: JSON.stringify(nextWindow) };
      if (p95 !== null) {
        // Replaces both an initial 0 ("unmeasured") and any earlier measured P95;
        // manual estimates never reach here because manual flag is 0.
        patch.memory_estimate_bytes = p95;
        patch.updated_at = nowIso();
      }
      await trx
        .updateTable("agent_profiles")
        .set(patch)
        .where("id", "=", profileId)
        .executeTakeFirst();
      return { appended: true, updatedEstimate: p95 !== null };
    });

    if (appended.appended) result.sampledWorkerIds.push(worker.id);
    if (appended.updatedEstimate) result.updatedProfileIds.push(profileId);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Memory-pressure reclaim of idle Workers
// ---------------------------------------------------------------------------

export interface MemoryPressureReclaimOptions {
  nowMs?: number;
  /** Bypasses per-target reclaim cooldown (used by tests/manual diagnostics). */
  ignoreCooldown?: boolean;
  /** Overrides MEMORY_PRESSURE_MAX_RECLAIM_PER_PASS. */
  maxPerTarget?: number;
}

export interface MemoryPressureReclaimResult {
  /** Targets that had at least one idle reclaim candidate and passed pre-filters. */
  checkedTargetIds: string[];
  /** Targets that were actually under memory pressure this pass. */
  pressuredTargetIds: string[];
  reclaimedWorkerIds: string[];
}

/**
 * Idle-session eligibility for memory-pressure reclaim. Never targets running
 * tasks, leased sessions, context injection, aborting sessions, or offline
 * Workers/capabilities. `archiveWorker` re-checks blockers atomically afterwards.
 */
export function isMemoryPressureReclaimCandidate(
  worker: WorkerRecord,
  active: ActiveWorker | undefined,
): active is ActiveWorker {
  return Boolean(
    active &&
    worker.status === "idle" &&
    !worker.archivedAt &&
    !worker.currentTaskId &&
    !active.taskId &&
    !active.turnId &&
    !active.leaseId &&
    !active.contextInjection &&
    !active.aborting &&
    !active.offline &&
    !worker.capabilitySet.includes("offline"),
  );
}

/**
 * Runs one memory-pressure check and reclaim pass across targets that currently
 * have at least one eligible idle Worker. Independent of `autoArchiveEnabled` and
 * `idleTimeoutMs`: any genuinely idle session can be archived immediately, never
 * a running task.
 */
export async function reclaimMemoryPressureIdleWorkers(
  ctx: WorkerRuntimeContext,
  options: MemoryPressureReclaimOptions = {},
): Promise<MemoryPressureReclaimResult> {
  const result: MemoryPressureReclaimResult = {
    checkedTargetIds: [],
    pressuredTargetIds: [],
    reclaimedWorkerIds: [],
  };
  const nowMs = contextNowMs(ctx, options.nowMs);
  const maxPerTarget = Math.max(
    1,
    Math.floor(options.maxPerTarget ?? MEMORY_PRESSURE_MAX_RECLAIM_PER_PASS),
  );

  const workers = await ctx.workers.listForTick(500);
  const idleByTarget = new Map<string, WorkerRecord[]>();
  for (const worker of workers) {
    if (ctx.state.busyWorkers.has(worker.id)) continue;
    if (!isMemoryPressureReclaimCandidate(worker, ctx.state.active.get(worker.id))) continue;
    const list = idleByTarget.get(worker.vmId) ?? [];
    list.push(worker);
    idleByTarget.set(worker.vmId, list);
  }
  // No idle candidates anywhere: do not even poll target telemetry.
  if (idleByTarget.size === 0) return result;

  const vmRows = await ctx.db
    .selectFrom("vm_instances")
    .select(["id", "target_kind", "memory_reserve_bytes", "power_state"])
    .where("id", "in", [...idleByTarget.keys()])
    .execute();

  let cooldowns = lastReclaimAtByTarget.get(ctx);
  if (!cooldowns) {
    cooldowns = new Map<string, number>();
    lastReclaimAtByTarget.set(ctx, cooldowns);
  }

  for (const vm of vmRows) {
    const candidates = idleByTarget.get(vm.id);
    if (!candidates || candidates.length === 0) continue;
    const isSsh = vm.target_kind === "ssh";
    if (!isSsh && vm.power_state !== "running") continue;

    const lastReclaimAt = cooldowns.get(vm.id);
    if (
      options.ignoreCooldown !== true &&
      lastReclaimAt !== undefined &&
      nowMs - lastReclaimAt < MEMORY_PRESSURE_RECLAIM_COOLDOWN_MS
    ) {
      continue;
    }

    result.checkedTargetIds.push(vm.id);
    const availableBytes = await readTargetAvailableMemoryBytes(ctx, vm.id, isSsh);
    const decision = evaluateTargetMemoryPressure({
      availableBytes,
      reserveBytes: normalizeMemoryReserveBytes(vm.memory_reserve_bytes),
    });
    if (!decision.pressured) continue;

    result.pressuredTargetIds.push(vm.id);
    // Oldest-idle-first ordering, deterministic tie-break by Worker id.
    const ordered = [...candidates].sort((left, right) => {
      const leftAt = Date.parse(left.lastActiveAt);
      const rightAt = Date.parse(right.lastActiveAt);
      const leftTime = Number.isFinite(leftAt) ? leftAt : 0;
      const rightTime = Number.isFinite(rightAt) ? rightAt : 0;
      return leftTime !== rightTime ? leftTime - rightTime : left.id.localeCompare(right.id);
    });

    let reclaimedHere = 0;
    for (const candidate of ordered) {
      if (reclaimedHere >= maxPerTarget) break;
      const liveWorker = await ctx.workers.getWorker(candidate.id);
      const liveActive = ctx.state.active.get(candidate.id);
      if (!liveWorker || ctx.state.busyWorkers.has(candidate.id)) continue;
      if (!isMemoryPressureReclaimCandidate(liveWorker, liveActive)) continue;

      try {
        await archiveWorker(ctx, candidate.id, {
          source: "auto",
          reason: "memory_pressure",
        });
        reclaimedHere += 1;
        result.reclaimedWorkerIds.push(candidate.id);
      } catch (error) {
        if (error instanceof PersistenceError) {
          ctx.logger.debug(`内存压力回收跳过 Worker ${candidate.id}：${error.message}`);
          // conflict means a concurrent claim/lease/state transition won the race;
          // stop touching this target for the remainder of this pass.
          if (error.code === "conflict") break;
          continue;
        }
        ctx.logger.warn(`内存压力回收 Worker ${candidate.id} 失败：${errorMessage(error)}`);
        break;
      }
    }

    if (reclaimedHere > 0) cooldowns.set(vm.id, nowMs);
  }

  return result;
}

/**
 * Entry point called from WorkerRuntimeService.tick(). Self-throttled, never
 * throws, and safe on lightweight test contexts.
 */
export async function runMemoryPressureMaintenance(ctx: WorkerRuntimeContext): Promise<void> {
  try {
    const nowMs = contextNowMs(ctx);
    const clocks = maintenanceClocksByCtx.get(ctx);
    if (!clocks) {
      // Warm-up on the first tick: anchor throttle timestamps without acting so
      // startup reconcile settles before the first RSS sample or reclaim pass.
      maintenanceClocksByCtx.set(ctx, { lastRssPassAt: nowMs, lastPressureCheckAt: nowMs });
      return;
    }

    if (
      clocks.lastRssPassAt === undefined ||
      nowMs - clocks.lastRssPassAt >= MEMORY_RSS_SAMPLE_INTERVAL_MS
    ) {
      clocks.lastRssPassAt = nowMs;
      try {
        let lastByWorker = lastRssSampleAtByWorker.get(ctx);
        if (!lastByWorker) {
          lastByWorker = new Map<string, number>();
          lastRssSampleAtByWorker.set(ctx, lastByWorker);
        }
        const sampleClock = lastByWorker;
        const sampled = await recordMemoryRssSamples(ctx, {
          shouldSampleWorker: (worker) => {
            const last = sampleClock.get(worker.id);
            return last === undefined || nowMs - last >= MEMORY_RSS_SAMPLE_INTERVAL_MS;
          },
        });
        for (const workerId of sampled.sampledWorkerIds) {
          sampleClock.set(workerId, nowMs);
        }
      } catch (error) {
        ctx.logger.warn(`内存 RSS 采样失败：${errorMessage(error)}`);
      }
    }

    if (
      clocks.lastPressureCheckAt === undefined ||
      nowMs - clocks.lastPressureCheckAt >= MEMORY_PRESSURE_CHECK_INTERVAL_MS
    ) {
      clocks.lastPressureCheckAt = nowMs;
      try {
        await reclaimMemoryPressureIdleWorkers(ctx, { nowMs });
      } catch (error) {
        ctx.logger.warn(`内存压力回收检查失败：${errorMessage(error)}`);
      }
    }
  } catch (error) {
    try {
      ctx.logger.warn(`内存维护入口异常：${errorMessage(error)}`);
    } catch {
      // Never propagate out of the periodic maintenance hook.
    }
  }
}
