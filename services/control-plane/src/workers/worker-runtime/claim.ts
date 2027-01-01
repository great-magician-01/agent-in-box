import { randomUUID } from "node:crypto";
import type { WorkerSessionHandle } from "@agent-in-box/agent-runtime";
import type { TaskRecord, WorkerRecord } from "@agent-in-box/protocol";
import { LeaseConflictError, PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import { autoArchiveIdle } from "./archive";
import {
  abortTurn,
  attach,
  backfillJournal,
  detachActive,
  failWorker,
  markOfflineDisconnected,
  offlineLeaseTtlMs,
  retryUnreachableOfflineVerifications,
  subscribeActive,
} from "./lifecycle";
import { ensureUserMessage, followUpWorker, markInputs } from "./messages";
import { errorMessage, forEachWithConcurrency } from "./shared";
import type { OutboxMessage } from "../../persistence/repositories/outbox-repository";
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
        !active.disconnected &&
        !active.finishing &&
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
  if (!active || active.disconnected || active.taskId || active.turnId || active.contextInjection) {
    return;
  }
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
  // While the host cannot reach the target, the offline Worker turn keeps
  // running remotely; do not abort, fail or heartbeat it.
  if (active.disconnected) return;
  if (active.taskId) {
    const task = await ctx.tasks.get(active.taskId);
    if (task?.status === "disconnected") {
      return;
    }
    if (task && ["running", "waiting_approval"].includes(task.status)) {
      if (active.pausedAt !== null) {
        // Waiting for a host decision is not remote execution time; only the
        // decision pause timeout applies while waiting.
        if (now - active.pausedAt > ctx.decisionPauseTimeoutMs) {
          await abortTurn(
            ctx,
            worker,
            active,
            "decision_timeout",
            "等待宿主决定超时，Worker 回合已停止",
            true,
          );
          return;
        }
      } else {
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
      }
      active.completedTaskAt = null;
    } else if (task?.status === "completed" || task?.status === "awaiting_acceptance") {
      // The task already reached a settled state (completed, or verified
      // offline completion awaiting acceptance). Let Pi settle normally; only
      // force it down if the turn hangs afterwards.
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
      await Promise.all([
        ctx.tokens.renew(active.tokenId),
        ...(active.cuaTokenId ? [ctx.cuaTokens.renew(active.cuaTokenId)] : []),
      ]);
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
        if (active.offline || worker.capabilitySet.includes("offline")) {
          // Fallback for a missed ssh.offline_disconnected Outbox event: the
          // remote turn continues within its offline budget.
          await markOfflineDisconnected(ctx, worker.id, active);
          return;
        }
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
  const activeBefore = ctx.state.active.get(worker.id);
  // Disconnected idle offline Workers must never claim new work onto an
  // unreachable target (their VM row can still say power_state=running).
  if (!activeBefore || activeBefore.disconnected || activeBefore.finishing) return;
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
  if (active.disconnected) {
    await ctx.tasks.releaseClaim(claimed.id, worker.id);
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
    active.pausedAt = null;
    active.decisionPending = false;
    active.completionRequestId = null;
    active.lastLeaseRenewAt = Date.now();
    await Promise.all([
      ctx.tokens.bindTask(active.tokenId, claimed.id, executionAttempt),
      ...(active.cuaTokenId
        ? [ctx.cuaTokens.bindTask(active.cuaTokenId, claimed.id, executionAttempt)]
        : []),
    ]);
    const isRemoteWorker = worker.capabilitySet.includes("remote_workspace");
    // Server-edition VMs have no desktop: prompts must not ask for screenshots
    // and image inputs stay off unless the resolved model declares them.
    const isHeadlessWorker = !isRemoteWorker && (await vmEditionFor(ctx, worker.vmId)) === "server";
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
        : isHeadlessWorker
          ? { requiresObservation: false }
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
    if (active.offlineCredentialSource) {
      // Durable audit record of which credential the cloud session holds.
      // A retry or re-claim reuses the same task; never append it twice.
      const recorded = await ctx.db
        .selectFrom("task_events")
        .select("id")
        .where("task_id", "=", claimed.id)
        .where("type", "=", "worker.offline_credential_source")
        .limit(1)
        .executeTakeFirst();
      if (!recorded) {
        await ctx.tasks.recordWorkerEvent(claimed.id, "worker.offline_credential_source", {
          workerId: worker.id,
          ...active.offlineCredentialSource,
        });
      }
    }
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
    let allowImageInputs = !isRemoteWorker && !isHeadlessWorker;
    if ((isRemoteWorker || isHeadlessWorker) && worker.providerId && worker.modelId) {
      try {
        const resolvedModel = await ctx.providers.resolve(worker.providerId, worker.modelId);
        allowImageInputs = (resolvedModel.model.input ?? []).includes("image");
      } catch {
        allowImageInputs = false;
      }
    }
    const promptImages = allowImageInputs ? imageAttachments : [];
    await active.connection.prompt(active.sessionId, {
      text: await claimPrompt(ctx, claimed, staged, isRemoteWorker, isHeadlessWorker),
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

/** Reads the VM edition; legacy or missing rows behave like desktop VMs. */
async function vmEditionFor(
  ctx: WorkerRuntimeContext,
  vmId: string,
): Promise<"desktop" | "server"> {
  const row = await ctx.db
    .selectFrom("vm_instances")
    .select("edition")
    .where("id", "=", vmId)
    .executeTakeFirst();
  return row?.edition === "server" ? "server" : "desktop";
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
  isHeadlessVm = false,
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
      : isHeadlessVm
        ? [
            "[Host] 人工已处理此前需要接管的步骤，任务已恢复。",
            "服务器版目标没有桌面；请先用文件与命令工具检查当前环境状态，再继续原任务。",
            "不要盲目重放人工处理前的操作。",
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
  const reworkInstruction = await latestReworkInstruction(ctx, task);
  if (reworkInstruction) {
    prompt = [
      "[Host] 上次执行结果未通过验收，本次为返工回合。请在现有工作基础上针对以下返工说明改进并补齐证据，不要重复已完成且已通过的步骤：",
      reworkInstruction,
      "",
      prompt,
    ].join("\n");
  }
  if (isRemoteWorkspace) {
    const lines = [
      prompt,
      "",
      "[Host] 你正在操作绑定的远程 Linux 目标主机，工具执行的工作目录即远端工作区。",
      "完成本任务前必须调用 task_complete 工具并给出远端 file（sizeBytes/sha256）或 process 证据；否则回合结束时任务会因缺少独立校验而进入 Blocked。",
      "如果本任务还有后继 Worker 或上下文可能丢失，请在 task_complete 中附带 handoff（done、left、where、gotchas、next），写清已完成、遗留、当前位置、注意事项和下一步。",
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
  if (isHeadlessVm) {
    // Server-edition VMs only expose local fs/shell tools plus vm_task_complete.
    // Always state the completion contract, even when no task files staged.
    const lines = [
      prompt,
      "",
      "[Host] 目标为服务器版 VM（无桌面）：请用本地文件与命令工具完成工作；宿主工具通道只提供 vm_task_complete 完成工具，没有屏幕截图、桌面输入或桌面人工验证工具。",
      "完成本任务前必须调用 vm_task_complete 工具并给出 Guest 内 file（绝对路径、sizeBytes 和/或 sha256）或 process（精确进程名）证据；不支持截图证据。只输出文本而不调用 vm_task_complete，任务会在回合结束时因缺少独立校验进入 Blocked。",
      "如需人工身份或设备验证（扫码、短信验证码等）或无法安全完成，不要调用 vm_task_complete 冒充完成，直接在最终消息说明阻塞原因。",
      "如果本任务还有后继 Worker 或上下文可能丢失，请在 vm_task_complete 中附带 handoff（done、left、where、gotchas、next），写清已完成、遗留、当前位置、注意事项和下一步。",
      "需要回传给用户的文件可在 vm_task_complete 的 artifacts 中声明（Guest 绝对路径、实际 SHA-256 和字节大小），校验通过后会自动出现在任务 Artifacts 页。",
    ];
    if (staged) {
      lines.push(
        "",
        "[Host] 任务文件已隔离在 Guest 任务目录中。",
        `产物输出目录：${staged.outputDirectory}`,
      );
      if (staged.attachments.length > 0) {
        lines.push("输入附件（原始文件名 => Guest 本地路径）：");
        for (const file of staged.attachments) {
          lines.push(`- ${file.name} => ${file.guestPath ?? "上传失败"}`);
        }
        lines.push("请使用本地文件与命令工具读取这些附件。");
      }
    }
    return lines.join("\n");
  }
  const desktopContract = [
    "完成本任务前必须调用 vm_task_complete 工具提交摘要与 1～8 项证据，只有宿主独立校验通过才会标记完成；只输出文本而不调用 vm_task_complete，任务会在回合结束时因缺少独立校验进入 Blocked。",
    "截图只能作为辅助证据：evidence 中至少包含一项 file（Guest 绝对路径，及实际 sizeBytes 和/或 sha256）或 process（精确进程名）证据，声明前先核对真实哈希与大小。",
    "完成摘要（summary）中不要出现 password、secret、api_key 等英文字样（会触发凭据保护拦截），也不要包含真实凭据；可写「登录信息已填写」。",
    "敏感桌面操作可能暂停等待用户审批：被拒绝或策略拦截后不要换隐蔽方式绕过，先用 vm_screenshot 重新观察再决定后续允许的操作，或在最终消息说明阻塞原因（不调用 vm_task_complete）。",
  ];
  if (!staged) {
    return [prompt, "", "[Host] 桌面任务完成与审批约定：", ...desktopContract].join("\n");
  }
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
      isHeadlessVm
        ? "请使用本地文件工具读取这些附件。"
        : "请使用本地文件工具读取这些附件；不超过 20 MiB 的图片附件同时作为 Worker 图片输入传入，更大的图片请直接用本地文件工具读取。",
    );
  }
  lines.push(...desktopContract);
  lines.push(
    "需要回传的文件必须通过 vm_task_complete 的 artifacts 声明绝对路径、实际 SHA-256 和大小；不要声称宿主可直接访问 Guest 路径。",
  );
  lines.push(
    "如果本任务还有后继 Worker 或上下文可能丢失，请在 vm_task_complete 中附带 handoff（done、left、where、gotchas、next），写清已完成、遗留、当前位置、注意事项和下一步。",
  );
  return lines.join("\n");
}

/** Rework instructions recorded by requeue() for the attempt that just ended. */
async function latestReworkInstruction(
  ctx: WorkerRuntimeContext,
  task: TaskRecord,
): Promise<string | null> {
  const rows = await ctx.db
    .selectFrom("task_events")
    .select("payload_json")
    .where("task_id", "=", task.id)
    .where("type", "=", "task.rework_requested")
    .orderBy("id", "desc")
    .limit(5)
    .execute();
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as {
        previousAttempt?: unknown;
        reworkInstruction?: unknown;
      };
      if (
        typeof payload.previousAttempt === "number" &&
        payload.previousAttempt === task.attemptCount - 1 &&
        typeof payload.reworkInstruction === "string" &&
        payload.reworkInstruction.trim()
      ) {
        return payload.reworkInstruction.trim();
      }
    } catch {
      // Ignore malformed historical payloads.
    }
  }
  return null;
}

function capabilitySetIncludesOffline(serialized: string): boolean {
  try {
    const parsed: unknown = JSON.parse(serialized);
    return Array.isArray(parsed) && parsed.includes("offline");
  } catch {
    return false;
  }
}

export async function reconcileRestart(ctx: WorkerRuntimeContext): Promise<void> {
  const stale = await ctx.db
    .selectFrom("workers")
    .selectAll()
    .where("status", "in", ["starting", "running", "idle", "archiving", "restoring"])
    .execute();
  // Offline Workers whose task is still in flight are reconciled by the
  // offline watcher once the host can reach the target again.
  const skippedOfflineTasks = new Set<string>();
  for (const row of stale) {
    if (capabilitySetIncludesOffline(row.capability_set) && row.current_task_id) {
      const task = await ctx.tasks.get(row.current_task_id).catch(() => null);
      if (task && ["running", "waiting_approval", "disconnected"].includes(task.status)) {
        skippedOfflineTasks.add(task.id);
        ctx.logger.log(
          `离线 Worker ${row.id} 的任务 ${task.id} 仍在 ${task.status}，等待重连后对账`,
        );
        continue;
      }
    }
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
    .select(["id", "vm_id", "status"])
    .where("status", "in", ["running", "waiting_approval", "disconnected"])
    .execute();
  for (const task of orphaned) {
    if (skippedOfflineTasks.has(task.id)) continue;
    if (task.status === "disconnected") {
      await ctx.tasks.resumeFromDisconnected(task.id).catch(() => undefined);
      await ctx.tasks
        .recordWorkerEvent(task.id, "worker.runtime_restarted", { taskId: task.id })
        .catch(() => undefined);
      await ctx.tasks
        .block(
          task.id,
          "host_restarted_while_disconnected",
          "宿主重启时任务处于失联状态且无法接回，需要重新派发",
        )
        .catch((error: unknown) => {
          ctx.logger.warn(`失联任务 ${task.id} 重启阻塞失败：${errorMessage(error)}`);
        });
      const lease = await ctx.leaseRepository.getByVm(task.vm_id);
      if (lease && lease.taskId === task.id) {
        await ctx.leases.release(task.vm_id, lease.id);
      }
      await ctx.cua.finishExecution(task.id, "failed");
      continue;
    }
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

type OfflineOutboxOutcome = "handled" | "busy" | "failed";

const OFFLINE_OUTBOX_MAX_ATTEMPTS = 5;
const OFFLINE_OUTBOX_PAGE_SIZE = 200;
const OFFLINE_PENDING_MAX_AGE_MS = 30 * 60_000;
const OFFLINE_STARTUP_DECISION_WINDOW_MS = 2 * 60 * 60_000;
/** Active disconnected Workers are swept only after this grace period. */
const OFFLINE_SWEEP_DISCONNECT_GRACE_MS = 15_000;

function isRelevantOfflineTopic(topic: string): boolean {
  return (
    topic === "ssh.offline_disconnected" ||
    topic === "ssh.offline_reconnected" ||
    topic === "task.decision_resolved"
  );
}

const DECISION_FOLLOW_UP_EVENT_TYPES: string[] = [
  "worker.decision_follow_up",
  "worker.decision_follow_up_skipped",
];

/**
 * True when the task already records a delivery or an explicit skip for this
 * decision, so a startup scan replaying the Outbox never delivers it twice.
 */
async function decisionAlreadyRecorded(
  ctx: WorkerRuntimeContext,
  taskId: string,
  decisionId: string | null,
): Promise<boolean> {
  if (!decisionId) return false;
  const rows = await ctx.db
    .selectFrom("task_events")
    .select(["payload_json"])
    .where("task_id", "=", taskId)
    .where("type", "in", DECISION_FOLLOW_UP_EVENT_TYPES)
    .execute();
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as { decisionId?: unknown };
      if (payload.decisionId === decisionId) return true;
    } catch {
      // Ignore malformed historical payloads.
    }
  }
  return false;
}

/** Records why a decision older than the restart window was not delivered. */
async function recordRestartWindowExceeded(
  ctx: WorkerRuntimeContext,
  message: OutboxMessage,
): Promise<void> {
  const payload =
    typeof message.payload === "object" && message.payload !== null
      ? (message.payload as Record<string, unknown>)
      : {};
  const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
  const decisionId = typeof payload.decisionId === "string" ? payload.decisionId : null;
  if (!taskId) {
    ctx.logger.warn(`启动补扫丢弃超出重启窗口的决策事件（id=${message.id}）：缺少任务标识`);
    return;
  }
  if (await decisionAlreadyRecorded(ctx, taskId, decisionId)) return;
  await ctx.tasks
    .recordWorkerEvent(taskId, "worker.decision_follow_up_skipped", {
      decisionId,
      requestId: typeof payload.requestId === "string" ? payload.requestId : null,
      approve: payload.approve === true,
      reason: "restart_window_exceeded",
    })
    .catch((error: unknown) => {
      ctx.logger.warn(
        `记录超出重启窗口的决策跳过事件失败（id=${message.id}）：${errorMessage(error)}`,
      );
    });
}

/**
 * First pass after a host start: scan the Outbox from id 0 asynchronously and
 * enqueue relevant rows into the in-memory pending table. Rows created before
 * the startup boundary only contribute recent task.decision_resolved events;
 * older decisions are audited as skipped and older ssh.offline_* rows are
 * ignored because the periodic sweep reconciles Worker state directly. The
 * cursor then continues from the last scanned id.
 */
async function backfillOfflineOutbox(ctx: WorkerRuntimeContext): Promise<void> {
  const now = Date.now();
  let after = 0;
  let lastId = 0;
  for (;;) {
    if (ctx.state.stopped) return;
    const page = await ctx.outbox.listAfter(after, OFFLINE_OUTBOX_PAGE_SIZE);
    if (page.length === 0) break;
    for (const message of page) {
      lastId = Math.max(lastId, message.id);
      const afterStartup = message.id > ctx.state.offlineStartupBoundaryId;
      if (message.topic === "task.decision_resolved" && !afterStartup) {
        const created = Date.parse(message.createdAt);
        const recent =
          Number.isFinite(created) && now - created <= OFFLINE_STARTUP_DECISION_WINDOW_MS;
        if (!recent) {
          // Older than the restart window: never replay a stale approval, but
          // leave an audit event instead of dropping it silently.
          await recordRestartWindowExceeded(ctx, message);
          continue;
        }
      } else if (!afterStartup || !isRelevantOfflineTopic(message.topic)) {
        continue;
      }
      if (!ctx.state.offlinePending.has(message.id)) {
        ctx.state.offlinePending.set(message.id, {
          message,
          attempts: 0,
          firstSeenAt: now,
        });
      }
    }
    after = page[page.length - 1]!.id;
  }
  ctx.state.offlineOutboxCursor = Math.max(ctx.state.offlineOutboxCursor, lastId);
  ctx.state.offlineOutboxBackfillDone = true;
}

/** Reads new Outbox rows after the cursor into the pending table and advances the cursor immediately. */
async function ingestOfflineOutbox(ctx: WorkerRuntimeContext): Promise<void> {
  for (;;) {
    if (ctx.state.stopped) return;
    const messages = await ctx.outbox.listAfter(
      ctx.state.offlineOutboxCursor,
      OFFLINE_OUTBOX_PAGE_SIZE,
    );
    if (messages.length === 0) return;
    for (const message of messages) {
      ctx.state.offlineOutboxCursor = Math.max(ctx.state.offlineOutboxCursor, message.id);
      if (!isRelevantOfflineTopic(message.topic)) continue;
      if (ctx.state.offlinePending.has(message.id)) continue;
      ctx.state.offlinePending.set(message.id, {
        message,
        attempts: 0,
        firstSeenAt: Date.now(),
      });
    }
    if (messages.length < OFFLINE_OUTBOX_PAGE_SIZE) return;
  }
}

async function abandonOfflinePending(
  ctx: WorkerRuntimeContext,
  entry: OfflinePendingEntry,
  reason: string,
): Promise<void> {
  const { message } = entry;
  ctx.logger.error(`处理 ${message.topic}（id=${message.id}）已放弃：${reason}`);
  if (message.topic === "task.decision_resolved") {
    const payload =
      typeof message.payload === "object" && message.payload !== null
        ? (message.payload as Record<string, unknown>)
        : {};
    const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
    if (taskId) {
      await ctx.tasks
        .recordWorkerEvent(taskId, "worker.decision_follow_up_skipped", {
          decisionId: typeof payload.decisionId === "string" ? payload.decisionId : null,
          requestId: typeof payload.requestId === "string" ? payload.requestId : null,
          approve: payload.approve === true,
          reason,
        })
        .catch((error: unknown) => {
          ctx.logger.warn(`记录放弃决策事件失败：${errorMessage(error)}`);
        });
    }
  }
  ctx.state.offlinePending.delete(message.id);
}

type OfflinePendingEntry = {
  message: OutboxMessage;
  attempts: number;
  firstSeenAt: number;
};

async function processOfflinePending(ctx: WorkerRuntimeContext): Promise<void> {
  const entries = [...ctx.state.offlinePending.entries()].sort((left, right) => left[0] - right[0]);
  for (const [id, entry] of entries) {
    if (ctx.state.stopped) return;
    const { message } = entry;
    let outcome: OfflineOutboxOutcome;
    try {
      outcome = await handleOfflineOutboxMessage(ctx, message);
    } catch (error) {
      ctx.logger.warn(`处理 ${message.topic} 失败：${errorMessage(error)}`);
      outcome = "failed";
    }
    if (outcome === "handled") {
      ctx.state.offlinePending.delete(id);
      continue;
    }
    if (outcome === "busy") {
      if (Date.now() - entry.firstSeenAt > OFFLINE_PENDING_MAX_AGE_MS) {
        await abandonOfflinePending(ctx, entry, "pending_timeout");
      }
      continue;
    }
    entry.attempts += 1;
    if (entry.attempts >= OFFLINE_OUTBOX_MAX_ATTEMPTS) {
      await abandonOfflinePending(ctx, entry, "retry_exhausted");
      continue;
    }
    ctx.logger.warn(
      `处理 ${message.topic}（id=${message.id}）失败，第 ${entry.attempts} 次重试将在下个周期进行`,
    );
  }
}

/**
 * Durable Outbox watcher entry point. Each pass tails new rows into the
 * in-memory pending table, then attempts every pending row independently so a
 * temporarily undeliverable row never blocks later ones.
 */
export async function tickOfflineOutbox(ctx: WorkerRuntimeContext): Promise<void> {
  if (ctx.state.stopped) return;
  if (!ctx.state.offlineOutboxBackfillDone) {
    await backfillOfflineOutbox(ctx);
    if (ctx.state.stopped) return;
  }
  await ingestOfflineOutbox(ctx);
  await processOfflinePending(ctx);
  await retryUnreachableOfflineVerifications(ctx).catch((error: unknown) => {
    ctx.logger.warn(`离线完成证据重试扫描失败：${errorMessage(error)}`);
  });
  const now = Date.now();
  if (now - ctx.state.lastOfflineSweepAt >= 30_000) {
    ctx.state.lastOfflineSweepAt = now;
    await sweepOfflineWorkers(ctx);
  }
}

async function handleOfflineOutboxMessage(
  ctx: WorkerRuntimeContext,
  message: OutboxMessage,
): Promise<OfflineOutboxOutcome> {
  const payload =
    typeof message.payload === "object" && message.payload !== null
      ? (message.payload as Record<string, unknown>)
      : {};
  if (message.topic === "task.decision_resolved") {
    return handleDecisionResolved(ctx, payload);
  }
  const targetId = payload.targetId;
  if (typeof targetId !== "string" || !targetId) return "handled";
  if (message.topic === "ssh.offline_disconnected") {
    await handleOfflineDisconnected(ctx, targetId);
    return "handled";
  }
  return handleOfflineReconnected(ctx, targetId);
}

async function handleOfflineDisconnected(
  ctx: WorkerRuntimeContext,
  targetId: string,
): Promise<void> {
  const rows = await ctx.db
    .selectFrom("workers")
    .select("id")
    .where("vm_id", "=", targetId)
    .execute();
  for (const row of rows) {
    const active = ctx.state.active.get(row.id);
    // Idle offline Workers disconnect too: marking them disconnected bans new
    // claims while the host cannot reach the target and drops the dead stream.
    if (!active || !active.offline || active.disconnected) continue;
    await markOfflineDisconnected(ctx, row.id, active);
  }
}

async function handleOfflineReconnected(
  ctx: WorkerRuntimeContext,
  targetId: string,
): Promise<OfflineOutboxOutcome> {
  // Target is reachable again: retry any offline completions whose evidence
  // verification previously failed because the target was unreachable.
  await retryUnreachableOfflineVerifications(ctx, { targetId, force: true }).catch(
    (error: unknown) => {
      ctx.logger.warn(`重连后重试离线完成核验失败：${errorMessage(error)}`);
    },
  );
  const rows = await ctx.db
    .selectFrom("workers")
    .select(["id", "current_task_id"])
    .where("vm_id", "=", targetId)
    .where("archived_at", "is", null)
    .execute();
  let outcome: OfflineOutboxOutcome = "handled";
  for (const row of rows) {
    const active = ctx.state.active.get(row.id);
    let needsReconcile = Boolean(active?.offline && active.disconnected);
    if (!active && row.current_task_id) {
      const task = await ctx.tasks.get(row.current_task_id).catch(() => null);
      needsReconcile = Boolean(
        task && ["disconnected", "running", "waiting_approval"].includes(task.status),
      );
    }
    if (!needsReconcile) continue;
    const result = await reconcileOfflineWorker(ctx, row.id);
    if (result === "failed") outcome = "failed";
    else if (result === "busy" && outcome === "handled") outcome = "busy";
  }
  return outcome;
}

async function handleDecisionResolved(
  ctx: WorkerRuntimeContext,
  payload: Record<string, unknown>,
): Promise<OfflineOutboxOutcome> {
  const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
  const decisionId = typeof payload.decisionId === "string" ? payload.decisionId : null;
  const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
  const approve = payload.approve === true;
  const what = typeof payload.what === "string" ? payload.what : "";
  if (!taskId) return "handled";
  const task = await ctx.tasks.get(taskId).catch(() => null);
  if (!task) {
    ctx.logger.warn(`决策结果对应的任务不存在：${taskId}`);
    return "handled";
  }
  if (await decisionAlreadyRecorded(ctx, taskId, decisionId)) {
    // A previous host already delivered or explicitly skipped this decision;
    // the startup scan may replay its Outbox row, so never deliver it twice.
    return "handled";
  }
  let active: ActiveWorker | undefined;
  let workerId: string | null = null;
  for (const [id, candidate] of ctx.state.active) {
    if (candidate.taskId === taskId) {
      active = candidate;
      workerId = id;
      break;
    }
  }
  const skip = async (reason: string): Promise<OfflineOutboxOutcome> => {
    await ctx.tasks
      .recordWorkerEvent(taskId, "worker.decision_follow_up_skipped", {
        decisionId,
        requestId,
        approve,
        reason,
      })
      .catch((error: unknown) => {
        ctx.logger.warn(`记录决策 follow-up 跳过事件失败：${errorMessage(error)}`);
      });
    return "handled";
  };
  if (!active || !workerId || active.taskId !== taskId) {
    if (!active) {
      // A running/disconnected task with a still-assigned Worker is likely
      // waiting for its session to reattach after a restart; keep the decision
      // pending instead of dropping it.
      const owner = await ctx.db
        .selectFrom("workers")
        .select("id")
        .where("current_task_id", "=", taskId)
        .where("archived_at", "is", null)
        .executeTakeFirst()
        .catch(() => undefined);
      if (owner && ["running", "waiting_approval", "disconnected"].includes(task.status)) {
        return "busy";
      }
    }
    return skip("worker_not_connected");
  }
  if (active.disconnected || task.status === "disconnected") {
    // The Worker is still unreachable; retry until it reconnects.
    return "busy";
  }
  if (!["running", "waiting_approval"].includes(task.status)) {
    active.decisionPending = false;
    return skip(`task_${task.status}`);
  }
  const text = approve
    ? `已批准执行：${what}。请在授权范围内继续。`
    : `已拒绝执行：${what}。不要执行该动作；说明替代方案并等待下一步指示。`;
  try {
    const result = await followUpWorker(ctx, workerId, { text });
    await ctx.tasks
      .recordWorkerEvent(taskId, "worker.decision_follow_up", {
        decisionId,
        disposition: result.disposition,
      })
      .catch((error: unknown) => {
        ctx.logger.warn(`记录决策 follow-up 投递事件失败：${errorMessage(error)}`);
      });
    active.decisionPending = false;
    return "handled";
  } catch (error) {
    if (
      error instanceof PersistenceError &&
      ["conflict", "validation_failed", "not_found"].includes(error.code)
    ) {
      active.decisionPending = false;
      return skip(error.message);
    }
    ctx.logger.warn(`决策结果投递失败：${errorMessage(error)}`);
    return "failed";
  }
}

async function sweepOfflineWorkers(ctx: WorkerRuntimeContext): Promise<void> {
  const rows = await ctx.db
    .selectFrom("workers")
    .select(["id", "current_task_id", "capability_set"])
    .where("archived_at", "is", null)
    .execute();
  const now = Date.now();
  for (const row of rows) {
    if (ctx.state.stopped) return;
    if (!capabilitySetIncludesOffline(row.capability_set)) continue;
    const active = ctx.state.active.get(row.id);
    if (!row.current_task_id) {
      // Also heal idle offline Workers whose subscription dropped on disconnect
      // even if the reconnect Outbox event was never delivered.
      if (
        active &&
        active.offline &&
        active.disconnected &&
        active.disconnectedAt !== null &&
        now - active.disconnectedAt >= OFFLINE_SWEEP_DISCONNECT_GRACE_MS
      ) {
        await reconcileOfflineWorker(ctx, row.id);
      }
      continue;
    }
    if (active) {
      if (!active.disconnected) continue;
      if (
        active.disconnectedAt === null ||
        now - active.disconnectedAt < OFFLINE_SWEEP_DISCONNECT_GRACE_MS
      ) {
        continue;
      }
      await reconcileOfflineWorker(ctx, row.id);
      continue;
    }
    const task = await ctx.tasks.get(row.current_task_id).catch(() => null);
    if (!task || !["disconnected", "running", "waiting_approval"].includes(task.status)) {
      continue;
    }
    await reconcileOfflineWorker(ctx, row.id);
  }
}

/**
 * Re-attaches or swaps the RPC connection for an offline Worker after the
 * host can reach its target again, re-signs tokens and lease, resumes a
 * disconnected task and backfills the event journal from the last cursor.
 */
export async function reconcileOfflineWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
): Promise<OfflineOutboxOutcome> {
  if (ctx.state.busyWorkers.has(workerId)) return "busy";
  ctx.state.busyWorkers.add(workerId);
  try {
    await reconcileOfflineWorkerInner(ctx, workerId);
    return "handled";
  } catch (error) {
    ctx.logger.warn(`Offline Worker ${workerId} reconcile failed: ${errorMessage(error)}`);
    return "failed";
  } finally {
    ctx.state.busyWorkers.delete(workerId);
  }
}

async function reconcileOfflineWorkerInner(
  ctx: WorkerRuntimeContext,
  workerId: string,
): Promise<void> {
  if (ctx.state.stopped) return;
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker || !worker.capabilitySet.includes("offline")) return;
  if (!worker.currentTaskId) {
    const idleActive = ctx.state.active.get(workerId);
    if (idleActive?.offline && idleActive.disconnected && !idleActive.taskId) {
      await reconnectIdleOfflineWorker(ctx, worker, idleActive);
    }
    return;
  }
  const taskId = worker.currentTaskId;
  const active = ctx.state.active.get(workerId);
  const latestCua = await ctx.db
    .selectFrom("cua_tokens")
    .select(["id", "session_id"])
    .where("worker_id", "=", workerId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  let sessionId = active?.sessionId ?? latestCua?.session_id ?? null;
  if (sessionId === "pending") sessionId = null;
  if (!ctx.sshTargets) {
    ctx.logger.warn(`离线 Worker ${workerId} 无法对账：SSH 目标运行桥接未配置`);
    return;
  }
  if (!sessionId) {
    await loseOfflineSession(ctx, worker, taskId, active, "无法确定远端离线会话 ID");
    return;
  }
  await ctx.sshTargets.ensureRunning(worker.vmId);
  const bridge = await ctx.sshTargets.getWorkerBridgeInfo(worker.vmId);
  const leaseTtlMs = offlineLeaseTtlMs(bridge.offlineBudgetMs);
  let leaseId: string;
  try {
    const lease = await ctx.leases.acquire({
      vmId: worker.vmId,
      owner: "worker",
      taskId,
      ttlMs: leaseTtlMs,
    });
    leaseId = lease.id;
    // acquire returns an existing same-task lease without extending it, so
    // renew explicitly to cover the offline budget.
    await ctx.leases.renew(leaseId, leaseTtlMs).catch(() => undefined);
  } catch (error) {
    if (
      error instanceof LeaseConflictError ||
      (error instanceof PersistenceError && error.code === "lease_conflict")
    ) {
      await loseOfflineLease(ctx, worker, taskId, active);
      return;
    }
    throw error;
  }
  const connection = ctx.connectorFactory({
    workerId,
    vmId: worker.vmId,
    host: "127.0.0.1",
    hostPort: bridge.localWorkerPort,
    storageRoot: bridge.storageRoot,
    tokenFile: bridge.tokenFile,
  });
  try {
    await connection.session(sessionId);
  } catch (error) {
    await loseOfflineSession(ctx, worker, taskId, active, errorMessage(error));
    return;
  }
  // Resume the task before subscribing/backfilling: a replayed turn_finished
  // or decision pause must never land on a still-disconnected task.
  const current = await ctx.tasks.get(taskId).catch(() => null);
  if (current?.status === "disconnected") {
    await ctx.tasks.resumeFromDisconnected(taskId).catch((error: unknown) => {
      ctx.logger.warn(
        `离线 Worker ${workerId} 任务 ${taskId} 恢复运行失败：${errorMessage(error)}`,
      );
    });
  }
  if (active) {
    active.unsubscribe();
    active.connection = connection;
    active.disconnected = false;
    active.disconnectedAt = null;
    active.heartbeatFailures = 0;
    active.lastHeartbeatAt = Date.now();
    active.lastLeaseRenewAt = Date.now();
    active.leaseId = leaseId;
    // In-process reconnect keeps recovering=false: events missed while
    // disconnected are new to the host and must still reach the timeline.
    active.recovering = false;
    await refreshOfflineTokens(
      ctx,
      worker,
      active,
      sessionId,
      taskId,
      active.executionAttempt ?? worker.currentExecutionAttempt ?? 0,
    );
    subscribeActive(ctx, workerId, active, active.lastEventId);
  } else {
    const turn = await latestTurnContext(ctx, taskId, worker);
    const task = await ctx.tasks.get(taskId).catch(() => null);
    const executionAttempt = turn.executionAttempt ?? task?.attemptCount ?? 0;
    const tokens = await issueOfflineTokens(ctx, worker, sessionId, taskId, executionAttempt);
    await ctx.workers
      .updateRuntime(workerId, { brokerTokenId: tokens.tokenId })
      .catch(() => undefined);
    const handle: WorkerSessionHandle = {
      sessionId,
      engineVersion: worker.engineVersion,
      ...(worker.sessionVersion ? { sessionVersion: worker.sessionVersion } : {}),
      ...(worker.agentSessionRef ? { archiveRef: worker.agentSessionRef } : {}),
    };
    // Everything the first replayed event needs is prepared before subscribe:
    // task, attempt, turn, lease and tokens.
    attach(ctx, workerId, connection, handle, tokens.tokenId, tokens.cuaTokenId, {
      offline: true,
      after: 0,
      recovering: true,
      taskId,
      executionAttempt,
      turnId: turn.turnId,
      leaseId,
    });
  }
  const target = ctx.state.active.get(workerId);
  if (!target) return;
  target.eventQueue = target.eventQueue
    .then(async () => {
      try {
        await backfillJournal(ctx, workerId, target);
      } finally {
        if (ctx.state.active.get(workerId) === target) target.recovering = false;
      }
    })
    .catch((error: unknown) => {
      ctx.logger.error(`离线 Worker ${workerId} 会话日志补拉失败：${errorMessage(error)}`);
    });
}

/** Restores RPC connection and event subscription for a disconnected idle offline Worker. */
async function reconnectIdleOfflineWorker(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  active: ActiveWorker,
): Promise<void> {
  if (!ctx.sshTargets) throw new Error("SSH 目标运行桥接未配置");
  await ctx.sshTargets.ensureRunning(worker.vmId);
  const bridge = await ctx.sshTargets.getWorkerBridgeInfo(worker.vmId);
  const connection = ctx.connectorFactory({
    workerId: worker.id,
    vmId: worker.vmId,
    host: "127.0.0.1",
    hostPort: bridge.localWorkerPort,
    storageRoot: bridge.storageRoot,
    tokenFile: bridge.tokenFile,
  });
  // Verify the remote session and tunnel BEFORE clearing disconnected, so a
  // failed probe keeps the Worker banned from claiming and lets retry run later.
  await connection.session(active.sessionId);
  if (ctx.state.active.get(worker.id) !== active) return;
  active.unsubscribe();
  active.connection = connection;
  active.disconnected = false;
  active.disconnectedAt = null;
  active.heartbeatFailures = 0;
  active.lastHeartbeatAt = Date.now();
  await ctx.tokens.renew(active.tokenId).catch(() => undefined);
  if (active.cuaTokenId) await ctx.cuaTokens.renew(active.cuaTokenId).catch(() => undefined);
  subscribeActive(ctx, worker.id, active, active.lastEventId);
  active.eventQueue = active.eventQueue
    .then(async () => {
      await backfillJournal(ctx, worker.id, active);
    })
    .catch((error: unknown) => {
      ctx.logger.error(`空闲离线 Worker ${worker.id} 会话日志补拉失败：${errorMessage(error)}`);
    });
}

async function latestTurnContext(
  ctx: WorkerRuntimeContext,
  taskId: string,
  worker: WorkerRecord,
): Promise<{ turnId: string | null; executionAttempt: number | null }> {
  const row = await ctx.db
    .selectFrom("task_events")
    .select(["payload_json"])
    .where("task_id", "=", taskId)
    .where("type", "=", "worker.turn_started")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  let turnId: string | null = null;
  let executionAttempt: number | null = worker.currentExecutionAttempt ?? null;
  if (row) {
    try {
      const payload = JSON.parse(row.payload_json) as {
        turnId?: unknown;
        executionAttempt?: unknown;
      };
      if (typeof payload.turnId === "string") turnId = payload.turnId;
      if (typeof payload.executionAttempt === "number") executionAttempt = payload.executionAttempt;
    } catch {
      // Keep whatever the Worker row recorded.
    }
  }
  return { turnId, executionAttempt };
}

async function issueModelToken(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  sessionId: string,
  taskId: string,
  executionAttempt: number,
): Promise<string> {
  const issued = await ctx.tokens.issue({
    workerId: worker.id,
    vmId: worker.vmId,
    sessionId: "pending",
    providerId: worker.providerId ?? "",
    model: worker.modelId ?? "",
    taskId: null,
  });
  await ctx.tokens.bindSession(issued.context.id, sessionId);
  await ctx.tokens.bindTask(issued.context.id, taskId, executionAttempt);
  return issued.context.id;
}

async function issueCuaToken(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  sessionId: string,
  taskId: string,
  executionAttempt: number,
): Promise<string> {
  const issued = await ctx.cuaTokens.issue({
    workerId: worker.id,
    vmId: worker.vmId,
    sessionId: "pending",
    taskId: null,
    audience: "workspace",
  });
  await ctx.cuaTokens.bindSession(issued.context.id, sessionId);
  await ctx.cuaTokens.bindTask(issued.context.id, taskId, executionAttempt);
  return issued.context.id;
}

async function issueOfflineTokens(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  sessionId: string,
  taskId: string,
  executionAttempt: number,
): Promise<{ tokenId: string; cuaTokenId: string }> {
  const tokenId = await issueModelToken(ctx, worker, sessionId, taskId, executionAttempt);
  const cuaTokenId = await issueCuaToken(ctx, worker, sessionId, taskId, executionAttempt);
  return { tokenId, cuaTokenId };
}

async function refreshOfflineTokens(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  active: ActiveWorker,
  sessionId: string,
  taskId: string,
  executionAttempt: number,
): Promise<void> {
  let tokenId = active.tokenId;
  let cuaTokenId = active.cuaTokenId;
  let modelValid = false;
  if (tokenId) {
    try {
      await ctx.tokens.renew(tokenId);
      modelValid = true;
    } catch {
      modelValid = false;
    }
  }
  if (!modelValid) {
    tokenId = await issueModelToken(ctx, worker, sessionId, taskId, executionAttempt);
    await ctx.workers.updateRuntime(worker.id, { brokerTokenId: tokenId }).catch(() => undefined);
  }
  let cuaValid = false;
  if (cuaTokenId) {
    try {
      await ctx.cuaTokens.renew(cuaTokenId);
      cuaValid = true;
    } catch {
      cuaValid = false;
    }
  }
  if (!cuaValid) {
    cuaTokenId = await issueCuaToken(ctx, worker, sessionId, taskId, executionAttempt);
  }
  active.tokenId = tokenId;
  active.cuaTokenId = cuaTokenId;
  active.lastRenewAt = Date.now();
}

async function failOfflineReconcile(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  taskId: string,
  active: ActiveWorker | undefined,
  code: string,
  message: string,
): Promise<void> {
  ctx.logger.warn(`离线 Worker ${worker.id} 对账失败（${code}）：${message}`);
  const task = await ctx.tasks.get(taskId).catch(() => null);
  let status = task?.status;
  if (status === "disconnected") {
    await ctx.tasks.resumeFromDisconnected(taskId).catch(() => undefined);
    status = (await ctx.tasks.get(taskId).catch(() => null))?.status;
  }
  if (status === "running" || status === "waiting_approval" || status === "disconnected") {
    await ctx.tasks
      .recordWorkerEvent(taskId, "worker.failed", { code, message })
      .catch(() => undefined);
    await ctx.tasks.block(taskId, code, message).catch((error: unknown) => {
      ctx.logger.warn(`离线 Worker ${worker.id} 任务 ${taskId} 阻塞失败：${errorMessage(error)}`);
    });
    const lease = await ctx.leaseRepository.getByVm(worker.vmId).catch(() => undefined);
    if (lease && lease.taskId === taskId) {
      await ctx.leases.release(worker.vmId, lease.id).catch(() => undefined);
    }
    await ctx.cua.finishExecution(taskId, "blocked").catch(() => undefined);
  }
  if (active) {
    detachActive(ctx, worker.id);
  }
  await ctx.workers
    .updateRuntime(worker.id, {
      status: "failed",
      currentTaskId: null,
      currentExecutionAttempt: null,
      lastHeartbeatAt: null,
      lastErrorCode: code,
      lastErrorMessage: message,
      brokerTokenId: null,
    })
    .catch((error: unknown) => {
      ctx.logger.warn(`离线 Worker ${worker.id} 置失败状态失败：${errorMessage(error)}`);
    });
}

async function loseOfflineSession(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  taskId: string,
  active: ActiveWorker | undefined,
  reason: string,
): Promise<void> {
  ctx.logger.warn(`离线 Worker ${worker.id} 无法接回远端离线会话：${reason}`);
  await failOfflineReconcile(
    ctx,
    worker,
    taskId,
    active,
    "offline_session_lost",
    "宿主恢复后无法接回远端离线会话，任务需要重新派发",
  );
}

async function loseOfflineLease(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  taskId: string,
  active: ActiveWorker | undefined,
): Promise<void> {
  await failOfflineReconcile(
    ctx,
    worker,
    taskId,
    active,
    "offline_lease_lost",
    "目标已被其他任务占用，离线回合无法继续对账",
  );
}
