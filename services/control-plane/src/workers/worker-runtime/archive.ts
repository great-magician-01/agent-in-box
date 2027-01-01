import {
  isTaskStatus,
  type GuestHealthState,
  type VmPowerState,
  type WorkerArchiveArtifactRef,
  type WorkerArchiveSource,
  type WorkerModelSwitchRequest,
  type WorkerRecord,
  type WorkerRestorePoint,
  type WorkerView,
} from "@agent-in-box/protocol";
import { PI_SESSION_FORMAT_VERSION } from "@agent-in-box/agent-runtime";
import { PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import { combineWorkerArchiveSummary } from "../worker-runtime.policy";
import { createWorker } from "./create";
import { errorMessage, requireVm, requireWorker, stopWorkerTimerIfIdle, view } from "./shared";
import { assertWorkerModelForVm } from "./vm-capabilities";
import type { WorkerRuntimeContext } from "./types";

export async function archiveWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  options: { source?: WorkerArchiveSource; reason?: string; signal?: AbortSignal } = {},
): Promise<WorkerView> {
  options.signal?.throwIfAborted();
  const worker = await requireWorker(ctx, workerId);
  const active = ctx.state.active.get(workerId);
  if (!active) throw new PersistenceError("conflict", "Worker 会话未连接，无法安全归档");
  if (active.taskId) throw new PersistenceError("conflict", "Worker 仍有运行任务，不能归档");
  if (active.leaseId) {
    throw new PersistenceError("conflict", "Worker 仍持有 Execution Lease，不能归档");
  }
  if (active.contextInjection) {
    throw new PersistenceError("conflict", "Worker 正在注入恢复上下文，不能归档");
  }
  const blockers = await ctx.registry.archiveBlockers(workerId);
  if (blockers.blocked) {
    throw new PersistenceError("conflict", `Worker 归档被阻止：${blockers.reasons.join("；")}`);
  }
  const binding = await ctx.db
    .selectFrom("project_vm_bindings")
    .select(["guest_workspace_path"])
    .where("project_id", "=", worker.projectId)
    .where("vm_id", "=", worker.vmId)
    .executeTakeFirst();
  const restorePoint = await buildRestorePoint(ctx, worker, binding?.guest_workspace_path ?? null);
  const artifacts = await collectArtifacts(ctx, workerId);
  const latest = ctx.state.active.get(workerId);
  if (!latest || latest.taskId || latest.leaseId) {
    throw new PersistenceError("conflict", "Worker 正在开始执行任务，不能归档");
  }
  if (!(await ctx.workers.markArchivingIfIdle(workerId))) {
    throw new PersistenceError("conflict", "Worker 已认领任务，不能归档");
  }
  let archived: { archiveRef: string; summary: string };
  try {
    archived = await active.connection.archive(active.sessionId);
  } catch (error) {
    await ctx.workers.updateRuntime(workerId, { status: "idle", currentTaskId: null });
    throw new PersistenceError(
      "unavailable",
      `Worker 会话归档失败，未修改归档状态：${errorMessage(error)}`,
    );
  }
  // The Guest session is already stopped. Detach this exact generation before
  // any further await so aborts, slow summaries and SSE EOF cannot leave a
  // stale active entry or allow an old subscription to affect a later resume.
  active.unsubscribe();
  if (ctx.state.active.get(workerId) === active) {
    ctx.state.active.delete(workerId);
    ctx.state.lastTouchAt.delete(workerId);
    stopWorkerTimerIfIdle(ctx);
  }
  let updated: WorkerRecord | undefined;
  try {
    const summary = await combineArchiveSummary(ctx, worker, archived.summary, restorePoint);
    await Promise.all([
      ctx.tokens.revoke(active.tokenId, "worker_archived"),
      ...(active.cuaTokenId ? [ctx.cuaTokens.revoke(active.cuaTokenId, "worker_archived")] : []),
      ctx.development?.revokeWorker(workerId) ?? Promise.resolve(),
    ]);
    if (active.leaseId) await ctx.leases.release(worker.vmId, active.leaseId);
    options.signal?.throwIfAborted();
    const archive = await ctx.archives.create({
      workerId,
      projectId: worker.projectId,
      vmId: worker.vmId,
      conversationId: worker.conversationId,
      archiveRef: archived.archiveRef,
      engineType: worker.engineType,
      engineVersion: worker.engineVersion,
      sessionVersion: worker.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
      summary,
      restorePoint,
      artifacts,
      source: options.source ?? "manual",
    });
    updated = await ctx.workers.updateRuntime(workerId, {
      status: "archived",
      currentTaskId: null,
      agentSessionRef: archived.archiveRef,
      archiveSummary: summary,
      lastHeartbeatAt: null,
      brokerTokenId: null,
    });
    await ctx.db
      .updateTable("workers")
      .set({ archived_at: nowIso() })
      .where("id", "=", workerId)
      .execute();
    await ctx.outbox.append(
      "worker.archived",
      {
        workerId,
        summaryRef: archived.archiveRef,
        archiveId: archive.id,
        source: archive.source,
      },
      nowIso(),
    );
  } catch (error) {
    // The Guest session is already stopped. Persist an explicit failure instead
    // of leaving the Worker stuck in "archiving" with no live session.
    await ctx.workers.updateRuntime(workerId, {
      status: "failed",
      currentTaskId: null,
      lastErrorCode: "worker_archive_persist_failed",
      lastErrorMessage: errorMessage(error),
    });
    throw new PersistenceError(
      "unavailable",
      `Worker 已停止但归档记录写入失败：${errorMessage(error)}`,
    );
  }
  // updateRuntime was read before archived_at was written, so re-read the row
  // to return the same archive state a subsequent GET would report.
  const final = (await ctx.workers.getWorker(workerId)) ?? updated ?? worker;
  return view(ctx, final);
}

export async function switchWorkerModel(
  ctx: WorkerRuntimeContext,
  workerId: string,
  input: WorkerModelSwitchRequest,
): Promise<WorkerView> {
  const worker = await requireWorker(ctx, workerId);
  if (worker.status !== "idle") {
    throw new PersistenceError("conflict", "只有空闲 Worker 可以切换模型");
  }
  const active = ctx.state.active.get(workerId);
  if (!active) throw new PersistenceError("conflict", "Worker 会话未连接");
  if (
    typeof input?.providerId !== "string" ||
    !input.providerId.trim() ||
    typeof input.model !== "string" ||
    !input.model.trim()
  ) {
    throw new PersistenceError("validation_failed", "切换模型必须指定 Provider 和模型");
  }
  // Validate the target before archiving so an invalid selection cannot stop
  // the current Worker.
  const model = await ctx.providers.resolve(input.providerId.trim(), input.model.trim(), "worker");
  const vm = await requireVm(ctx, worker.vmId);
  if (vm.targetKind !== "ssh") assertWorkerModelForVm(vm.edition, model);
  await archiveWorker(ctx, workerId, { source: "manual", reason: "model_switch" });
  try {
    return await createWorker(ctx, {
      projectId: worker.projectId,
      vmId: worker.vmId,
      conversationId: worker.conversationId,
      providerId: model.provider.id,
      model: model.model.id,
      forceNew: true,
      // Keep the original Agent profile (engine, tool policy and profile
      // identity); explicit providerId/model override the profile's model.
      ...(worker.agentProfileId ? { agentProfileId: worker.agentProfileId } : {}),
    });
  } catch (error) {
    throw new PersistenceError(
      "unavailable",
      `旧 Worker 已归档，但新模型会话启动失败：${errorMessage(error)}`,
    );
  }
}

async function buildRestorePoint(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  workspacePath: string | null,
): Promise<WorkerRestorePoint | null> {
  const [vm, tasks, lastMessage] = await Promise.all([
    ctx.db
      .selectFrom("vm_instances")
      .select(["power_state", "guest_health"])
      .where("id", "=", worker.vmId)
      .executeTakeFirst(),
    ctx.db
      .selectFrom("tasks")
      .select(["id", "status"])
      .where("assigned_worker_id", "=", worker.id)
      .orderBy("updated_at", "desc")
      .limit(100)
      .execute(),
    ctx.db
      .selectFrom("conversation_messages")
      .select("created_at")
      .where("worker_id", "=", worker.id)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (!vm) return null;
  const latest = tasks[0];
  return {
    vmPowerState: vm.power_state as VmPowerState,
    guestHealth: vm.guest_health as GuestHealthState,
    workspacePath: workspacePath ?? "",
    taskIds: tasks.map((task) => task.id),
    taskCount: tasks.length,
    latestTaskStatus: latest && isTaskStatus(latest.status) ? latest.status : null,
    lastMessageAt: lastMessage?.created_at ?? null,
    capturedAt: nowIso(),
  };
}

async function collectArtifacts(
  ctx: WorkerRuntimeContext,
  workerId: string,
): Promise<WorkerArchiveArtifactRef[]> {
  const rows = await ctx.db
    .selectFrom("task_artifacts")
    .innerJoin("tasks", "tasks.id", "task_artifacts.task_id")
    .select([
      "task_artifacts.task_id as task_id",
      "task_artifacts.name as name",
      "task_artifacts.relative_path as relative_path",
      "task_artifacts.sha256 as sha256",
      "task_artifacts.size_bytes as size_bytes",
    ])
    .where("tasks.assigned_worker_id", "=", workerId)
    .orderBy("task_artifacts.created_at", "desc")
    .limit(100)
    .execute();
  return rows.map((row) => ({
    taskId: row.task_id,
    name: row.name,
    relativePath: row.relative_path,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
  }));
}

async function combineArchiveSummary(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  guestSummary: string,
  restorePoint: WorkerRestorePoint | null,
): Promise<string> {
  const [messages, tasks] = await Promise.all([
    ctx.db
      .selectFrom("conversation_messages")
      .select(["role", "content"])
      .where("worker_id", "=", worker.id)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(12)
      .execute(),
    ctx.db
      .selectFrom("tasks")
      .select(["objective", "status", "latest_summary"])
      .where("assigned_worker_id", "=", worker.id)
      .orderBy("updated_at", "desc")
      .limit(5)
      .execute(),
  ]);
  return combineWorkerArchiveSummary({ guestSummary, restorePoint, messages, tasks });
}

export async function autoArchiveIdle(ctx: WorkerRuntimeContext): Promise<void> {
  const now = ctx.now().getTime();
  if (now - ctx.state.lastIdleCheckAt < ctx.idleCheckIntervalMs) return;
  ctx.state.lastIdleCheckAt = now;
  const policy = ctx.lifecyclePolicyOverride ?? (await ctx.settings.workerLifecyclePolicy());
  if (!policy.autoArchiveEnabled) return;
  const workers = await ctx.workers.listForTick(500);
  for (const worker of workers) {
    if (worker.status !== "idle") continue;
    const active = ctx.state.active.get(worker.id);
    if (!active || active.taskId || active.leaseId || active.contextInjection) continue;
    const lastActive = Date.parse(worker.lastActiveAt);
    if (!Number.isFinite(lastActive) || now - lastActive < policy.idleTimeoutMs) continue;
    try {
      await archiveWorker(ctx, worker.id, { source: "auto", reason: "idle_timeout" });
    } catch (error) {
      ctx.logger.debug(`Worker ${worker.id} was not auto-archived: ${errorMessage(error)}`);
    }
  }
}
