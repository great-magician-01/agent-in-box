import type { WorkerTurnContext } from "@agent-in-box/agent-runtime";
import type { WorkerRecord, WorkerRuntimeView, WorkerView } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import type { ActiveWorker, WorkerExecutionExpectation, WorkerRuntimeContext } from "./types";

/** Event streams refresh last_active_at at most once per interval. */
const TOUCH_INTERVAL_MS = 5000;

/** Starts the reconcile task only while at least one Worker is attached. */
export function ensureWorkerTimer(ctx: WorkerRuntimeContext): void {
  if (ctx.state.stopped || ctx.state.active.size === 0) return;
  ctx.tickTask.start();
}

/** Stops periodic DB work once the last attached Worker is gone. */
export function stopWorkerTimerIfIdle(ctx: WorkerRuntimeContext): void {
  if (ctx.state.active.size === 0) ctx.tickTask.stop();
}

export function currentTurn(active: ActiveWorker): WorkerTurnContext | null {
  if (!active.turnId || !active.taskId || active.executionAttempt === null) return null;
  return {
    turnId: active.turnId,
    taskId: active.taskId,
    executionAttempt: active.executionAttempt,
  };
}

/** Accepts a task generation only while the Worker still owns exactly it. */
export function assertExpectedExecution(
  active: { taskId: string | null; executionAttempt: number | null },
  expected?: WorkerExecutionExpectation,
): void {
  if (!expected) return;
  if (active.taskId !== expected.taskId || active.executionAttempt !== expected.executionAttempt) {
    throw new PersistenceError(
      "conflict",
      "Worker 已切换到其他任务或执行代际，拒绝把指令发送给当前回合",
    );
  }
}

export function view(ctx: WorkerRuntimeContext, worker: WorkerRecord): WorkerView {
  const active = ctx.state.active.get(worker.id);
  const runtime: WorkerRuntimeView = {
    connected: Boolean(active),
    protocolVersion: active ? "0.1.0" : null,
    engineVersion: worker.engineVersion || null,
    sessionVersion: worker.sessionVersion,
    lastError: worker.lastErrorMessage,
    restoreMode: active?.restoreMode ?? null,
    restoredAt: active?.restoredAt ?? null,
  };
  return { worker, runtime };
}

export async function requireWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
): Promise<WorkerRecord> {
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker) throw new PersistenceError("not_found", `Worker 不存在：${workerId}`);
  return worker;
}

export async function requireVm(
  ctx: WorkerRuntimeContext,
  vmId: string,
): Promise<{
  id: string;
  powerState: string;
  storageRoot: string;
  osFamily: string;
  targetKind: "vm" | "ssh";
  edition: "desktop" | "server";
}> {
  const row = await ctx.db
    .selectFrom("vm_instances")
    .select(["id", "power_state", "storage_root", "os_family", "target_kind", "edition"])
    .where("id", "=", vmId)
    .executeTakeFirst();
  if (!row) throw new PersistenceError("not_found", `VM 不存在：${vmId}`);
  return {
    id: row.id,
    powerState: row.power_state,
    storageRoot: row.storage_root,
    osFamily: row.os_family,
    targetKind: row.target_kind === "ssh" ? "ssh" : "vm",
    edition: row.edition === "server" ? "server" : "desktop",
  };
}

export async function touchWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  force = false,
): Promise<void> {
  const now = ctx.now().getTime();
  const last = ctx.state.lastTouchAt.get(workerId) ?? 0;
  if (!force && now - last < TOUCH_INTERVAL_MS) return;
  ctx.state.lastTouchAt.set(workerId, now);
  await ctx.workers.touch(workerId, new Date(now).toISOString());
}

export function brokerBaseUrl(ctx: WorkerRuntimeContext): string {
  if (ctx.brokerBaseUrlOverride) return ctx.brokerBaseUrlOverride;
  const fromEnv = process.env.AGENT_IN_BOX_MODEL_BROKER_GUEST_URL?.trim();
  if (fromEnv) return fromEnv;
  return `http://10.0.2.2:${ctx.broker.port}`;
}

export function cuaBrokerBaseUrl(ctx: WorkerRuntimeContext): string {
  if (ctx.cuaBrokerBaseUrlOverride) return ctx.cuaBrokerBaseUrlOverride;
  return ctx.cuaBrokerService.guestBaseUrl();
}

export async function bestEffort(
  ctx: WorkerRuntimeContext,
  label: string,
  operation: () => Promise<unknown>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    ctx.logger.warn(`${label} failed: ${errorMessage(error)}`);
  }
}

export async function forEachWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const lanes = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await run(items[current]!);
    }
  });
  await Promise.all(lanes);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
