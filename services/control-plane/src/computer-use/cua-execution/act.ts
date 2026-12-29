import { randomUUID } from "node:crypto";
import {
  assertActionFitsDisplay,
  validateComputerAction,
  type ComputerAction,
} from "@agent-in-box/computer-use";
import type { CuaApprovalRecord, CuaPolicy, CuaScreenshotRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import {
  approvalSummary,
  convertActionForDisplay,
  isWaitAction,
  toGuestAction,
  validateActionId,
} from "../cua-execution.policy";
import type { CuaTokenContext } from "../cua-token.service";
import * as records from "./act-records";
import type { CuaExecutionDeps } from "./context";
import * as guards from "./guards";
import * as observe from "./observe";
import type { ActionRow, CuaActionInput, CuaActionResult, TaskBinding } from "./types";

export async function act(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  input: CuaActionInput,
  signal?: AbortSignal,
): Promise<CuaActionResult> {
  const initialBinding = await guards.requireBinding(deps, token, ["running"]);
  return guards.withTaskLock(deps, initialBinding.task.id, async () => {
    signal?.throwIfAborted();
    const binding = await guards.requireBinding(deps, token, ["running"]);
    const policy = await deps.policies.effective(binding.projectId);
    const validation = validateComputerAction(input.action);
    if (!validation.ok) {
      await records.recordRejectedAction(
        deps,
        binding,
        input,
        "invalid_action",
        validation.errors.join("; "),
      );
      throw new PersistenceError(
        "validation_failed",
        `Computer Use 动作无效：${validation.errors.join("; ")}`,
      );
    }
    const action = input.action;
    if (action.type === "screenshot") {
      throw new PersistenceError("validation_failed", "截图请使用 observe 工具");
    }
    const screenshotId =
      input.screenshotId ?? ("screenshotId" in action ? action.screenshotId : undefined);
    if (!isWaitAction(action.type) && !screenshotId) {
      await records.recordRejectedAction(
        deps,
        binding,
        input,
        "observation_required",
        "执行动作前必须先观察当前 VM 屏幕",
      );
      throw new PersistenceError("conflict", "执行动作前必须先观察当前 VM 屏幕（vm_screenshot）");
    }
    const execution = await guards.execution(deps, binding.task.id);
    if (!execution) throw new PersistenceError("conflict", "任务没有执行状态记录");
    if (execution.requiresObservation && !isWaitAction(action.type)) {
      await records.recordRejectedAction(
        deps,
        binding,
        input,
        "observation_required",
        "屏幕布局或 VM 上下文已变化，请重新观察",
      );
      throw new PersistenceError("conflict", "屏幕布局或 VM 上下文已变化，请重新观察后再执行动作");
    }

    let source: CuaScreenshotRecord | null = null;
    if (screenshotId) {
      source = await observe.screenshotRecord(
        deps,
        binding.task.id,
        screenshotId,
        binding.executionAttempt,
      );
      const desktop = await deps.guest.desktop(binding.vmId);
      if (desktop.width !== source.width || desktop.height !== source.height) {
        await guards.updateExecution(deps, binding, { requires_observation: 1 });
        await records.recordRejectedAction(
          deps,
          binding,
          input,
          "screen_changed",
          `显示分辨率从 ${source.width}x${source.height} 变为 ${desktop.width}x${desktop.height}`,
        );
        throw new PersistenceError(
          "conflict",
          "显示分辨率已变化，旧截图上的坐标已失效，请重新观察",
        );
      }
    }

    const converted = convertActionForDisplay(action, source);
    const actionId = validateActionId(input.actionId) ?? randomUUID();
    const replay = await records.replayAction(deps, actionId, binding, converted);
    if (replay) return replay;
    if (source) {
      const latest = await observe.latestScreenshot(
        deps,
        binding.task.id,
        binding.executionAttempt,
      );
      if (latest?.id !== source.id) {
        await records.recordRejectedAction(
          deps,
          binding,
          input,
          "stale_screenshot",
          "引用的截图不是最新观察；请使用最近一次截图或重新观察",
        );
        throw new PersistenceError("conflict", "引用的截图已过期，请重新观察后再执行动作");
      }
      const fits = assertActionFitsDisplay(converted, {
        width: source.width,
        height: source.height,
      });
      if (!fits.ok) {
        await records.recordRejectedAction(
          deps,
          binding,
          input,
          "coordinate_out_of_bounds",
          fits.errors.join("; "),
        );
        throw new PersistenceError(
          "validation_failed",
          `动作坐标超出当前显示范围：${fits.errors.join("; ")}`,
        );
      }
    }
    const step = await guards.consumeStep(deps, binding, policy);
    const actionRow = await records.insertAction(deps, binding, actionId, converted, source);
    // Every step after the row exists must settle it. Abort, a binding change,
    // an approval failure or a thrown Guest error would otherwise leave the
    // action in pending_approval forever.
    try {
      const needsApproval = policy.approvalActionTypes.includes(action.type);
      if (needsApproval) {
        return await runWithApproval(
          deps,
          token,
          binding,
          policy,
          actionRow,
          converted,
          signal,
          input.timeoutMs,
        );
      }
      signal?.throwIfAborted();
      const current = await guards.requireBinding(deps, token, ["running"]);
      return await executeAction(
        deps,
        token,
        current,
        policy,
        actionRow,
        converted,
        step,
        false,
        input.timeoutMs,
        signal,
      );
    } catch (error) {
      await records.abandonAction(deps, actionRow.id, error);
      throw error;
    }
  });
}

async function runWithApproval(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  binding: TaskBinding,
  policy: CuaPolicy,
  actionRow: ActionRow,
  action: ComputerAction,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<CuaActionResult> {
  await deps.tasks.transition(binding.task.id, "waiting_approval", {
    summary: `等待人工批准 ${action.type} 动作`,
  });
  let approval: CuaApprovalRecord;
  try {
    approval = await deps.approvals.request({
      taskId: binding.task.id,
      workerId: binding.workerId,
      actionId: actionRow.id,
      actionType: action.type,
      executionAttempt: binding.executionAttempt,
      action,
      contextSummary: approvalSummary(binding.task, action),
      timeoutMs: policy.approvalTimeoutMs,
    });
  } catch (error) {
    const current = await deps.tasks.get(binding.task.id);
    if (current?.status === "waiting_approval") {
      await deps.tasks.transition(binding.task.id, "running", {
        summary: "审批请求创建失败，动作未执行",
      });
    }
    await records.updateActionFailure(
      deps,
      actionRow.id,
      "approval_request_failed",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  await deps.db
    .updateTable("cua_actions")
    .set({ status: "pending_approval", approval_id: approval.id })
    .where("id", "=", actionRow.id)
    .execute();

  const remaining = Math.max(0, new Date(approval.expiresAt).getTime() - deps.now().getTime());
  const resolved = await deps.approvals.waitForResolution(
    approval.id,
    remaining,
    signal,
    async () => {
      const task = await deps.tasks.get(binding.task.id);
      if (!task || !["running", "waiting_approval"].includes(task.status)) return false;
      const execution = await guards.execution(deps, binding.task.id);
      if (
        !execution ||
        execution.endedAt ||
        execution.executionAttempt !== binding.executionAttempt
      ) {
        return false;
      }
      return new Date(execution.deadlineAt).getTime() > deps.now().getTime();
    },
  );
  const task = await deps.tasks.get(binding.task.id);
  if (resolved.status !== "approved") {
    if (task && task.status === "waiting_approval") {
      await deps.tasks.transition(binding.task.id, "running", {
        summary: `审批 ${resolved.status}：${action.type} 动作未执行`,
      });
    }
    const code =
      resolved.status === "rejected"
        ? "approval_rejected"
        : resolved.status === "timed_out"
          ? "approval_timeout"
          : "approval_cancelled";
    await records.updateActionFailure(
      deps,
      actionRow.id,
      code,
      `审批${resolved.status}，动作未执行`,
    );
    throw new PersistenceError(
      resolved.status === "timed_out" ? "conflict" : "forbidden",
      `人工审批${resolved.status === "rejected" ? "被拒绝" : resolved.status === "timed_out" ? "超时" : "已取消"}，${action.type} 动作未执行`,
    );
  }
  if (
    resolved.executionAttempt !== binding.executionAttempt ||
    !resolved.resolvedAt ||
    resolved.resolvedAt > resolved.expiresAt ||
    deps.now().toISOString() > resolved.expiresAt
  ) {
    await records.updateActionFailure(
      deps,
      actionRow.id,
      "approval_timeout",
      "审批已过期，动作未执行",
    );
    throw new PersistenceError("conflict", "审批已过期，动作未执行");
  }
  // Approval can resolve after the caller disconnected or the execution
  // deadline elapsed; both must stop the sensitive action before dispatch.
  signal?.throwIfAborted();
  const approvedExecution = await guards.execution(deps, binding.task.id);
  if (
    !approvedExecution ||
    approvedExecution.endedAt ||
    approvedExecution.executionAttempt !== binding.executionAttempt
  ) {
    await records.updateActionFailure(
      deps,
      actionRow.id,
      "execution_superseded",
      "审批通过时任务执行代际已变化，动作未执行",
    );
    throw new PersistenceError("conflict", "任务执行代际已变化，动作未执行");
  }
  if (new Date(approvedExecution.deadlineAt).getTime() <= deps.now().getTime()) {
    await guards.blockTask(
      deps,
      binding.task,
      "cua_execution_timeout",
      "任务超过最大执行时间，审批动作未执行",
    );
    await records.updateActionFailure(
      deps,
      actionRow.id,
      "cua_execution_timeout",
      "审批通过时任务已超过最大执行时间，动作未执行",
    );
    throw new PersistenceError("conflict", "任务超过最大执行时间，动作未执行");
  }
  if (!task || task.status !== "waiting_approval") {
    await records.updateActionFailure(
      deps,
      actionRow.id,
      "task_not_running",
      "审批通过时任务已不在等待状态",
    );
    throw new PersistenceError("conflict", "审批通过时任务已取消或结束，动作未执行");
  }
  const approvedSource = await observe.sourceShot(deps, actionRow);
  if (approvedSource) {
    const desktop = await deps.guest.desktop(binding.vmId);
    signal?.throwIfAborted();
    if (desktop.width !== approvedSource.width || desktop.height !== approvedSource.height) {
      await deps.tasks.transition(binding.task.id, "running", {
        summary: "审批期间分辨率变化，动作未执行",
      });
      await guards.updateExecution(deps, binding, { requires_observation: 1 });
      await records.updateActionFailure(
        deps,
        actionRow.id,
        "screen_changed_before_execution",
        "审批期间显示分辨率变化，拒绝执行旧坐标",
      );
      throw new PersistenceError("conflict", "审批期间显示分辨率变化，请重新观察后重试");
    }
  }
  await deps.tasks.transition(binding.task.id, "running", {
    summary: `人工已批准 ${action.type} 动作`,
  });
  const current = await guards.requireBinding(deps, token, ["running"]);
  return executeAction(
    deps,
    token,
    current,
    policy,
    { ...actionRow, status: "pending_approval" },
    action,
    0,
    true,
    timeoutMs,
    signal,
  );
}

async function executeAction(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  binding: TaskBinding,
  policy: CuaPolicy,
  actionRow: ActionRow,
  action: ComputerAction,
  step: number,
  approved = false,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<CuaActionResult> {
  if (
    timeoutMs !== undefined &&
    (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
  ) {
    throw new PersistenceError("validation_failed", "动作超时必须为 1～30000 毫秒");
  }
  // Final fence before dispatching input: cancellation, expiry, a retry, or
  // human takeover may all have happened while approval/observation awaited.
  signal?.throwIfAborted();
  const current = await guards.requireBinding(deps, token, ["running"]);
  const currentExecution = await guards.execution(deps, current.task.id);
  if (
    !currentExecution ||
    currentExecution.endedAt ||
    currentExecution.executionAttempt !== current.executionAttempt
  ) {
    throw new PersistenceError("conflict", "任务执行代际已变化，动作未执行");
  }
  if (new Date(currentExecution.deadlineAt).getTime() <= deps.now().getTime()) {
    await guards.blockTask(
      deps,
      current.task,
      "cua_execution_timeout",
      "任务超过最大执行时间，动作未执行",
    );
    throw new PersistenceError("conflict", "任务超过最大执行时间，动作未执行");
  }
  const started = performance.now();
  let guestResult: { actionId: string; ok: boolean; error?: string };
  try {
    guestResult = await deps.guest.input(current.vmId, {
      leaseId: current.leaseId,
      actionId: actionRow.id,
      action: toGuestAction(action),
      ...(action.type === "wait" || action.type === "screenshot"
        ? {}
        : { timeoutMs: timeoutMs ?? 30_000 }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await records.updateActionFailure(deps, actionRow.id, "guest_input_failed", message);
    if (error instanceof PersistenceError && error.code === "lease_conflict") {
      await guards.blockTask(
        deps,
        current.task,
        "human_control_active",
        "人工已接管该 VM，Computer Use 动作被拒绝",
      );
    }
    await guards.blockForHumanRequired(deps, current.task, error);
    throw error;
  }
  // The input has been dispatched and cannot be undone. Re-check the
  // generation before attributing the resulting screen to this action.
  let afterBinding: TaskBinding;
  try {
    afterBinding = await guards.requireBinding(deps, token, ["running"]);
  } catch (error) {
    await records.updateActionFailure(
      deps,
      actionRow.id,
      "execution_superseded",
      "动作已派发，但任务执行代际在返回前已变化；结果未写入新代际",
    );
    throw error;
  }
  const executedAt = deps.now();
  const captured = await observe.captureAfter(deps, afterBinding);
  const after = captured?.record ?? null;
  const source = await observe.sourceShot(deps, actionRow);
  const { duplicateStreak, noProgressStreak } = await guards.recordActionProgress(
    deps,
    afterBinding,
    action,
    source,
    after,
    executedAt,
  );
  const displayChanged = Boolean(
    after && source && (after.width !== source.width || after.height !== source.height),
  );
  const result = {
    ok: guestResult.ok,
    guestActionId: guestResult.actionId,
    afterScreenshotId: after?.id ?? null,
    displayChanged,
    approved,
    step,
  };
  await deps.db
    .updateTable("cua_actions")
    .set({
      status: guestResult.ok ? "executed" : "failed",
      result_json: JSON.stringify(result),
      executed_at: executedAt.toISOString(),
      duration_ms: Math.round(performance.now() - started),
      error_code: guestResult.ok ? null : "guest_action_failed",
      error_message: guestResult.error ?? null,
      after_screenshot_id: after?.id ?? null,
    })
    .where("id", "=", actionRow.id)
    .execute();

  if (!guestResult.ok) {
    throw new PersistenceError(
      "unavailable",
      `Guest 动作执行失败：${guestResult.error ?? "unknown"}`,
    );
  }
  await guards.assertActionStreaks(deps, afterBinding, policy, duplicateStreak, noProgressStreak);
  if (!after) {
    throw new PersistenceError("unavailable", "动作已执行，但无法重新捕获屏幕状态");
  }
  return {
    taskId: afterBinding.task.id,
    actionId: actionRow.id,
    status: guestResult.ok ? "executed" : "failed",
    ok: guestResult.ok,
    screenshotId: after.id,
    afterScreenshot: {
      screenshotId: after.id,
      width: after.width,
      height: after.height,
      dpi: after.dpi ?? 96,
      scaleFactor: after.scaleFactor ?? 1,
      // The base64 captured after the action is returned directly; the PNG is
      // already on disk, so reading it back only to re-encode it is wasted.
      dataBase64: captured!.dataBase64,
    },
  };
}
