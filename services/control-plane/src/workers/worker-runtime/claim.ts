import { randomUUID } from "node:crypto";
import type { TaskRecord, WorkerRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import { autoArchiveIdle } from "./archive";
import { abortTurn, failWorker } from "./lifecycle";
import { ensureUserMessage, markInputs } from "./messages";
import { errorMessage, forEachWithConcurrency } from "./shared";
import type { ActiveWorker, WorkerRuntimeContext } from "./types";
import type { StagedTaskAttachments } from "../../tasks/task-file.service";

/** Parallel Workers serviced per tick; a slow Guest RPC must not stall the rest. */
const WORKER_TICK_CONCURRENCY = 8;
/** Mirrors the Pi engine limit for Worker image inputs. */
const MAX_WORKER_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function scheduleTick(ctx: WorkerRuntimeContext): void {
  if (ctx.state.stopped || ctx.state.active.size === 0) return;
  setTimeout(() => void tick(ctx), 0).unref();
}

export async function tick(ctx: WorkerRuntimeContext): Promise<void> {
  // Without an attached session reconcile/claim/auto-archive are all no-ops;
  // skip the listForTick() query entirely (also covers direct tick() calls).
  if (ctx.state.ticking || ctx.state.stopped || ctx.state.active.size === 0) return;
  ctx.state.ticking = true;
  try {
    const workers = await ctx.workers.listForTick(500);
    const vmIds = [...new Set(workers.map((worker) => worker.vmId))];
    const vmRows = vmIds.length
      ? await ctx.db
          .selectFrom("vm_instances")
          .select(["id", "power_state"])
          .where("id", "in", vmIds)
          .execute()
      : [];
    const vmPowerById = new Map(vmRows.map((vm) => [vm.id, vm.power_state]));
    // Bounded concurrency instead of a serial loop: one Guest RPC that blocks
    // for 15s no longer delays token/lease renewal for every other Worker.
    // per-worker calls stay serialized through busyWorkers.
    await forEachWithConcurrency(workers, WORKER_TICK_CONCURRENCY, async (worker) => {
      const active = ctx.state.active.get(worker.id);
      if (!active) return;
      try {
        await withWorkerGuard(ctx, worker.id, () =>
          reconcileActive(ctx, worker, active, vmPowerById),
        );
      } catch (error) {
        ctx.logger.warn(`Worker ${worker.id} reconcile failed: ${errorMessage(error)}`);
      }
    });
    const isClaimCandidate = (worker: WorkerRecord): boolean => {
      const active = ctx.state.active.get(worker.id);
      return Boolean(
        worker.status === "idle" &&
        active &&
        !active.taskId &&
        !active.turnId &&
        !active.contextInjection,
      );
    };
    const claimCandidates = workers.filter(isClaimCandidate);
    const queuedVmIds = await listQueuedVmIds(
      ctx,
      claimCandidates.map((worker) => worker.vmId),
    );
    await forEachWithConcurrency(claimCandidates, WORKER_TICK_CONCURRENCY, async (worker) => {
      if (!isClaimCandidate(worker)) return;
      try {
        await withWorkerGuard(ctx, worker.id, () =>
          claimAndRun(ctx, worker, vmPowerById, queuedVmIds),
        );
      } catch (error) {
        ctx.logger.warn(`Worker ${worker.id} claim failed: ${errorMessage(error)}`);
      }
    });
    await autoArchiveIdle(ctx);
  } catch (error) {
    ctx.logger.error(`Worker tick failed: ${errorMessage(error)}`);
  } finally {
    ctx.state.ticking = false;
  }
}

/** Runs an operation only when nothing else is touching the same Worker row. */
async function withWorkerGuard(
  ctx: WorkerRuntimeContext,
  workerId: string,
  operation: () => Promise<void>,
): Promise<void> {
  if (ctx.state.busyWorkers.has(workerId)) return;
  ctx.state.busyWorkers.add(workerId);
  try {
    await operation();
  } finally {
    ctx.state.busyWorkers.delete(workerId);
  }
}

/** Claims at most one task for one Worker; used by prompt() instead of a tick. */
export async function claimWorkerOnce(ctx: WorkerRuntimeContext, workerId: string): Promise<void> {
  if (ctx.state.stopped) return;
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker || worker.status !== "idle") return;
  const active = ctx.state.active.get(workerId);
  if (!active || active.taskId || active.turnId || active.contextInjection) return;
  try {
    await withWorkerGuard(ctx, workerId, () => claimAndRun(ctx, worker));
  } catch (error) {
    ctx.logger.warn(`Worker ${workerId} claim failed: ${errorMessage(error)}`);
  }
}

async function reconcileActive(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  active: ActiveWorker,
  vmPowerById?: ReadonlyMap<string, string>,
): Promise<void> {
  const now = Date.now();
  if (active.taskId) {
    const task = await ctx.tasks.get(active.taskId);
    if (task && ["running", "waiting_approval"].includes(task.status)) {
      const expired = await ctx.cua.expireIfNeeded(task.id);
      if (expired) {
        await abortTurn(
          ctx,
          worker,
          active,
          "cua_execution_timeout",
          "任务超过最大执行时间，Worker 已停止工具执行",
          true,
        );
        return;
      }
      active.completedTaskAt = null;
    } else if (task?.status === "completed") {
      // The completion verifier already closed the task. Let Pi settle
      // normally; only force it down if the turn hangs after completion.
      active.completedTaskAt ??= now;
      if (now - active.completedTaskAt > 60_000) {
        await abortTurn(ctx, worker, active, "task_completed", "任务已完成，Worker 回合结束", true);
        return;
      }
    } else if (task?.status === "waiting_human") {
      // The verification request already persisted the task state. Stop the
      // Worker turn and release its lease so a human can take over the VM.
      await abortTurn(
        ctx,
        worker,
        active,
        "waiting_human",
        "任务等待人工处理，Worker 已停止桌面操作",
        true,
      );
      return;
    } else {
      const reason =
        task?.status === "cancelled"
          ? "任务已取消，Worker 已停止工具执行"
          : "任务已离开运行状态，Worker 已停止";
      await abortTurn(ctx, worker, active, "task_cancelled", reason, true);
      return;
    }
  }
  const vmPowerState = vmPowerById
    ? vmPowerById.get(worker.vmId)
    : (
        await ctx.db
          .selectFrom("vm_instances")
          .select("power_state")
          .where("id", "=", worker.vmId)
          .executeTakeFirst()
      )?.power_state;
  if (vmPowerState !== "running") {
    await failWorker(
      ctx,
      worker.id,
      active,
      "worker_vm_stopped",
      worker.capabilitySet.includes("remote_workspace")
        ? "SSH 远程目标连接已断开；任务已 Blocked 且不会自动重放，重新连接后可重试或恢复 Worker"
        : "目标 VM 已停止；任务已 Blocked，启动 VM 后可重新排队并重新观察",
      "block",
    );
    return;
  }
  // Token and Execution Lease renewal must not be gated by the RPC heartbeat.
  // Tool events also refresh lastHeartbeatAt, so a busy Worker can stream
  // events continuously while the 30s lease would otherwise expire and every
  // vm_* call would fail with lease_conflict.
  if (!active.aborting && now - active.lastRenewAt >= 30_000) {
    try {
      await Promise.all([ctx.tokens.renew(active.tokenId), ctx.cuaTokens.renew(active.cuaTokenId)]);
      active.lastRenewAt = now;
    } catch (error) {
      ctx.logger.warn(`Worker ${worker.id} broker token renewal failed: ${errorMessage(error)}`);
    }
  }
  if (active.leaseId && now - active.lastLeaseRenewAt >= 10_000) {
    try {
      await ctx.leases.renew(active.leaseId, 30_000);
      active.lastLeaseRenewAt = now;
    } catch (error) {
      ctx.logger.warn(`Worker ${worker.id} execution lease renewal failed: ${errorMessage(error)}`);
    }
  }
  if (now - active.lastHeartbeatAt >= ctx.heartbeatIntervalMs) {
    try {
      await active.connection.session(active.sessionId);
      active.heartbeatFailures = 0;
      active.lastHeartbeatAt = now;
      await ctx.workers.updateHeartbeat(worker.id, nowIso());
    } catch (error) {
      active.heartbeatFailures += 1;
      if (active.heartbeatFailures >= ctx.heartbeatFailureThreshold) {
        await failWorker(ctx, worker.id, active, "worker_rpc_disconnected", errorMessage(error));
      }
    }
  }
}

async function claimAndRun(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  vmPowerById?: ReadonlyMap<string, string>,
  queuedVmIds?: ReadonlySet<string>,
): Promise<void> {
  if (worker.status !== "idle") return;
  const vmPowerState = vmPowerById
    ? vmPowerById.get(worker.vmId)
    : (
        await ctx.db
          .selectFrom("vm_instances")
          .select("power_state")
          .where("id", "=", worker.vmId)
          .executeTakeFirst()
      )?.power_state;
  if (vmPowerState !== "running") return;
  // Read-only queue gate: an idle Worker on an empty queue used to rewrite its
  // own row (running → idle) every 750ms tick. A batch snapshot is only an
  // advisory gate; claimNext still performs the authoritative transaction.
  const hasQueuedTask = queuedVmIds
    ? queuedVmIds.has(worker.vmId)
    : await hasQueuedTaskForVm(ctx, worker.vmId);
  if (!hasQueuedTask) return;
  // Claim the Worker row before claiming a task. Archive transitions from
  // idle to archiving with the same precondition, so exactly one wins.
  if (!(await ctx.workers.claimIdle(worker.id))) return;
  let claimed: TaskRecord | null;
  try {
    claimed = await ctx.tasks.claimNext(worker.vmId, worker.id);
  } catch (error) {
    await ctx.workers.releaseClaim(worker.id);
    throw error;
  }
  if (!claimed) {
    await ctx.workers.releaseClaim(worker.id);
    return;
  }
  const active = ctx.state.active.get(worker.id);
  if (!active) {
    await ctx.tasks.fail(claimed.id, "worker_not_connected", "任务认领后 Worker 会话不存在");
    await ctx.workers.releaseClaim(worker.id);
    return;
  }
  if (active.finishing) {
    // A previous turn is still tearing down; starting a new prompt now would
    // interleave two turns on the same session.
    await ctx.tasks.fail(
      claimed.id,
      "worker_finishing",
      "Worker 正在结束上一回合，任务未启动；请重试",
    );
    await ctx.workers.releaseClaim(worker.id);
    return;
  }
  try {
    const lease = await ctx.leases.acquire({
      vmId: worker.vmId,
      owner: "worker",
      taskId: claimed.id,
    });
    if (active.finishing) {
      await ctx.leases.release(worker.vmId, lease.id).catch(() => undefined);
      await ctx.tasks.fail(
        claimed.id,
        "worker_finishing",
        "Worker 正在结束上一回合，任务未启动；请重试",
      );
      await ctx.workers.releaseClaim(worker.id);
      return;
    }
    const executionAttempt = claimed.attemptCount;
    const turnId = randomUUID();
    active.leaseId = lease.id;
    active.taskId = claimed.id;
    active.executionAttempt = executionAttempt;
    active.turnId = turnId;
    active.aborting = false;
    active.textBuffer = "";
    active.completedTaskAt = null;
    active.lastLeaseRenewAt = Date.now();
    await Promise.all([
      ctx.tokens.bindTask(active.tokenId, claimed.id, executionAttempt),
      ctx.cuaTokens.bindTask(active.cuaTokenId, claimed.id, executionAttempt),
    ]);
    const isRemoteWorker = worker.capabilitySet.includes("remote_workspace");
    const remoteCfg = isRemoteWorker
      ? await ctx.db
          .selectFrom("ssh_target_configs")
          .select("max_duration_ms")
          .where("vm_id", "=", worker.vmId)
          .executeTakeFirst()
      : undefined;
    await ctx.cua.startExecution(
      {
        taskId: claimed.id,
        workerId: worker.id,
        vmId: worker.vmId,
        executionAttempt,
      },
      isRemoteWorker
        ? { maxDurationMs: remoteCfg?.max_duration_ms ?? 1_800_000, requiresObservation: false }
        : {},
    );
    await ctx.workers.updateRuntime(worker.id, {
      status: "running",
      currentTaskId: claimed.id,
      currentExecutionAttempt: executionAttempt,
      lastHeartbeatAt: nowIso(),
    });
    await ensureUserMessage(ctx, worker, claimed.id);
    await ctx.tasks.recordWorkerEvent(claimed.id, "worker.turn_started", {
      workerId: worker.id,
      turnId,
      executionAttempt,
    });
    const staged = ctx.taskFiles ? await ctx.taskFiles.stageAttachments(claimed.id) : null;
    if (staged && staged.attachments.length > 0) {
      await ctx.tasks.recordWorkerEvent(claimed.id, "task.attachments_staged", {
        attachments: staged.attachments.map((file) => ({
          inboxFileId: file.inboxFileId,
          guestPath: file.guestPath,
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
        })),
      });
    }
    // Pi rejects image inputs above 20 MiB and would fail the whole turn.
    // Larger image files are still staged as regular Guest files listed in
    // the prompt; only images within the engine limit become image inputs.
    const imageAttachments = (staged?.attachments ?? [])
      .filter(
        (file) =>
          file.sizeBytes <= MAX_WORKER_IMAGE_ATTACHMENT_BYTES &&
          /\.(?:png|jpe?g|webp)$/i.test(file.guestPath ?? ""),
      )
      .map((file) => file.guestPath)
      .filter((value): value is string => value !== null);
    let allowImageInputs = !isRemoteWorker;
    if (isRemoteWorker && worker.providerId && worker.modelId) {
      try {
        const resolvedModel = await ctx.providers.resolve(worker.providerId, worker.modelId);
        allowImageInputs = (resolvedModel.model.input ?? []).includes("image");
      } catch {
        allowImageInputs = false;
      }
    }
    const promptImages = allowImageInputs ? imageAttachments : [];
    await active.connection.prompt(active.sessionId, {
      text: await claimPrompt(ctx, claimed, staged, isRemoteWorker),
      ...(promptImages.length > 0 ? { attachments: promptImages } : {}),
      turn: { turnId, taskId: claimed.id, executionAttempt },
    });
  } catch (error) {
    if (error instanceof PersistenceError && error.code === "lease_conflict") {
      if (active.leaseId) await ctx.leases.release(worker.vmId, active.leaseId);
      active.leaseId = null;
      active.taskId = null;
      active.executionAttempt = null;
      active.turnId = null;
      await ctx.tasks.releaseClaim(claimed.id, worker.id);
      await ctx.workers.releaseClaim(worker.id);
      return;
    }
    // Prompt acceptance is unknown after a transport failure. Never reuse the
    // Pi session or unbind whatever task a newer turn may have installed.
    await failWorker(ctx, worker.id, active, "worker_prompt_failed", errorMessage(error));
  }
}

async function hasQueuedTaskForVm(ctx: WorkerRuntimeContext, vmId: string): Promise<boolean> {
  const row = await ctx.db
    .selectFrom("tasks")
    .select("id")
    .where("vm_id", "=", vmId)
    .where("status", "=", "queued")
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

async function listQueuedVmIds(
  ctx: WorkerRuntimeContext,
  vmIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const uniqueVmIds = [...new Set(vmIds)];
  if (uniqueVmIds.length === 0) return new Set<string>();
  const rows = await ctx.db
    .selectFrom("tasks")
    .select("vm_id")
    .where("vm_id", "in", uniqueVmIds)
    .where("status", "=", "queued")
    .groupBy("vm_id")
    .execute();
  return new Set(rows.map((row) => row.vm_id));
}

/**
 * A task resumed after human verification starts a fresh Worker turn. Tell
 * the model to observe again instead of replaying pre-verification actions.
 */
async function claimPrompt(
  ctx: WorkerRuntimeContext,
  task: TaskRecord,
  staged?: StagedTaskAttachments | null,
  isRemoteWorkspace = false,
): Promise<string> {
  const resolved = await ctx.db
    .selectFrom("task_events")
    .select("id")
    .where("task_id", "=", task.id)
    .where("type", "=", "task.human_verification_resolved")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  let prompt = task.objective;
  if (resolved) {
    prompt = isRemoteWorkspace
      ? [
          "[Host] 任务已恢复。",
          "远端状态在人工处理期间可能已经变化。请先使用 ls / bash 等远程工作区工具检查当前状态，不要假设旧状态未变或盲目重放旧命令。",
          "",
          task.objective,
        ].join("\n")
      : [
          "[Host] 人工已完成此前的扫码/验证码处理，任务已恢复。",
          "请先调用 vm_screenshot 重新观察当前 VM 屏幕，确认人工处理后的状态，再继续原任务。",
          "不要重放人工处理前的桌面动作。",
          "",
          task.objective,
        ].join("\n");
  }
  if (isRemoteWorkspace) {
    const lines = [
      prompt,
      "",
      "[Host] 你正在操作绑定的远程 Linux 目标主机，工具执行的工作目录即远端工作区。",
      "完成本任务前必须调用 task_complete 工具并给出远端 file（sizeBytes/sha256）或 process 证据；否则回合结束时任务会因缺少独立校验而进入 Blocked。",
    ];
    if (staged) {
      lines.push(`远端任务输出目录：${staged.outputDirectory}`);
      if (staged.attachments.length > 0) {
        lines.push("已上传到远端主机的输入附件（原始文件名 => 远端绝对路径）：");
        for (const file of staged.attachments) {
          lines.push(`- ${file.name} => ${file.guestPath ?? "上传失败"}`);
        }
        lines.push("这些路径就在你所在的远端主机文件系统上，可直接使用 read/bash 工具读取。");
      }
    }
    lines.push(
      "需要回传给用户的远端文件可在 task_complete 的 artifacts 中声明（绝对路径、实际 SHA-256 和字节大小），校验通过后会自动出现在任务 Artifacts 页。",
    );
    return lines.join("\n");
  }
  if (!staged) return prompt;
  const lines = [
    prompt,
    "",
    "[Host] 任务文件已隔离在 Guest 任务目录中。",
    `产物输出目录：${staged.outputDirectory}`,
  ];
  if (staged.attachments.length > 0) {
    lines.push("输入附件（原始文件名 => Guest 本地路径）：");
    for (const file of staged.attachments) {
      lines.push(`- ${file.name} => ${file.guestPath ?? "上传失败"}`);
    }
    lines.push(
      "请使用本地文件工具读取这些附件；不超过 20 MiB 的图片附件同时作为 Worker 图片输入传入，更大的图片请直接用本地文件工具读取。",
    );
  }
  lines.push(
    "需要回传的文件必须通过 vm_task_complete 的 artifacts 声明绝对路径、实际 SHA-256 和大小；不要声称宿主可直接访问 Guest 路径。",
  );
  return lines.join("\n");
}

export async function reconcileRestart(ctx: WorkerRuntimeContext): Promise<void> {
  const stale = await ctx.db
    .selectFrom("workers")
    .selectAll()
    .where("status", "in", ["starting", "running", "idle", "archiving", "restoring"])
    .execute();
  for (const row of stale) {
    await ctx.workers.updateRuntime(row.id, {
      status: "failed",
      currentTaskId: null,
      lastHeartbeatAt: null,
      brokerTokenId: null,
      lastErrorCode: "control_plane_restarted",
      lastErrorMessage: "控制平面重启；Guest Pi 进程状态未知，绑定已保留，可显式恢复会话",
    });
    await ctx.cuaTokens.revokeWorker(row.id, "control_plane_restarted");
    await markInputs(ctx, row.id, "cancelled");
    const taskId = row.current_task_id;
    if (taskId) {
      const task = await ctx.tasks.get(taskId);
      if (task && (task.status === "running" || task.status === "waiting_approval")) {
        await ctx.tasks.recordWorkerEvent(taskId, "worker.runtime_restarted", {
          workerId: row.id,
        });
        await ctx.tasks.fail(
          taskId,
          "worker_runtime_restarted",
          "控制平面重启导致 Worker 回合中断；不会假定旧桌面动作成功，请重试",
        );
      }
      const lease = await ctx.leaseRepository.getByVm(row.vm_id);
      if (lease && lease.taskId === taskId) await ctx.leases.release(row.vm_id, lease.id);
      await ctx.cua.finishExecution(taskId, "failed");
    }
  }

  // A crash can happen after claimNext marked the task running but before
  // current_task_id was persisted (or after finishTurn cleared it before the
  // block/failure write). Reconcile every running task, not only rows reached
  // through a stale Worker's current_task_id, or the VM queue stays blocked
  // by an orphan forever.
  const orphaned = await ctx.db
    .selectFrom("tasks")
    .select(["id", "vm_id"])
    .where("status", "in", ["running", "waiting_approval"])
    .execute();
  for (const task of orphaned) {
    await ctx.tasks.recordWorkerEvent(task.id, "worker.runtime_restarted", {
      taskId: task.id,
    });
    await ctx.tasks.fail(
      task.id,
      "worker_runtime_restarted",
      "控制平面重启导致任务回合中断；不会假定旧桌面动作成功，请重试",
    );
    const lease = await ctx.leaseRepository.getByVm(task.vm_id);
    if (lease && lease.taskId === task.id) {
      await ctx.leases.release(task.vm_id, lease.id);
    }
    await ctx.cua.finishExecution(task.id, "failed");
  }
}
