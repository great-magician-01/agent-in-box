import type { HumanVerificationRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { redactText } from "../../security/redaction";
import type { CuaTokenContext } from "../cua-token.service";
import type { CuaExecutionDeps } from "./context";
import {
  blockTask,
  execution,
  finishExecution,
  requireBinding,
  updateExecution,
  withTaskLock,
} from "./guards";
import { latestScreenshot, screenshotRecord } from "./observe";
import type { HumanVerificationRequestInput } from "./types";

/**
 * The multimodal Worker model decided that the current screen needs the
 * human's identity/device. The host does not re-classify the screenshot; it
 * records the model's reasoning and hands the task to the human while keeping
 * the VM execution slot reserved.
 */
export async function requestHumanVerification(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  input: HumanVerificationRequestInput,
): Promise<HumanVerificationRecord> {
  const binding = await requireBinding(deps, token, ["running"]);
  return withTaskLock(deps, binding.task.id, async () => {
    const reason = typeof input?.reason === "string" ? redactText(input.reason).trim() : "";
    if (!reason || reason.length > 1000) {
      throw new PersistenceError("validation_failed", "人工处理说明必须为 1～1000 个字符");
    }
    const screenshotId = typeof input?.screenshotId === "string" ? input.screenshotId.trim() : "";
    if (!screenshotId) {
      throw new PersistenceError("validation_failed", "请求人工处理前必须先观察 VM 屏幕");
    }
    const source = await screenshotRecord(
      deps,
      binding.task.id,
      screenshotId,
      binding.executionAttempt,
    );
    const latest = await latestScreenshot(deps, binding.task.id, binding.executionAttempt);
    if (!latest || latest.id !== source.id) {
      throw new PersistenceError("conflict", "引用的截图不是最新观察；请重新观察后再请求人工处理");
    }
    const desktop = await deps.guest.desktop(binding.vmId);
    if (desktop.width !== source.width || desktop.height !== source.height) {
      await updateExecution(deps, binding, { requires_observation: 1 });
      throw new PersistenceError(
        "conflict",
        "显示分辨率已变化，截图已失效；请重新观察后再请求人工处理",
      );
    }
    const current = await execution(deps, binding.task.id);
    if (!current) throw new PersistenceError("conflict", "任务没有执行状态记录");
    if (new Date(current.deadlineAt).getTime() <= deps.now().getTime()) {
      await blockTask(
        deps,
        binding.task,
        "cua_execution_timeout",
        "任务超过最大执行时间，人工处理请求被拒绝",
      );
      throw new PersistenceError("conflict", "任务超过最大执行时间，人工处理请求被拒绝");
    }
    let record: HumanVerificationRecord;
    try {
      record = await deps.tasks.beginHumanVerification({
        taskId: binding.task.id,
        workerId: binding.workerId,
        vmId: binding.vmId,
        executionAttempt: binding.executionAttempt,
        reason,
        screenshotId: source.id,
      });
    } catch (error) {
      if (
        error instanceof PersistenceError &&
        typeof error.details === "object" &&
        error.details !== null &&
        (error.details as { code?: unknown }).code === "human_verification_limit"
      ) {
        await blockTask(
          deps,
          binding.task,
          "human_verification_limit",
          "人工处理请求次数已达上限，任务已停止以避免 Worker 继续操作验证页面",
        );
      }
      throw error;
    }
    await finishExecution(deps, binding.task.id, "waiting_human", binding.executionAttempt);
    return record;
  });
}
