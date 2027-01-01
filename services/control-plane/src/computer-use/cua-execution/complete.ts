import {
  type CuaCompleteRequest,
  type CuaCompleteResult,
  type CuaEvidenceResult,
  type GuestVerifyCheck,
  type TaskArtifactInput,
  type TaskHandoffContent,
  type TaskTraceView,
} from "@agent-in-box/protocol";
import { HandoffService } from "../../governance/handoff.service";
import { toHumanVerificationRecord } from "../../persistence/mappers";
import { TaskHandoffRepository } from "../../persistence/repositories/task-handoff-repository";
import { toApprovalRecord } from "../approval.service";
import { PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import type { StagedTaskArtifact } from "../../tasks/task-file.service";
import type { GuestService } from "../../vms/guest.service";
import {
  pathAllowed,
  toActionRecord,
  toScreenshotRecord,
  validateActionId,
  validateCompletion,
} from "../cua-execution.policy";
import type { CuaTokenContext } from "../cua-token.service";
import type { CuaExecutionDeps } from "./context";
import * as guards from "./guards";
import { screenshotRecord, storeScreenshot } from "./observe";

const MAX_HANDOFF_FIELD_LENGTH = 4000;
const HANDOFF_FIELDS = ["done", "left", "where", "gotchas", "next"] as const;
const HANDOFF_CREDENTIAL_PATTERN = /api[_-]?key|secret|password/i;

type CompletionHandoffInput = CuaCompleteRequest & { handoff?: unknown };

/** Optional HandoffService attached to the shared execution deps by ComputerUseModule. */
interface HandoffDeps extends CuaExecutionDeps {
  handoffs?: HandoffService;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function handoffField(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new PersistenceError("validation_failed", `交接内容的 ${label} 必须为字符串`);
  }
  if (value.length > MAX_HANDOFF_FIELD_LENGTH) {
    throw new PersistenceError("validation_failed", `交接内容的 ${label} 不能超过 4000 个字符`);
  }
  return value;
}

/**
 * Validates an optional completion handoff without trusting the Worker-side
 * tool schema. Returns null when no handoff was provided.
 */
export function validateCompletionHandoff(value: unknown): TaskHandoffContent | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    throw new PersistenceError("validation_failed", "交接内容必须为对象");
  }
  for (const key of Object.keys(value)) {
    if (!(HANDOFF_FIELDS as readonly string[]).includes(key)) {
      throw new PersistenceError("validation_failed", `交接内容包含不支持的字段：${key}`);
    }
  }
  const rawDone = value.done;
  if (typeof rawDone !== "string" || rawDone.trim().length === 0) {
    throw new PersistenceError("validation_failed", "交接内容缺少必填字段 done");
  }
  const content: TaskHandoffContent = {
    done: handoffField(rawDone, "done"),
    left: value.left === undefined ? "" : handoffField(value.left, "left"),
    where: value.where === undefined ? "" : handoffField(value.where, "where"),
    gotchas: value.gotchas === undefined ? "" : handoffField(value.gotchas, "gotchas"),
    next: value.next === undefined ? "" : handoffField(value.next, "next"),
  };
  for (const key of HANDOFF_FIELDS) {
    if (HANDOFF_CREDENTIAL_PATTERN.test(content[key])) {
      throw new PersistenceError("validation_failed", "交接内容不得包含凭据信息");
    }
  }
  return content;
}

/** Binds HandoffService onto the shared execution deps; called by ComputerUseModule. */
export function bindCompletionHandoffs(deps: CuaExecutionDeps, handoffs: HandoffService): void {
  (deps as HandoffDeps).handoffs = handoffs;
}

function resolveHandoffs(deps: CuaExecutionDeps): HandoffService {
  const bound = (deps as HandoffDeps).handoffs;
  return bound ?? new HandoffService(deps.db, new TaskHandoffRepository(deps.db));
}

async function storeCompletionHandoff(
  deps: CuaExecutionDeps,
  taskId: string,
  workerId: string,
  content: TaskHandoffContent,
): Promise<void> {
  try {
    await resolveHandoffs(deps).upsert(taskId, workerId, content);
  } catch (error) {
    deps.logger.warn(
      `Task ${taskId} completed but storing the handoff failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function complete(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  input: CuaCompleteRequest,
): Promise<
  CuaCompleteResult & {
    awaitingAcceptance: boolean;
    taskStatus: "awaiting_acceptance" | "completed";
  }
> {
  const requestId = validateActionId(input?.requestId);
  if (requestId && token.taskId) {
    const existing = await deps.tasks.get(token.taskId);
    const result = existing?.result as { requestId?: unknown; evidence?: unknown } | null;
    if (
      (existing?.status === "awaiting_acceptance" || existing?.status === "completed") &&
      result?.requestId === requestId &&
      Array.isArray(result.evidence)
    ) {
      return {
        taskId: existing.id,
        completed: existing.status === "completed",
        awaitingAcceptance: existing.status === "awaiting_acceptance",
        taskStatus: existing.status,
        evidence: result.evidence as CuaEvidenceResult[],
      };
    }
  }
  const initialBinding = await guards.requireBinding(deps, token, ["running"], "Computer Use", {
    allowServerEdition: true,
  });
  const targetMeta = await deps.db
    .selectFrom("vm_instances")
    .select(["target_kind", "edition"])
    .where("id", "=", initialBinding.vmId)
    .executeTakeFirst();
  if (targetMeta?.target_kind === "ssh") {
    throw new PersistenceError(
      "validation_failed",
      "SSH 远程目标请使用 task_complete 工具提交远端文件/进程证据",
    );
  }
  const serverEdition = targetMeta?.edition === "server";
  return guards.withTaskLock(deps, initialBinding.task.id, async () => {
    const binding = await guards.requireBinding(deps, token, ["running"], "Computer Use", {
      allowServerEdition: true,
    });
    const policy = await deps.policies.effective(binding.projectId);
    const validationError = validateCompletion(input, policy);
    if (validationError) {
      throw new PersistenceError("validation_failed", validationError);
    }
    const handoff = validateCompletionHandoff((input as CompletionHandoffInput).handoff);
    const execution = await guards.execution(deps, binding.task.id);
    if (!execution) throw new PersistenceError("conflict", "任务没有执行状态记录");
    if (new Date(execution.deadlineAt).getTime() <= deps.now().getTime()) {
      await guards.blockTask(
        deps,
        binding.task,
        "cua_execution_timeout",
        "任务超过最大执行时间，完成校验被拒绝",
      );
      throw new PersistenceError("conflict", "任务超过最大执行时间，完成校验被拒绝");
    }
    const attempts = execution.completionAttempts + 1;
    await guards.updateExecution(deps, binding, { completion_attempts: attempts });
    if (attempts > 3) {
      await guards.blockTask(
        deps,
        binding.task,
        "cua_completion_unverified",
        "任务完成证据连续校验失败，已停止 Worker 以避免无限重试",
      );
      throw new PersistenceError("conflict", "完成证据校验次数已达上限，任务已阻塞");
    }

    const evidence: CuaEvidenceResult[] = [];
    const guestChecks: GuestVerifyCheck[] = [];
    const guestIndexes: number[] = [];
    let verificationError: string | null = null;
    for (const item of input.evidence) {
      if (item.type === "screenshot") {
        if (serverEdition) {
          // Never capture or read a screen on a headless VM: reject before any
          // screenshot lookup or Guest observe call, reusing attempt accounting.
          verificationError = "服务器版 VM 没有桌面，不支持截图证据，请提供 file 或 process 证据";
          break;
        }
        const record = await screenshotRecord(
          deps,
          binding.task.id,
          item.screenshotId,
          binding.executionAttempt,
        );
        let fresh: Awaited<ReturnType<GuestService["observe"]>>;
        try {
          fresh = await deps.guest.observe(binding.vmId);
        } catch (error) {
          await guards.blockForHumanRequired(deps, binding.task, error);
          throw error;
        }
        const completionShot = await storeScreenshot(
          deps,
          binding,
          "completion",
          fresh.screenshot.dataBase64,
          fresh.desktop.width,
          fresh.desktop.height,
          fresh.desktop.dpi ?? null,
          fresh.desktop.scaleFactor ?? null,
        );
        evidence.push({
          type: "screenshot",
          verified: true,
          detail: `已重新捕获完成时屏幕，引用截图 ${record.id}`,
          screenshotId: completionShot.id,
        });
        continue;
      }
      if (item.type === "file") {
        if (!policy.fileExchange.enabled) {
          verificationError = "项目策略禁止文件交换证据";
          break;
        }
        if (!pathAllowed(item.path, policy.fileExchange.allowedRoots)) {
          verificationError = `文件证据不在允许的工作区根目录内：${item.path}`;
          break;
        }
        if (item.sizeBytes !== undefined && item.sizeBytes > policy.fileExchange.maxBytes) {
          verificationError = "文件证据超过项目策略大小上限";
          break;
        }
        guestIndexes.push(evidence.length);
        guestChecks.push({
          type: "file",
          path: item.path,
          ...(item.sha256 ? { sha256: item.sha256.toLowerCase() } : {}),
          ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        });
        evidence.push({
          type: "file",
          verified: false,
          detail: "等待 Guest 校验",
          path: item.path,
        });
        continue;
      }
      if (item.type === "process") {
        guestIndexes.push(evidence.length);
        guestChecks.push({ type: "process", name: item.name });
        evidence.push({
          type: "process",
          verified: false,
          detail: "等待 Guest 校验",
        });
      }
    }
    if (!verificationError && guestChecks.length > 0) {
      const result = await deps.guest.verify(binding.vmId, { checks: guestChecks });
      for (let index = 0; index < guestIndexes.length; index += 1) {
        const target = guestIndexes[index];
        const check = result.checks[index];
        if (target === undefined || !check) {
          verificationError = "Guest 校验结果不完整";
          break;
        }
        evidence[target] = {
          type: check.type,
          verified: check.ok,
          detail: check.ok ? "Guest 独立校验通过" : (check.error ?? "Guest 校验失败"),
          ...(check.path ? { path: check.path } : {}),
          ...(check.sha256 ? { sha256: check.sha256 } : {}),
          ...(check.sizeBytes !== undefined ? { sizeBytes: check.sizeBytes } : {}),
          ...(check.pids ? { pids: check.pids } : {}),
        };
        if (!check.ok) {
          verificationError = check.error ?? "Guest 校验失败";
          break;
        }
        if (
          check.type === "file" &&
          check.sizeBytes !== undefined &&
          check.sizeBytes > policy.fileExchange.maxBytes
        ) {
          verificationError = "文件证据超过项目策略大小上限";
          break;
        }
      }
    }
    if (verificationError) {
      await deps.tasks.recordWorkerEvent(binding.task.id, "worker.completion_rejected", {
        attempt: attempts,
        error: verificationError,
        evidence,
      });
      if (attempts >= 3) {
        await guards.blockTask(deps, binding.task, "cua_completion_unverified", verificationError);
      }
      throw new PersistenceError("validation_failed", `完成证据校验失败：${verificationError}`, {
        evidence,
      });
    }
    if (!evidence.every((item) => item.verified)) {
      throw new PersistenceError("validation_failed", "完成证据未全部通过独立校验", { evidence });
    }

    // Download first into private staging directories. Files only enter the
    // final artifacts tree after the task binding was re-checked, and are
    // removed again if completion is rejected, cancelled or otherwise fails.
    const stagedArtifacts: StagedTaskArtifact[] = [];
    let committed = false;
    try {
      for (const artifact of input.artifacts ?? []) {
        if (
          !policy.fileExchange.enabled ||
          !pathAllowed(artifact.path, policy.fileExchange.allowedRoots)
        ) {
          throw new PersistenceError(
            "validation_failed",
            "产物不在项目允许的 Guest 文件交换目录内",
          );
        }
        if (!deps.taskFiles) {
          throw new PersistenceError("unavailable", "服务端未配置任务产物传输");
        }
        stagedArtifacts.push(
          await deps.taskFiles.stageArtifact(
            binding.task.id,
            artifact,
            policy.fileExchange.maxBytes,
          ),
        );
      }

      const current = await guards.requireBinding(deps, token, ["running"], "Computer Use", {
        allowServerEdition: true,
      });
      const artifacts: TaskArtifactInput[] = [];
      for (const staged of stagedArtifacts) {
        artifacts.push(await staged.finalize());
      }
      await deps.tasks.submitForAcceptance(
        current.task.id,
        {
          summary: input.summary,
          artifacts,
          result: {
            offline: false,
            verified: true,
            verifiedAt: nowIso(),
            detail: null,
            evidence,
            artifacts: input.artifacts ?? [],
            artifactsPulled: true,
            artifactError: null,
            workerId: current.workerId,
            executionAttempt: current.executionAttempt,
            ...(requestId ? { requestId } : {}),
          },
        },
        { workerId: current.workerId, executionAttempt: current.executionAttempt },
      );
      committed = true;
      if (handoff) {
        await storeCompletionHandoff(deps, current.task.id, current.workerId, handoff);
      }
      await deps.tasks.recordWorkerEvent(binding.task.id, "worker.completion_verified", {
        workerId: binding.workerId,
        evidence,
        awaitingAcceptance: true,
      });
      // Execution segment produced verified evidence and ends here; task
      // completion still requires an explicit acceptance review.
      await guards.finishExecution(deps, current.task.id, "completed", current.executionAttempt);
      return {
        taskId: binding.task.id,
        completed: false,
        awaitingAcceptance: true,
        taskStatus: "awaiting_acceptance",
        evidence,
      };
    } catch (error) {
      if (!committed) await discardStagedArtifacts(stagedArtifacts);
      throw error;
    }
  });
}

async function discardStagedArtifacts(staged: readonly StagedTaskArtifact[]): Promise<void> {
  await Promise.all(staged.map((item) => item.discard().catch(() => undefined)));
}

/**
 * Returns one page of evidence per section, newest first internally, then
 * ordered oldest-to-newest for display. Pagination never drops evidence: the
 * caller asks for the next offset while truncated is true.
 */
export async function trace(
  deps: CuaExecutionDeps,
  taskId: string,
  page: { limit?: number; offset?: number } = {},
): Promise<TaskTraceView> {
  const task = await deps.tasks.get(taskId);
  if (!task) throw new PersistenceError("not_found", `任务不存在：${taskId}`);
  const limit = Math.max(1, Math.min(1000, Math.floor(page.limit ?? 200)));
  const offset = Math.max(0, Math.floor(page.offset ?? 0));
  // Read one extra row per section: it proves there is an older page.
  const window = limit + 1;
  const [execution, actions, screenshots, approvals, humanVerifications] = await Promise.all([
    guards.execution(deps, taskId),
    deps.db
      .selectFrom("cua_actions")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(window)
      .offset(offset)
      .execute(),
    deps.db
      .selectFrom("cua_screenshots")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("captured_at", "desc")
      .orderBy("id", "desc")
      .limit(window)
      .offset(offset)
      .execute(),
    deps.db
      .selectFrom("cua_approvals")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("requested_at", "desc")
      .orderBy("id", "desc")
      .limit(window)
      .offset(offset)
      .execute(),
    deps.db
      .selectFrom("human_verifications")
      .selectAll()
      .where("task_id", "=", taskId)
      .orderBy("requested_at", "desc")
      .orderBy("id", "desc")
      .limit(window)
      .offset(offset)
      .execute(),
  ]);
  const truncated =
    actions.length > limit ||
    screenshots.length > limit ||
    approvals.length > limit ||
    humanVerifications.length > limit;
  const pageOf = <T>(rows: T[]): T[] => rows.slice(0, limit).reverse();
  return {
    taskId,
    truncated,
    nextOffset: truncated ? offset + limit : null,
    execution: execution ?? null,
    actions: pageOf(actions).map(toActionRecord),
    screenshots: pageOf(screenshots).map(toScreenshotRecord),
    approvals: pageOf(approvals).map(toApprovalRecord),
    humanVerifications: pageOf(humanVerifications).map(toHumanVerificationRecord),
  };
}
