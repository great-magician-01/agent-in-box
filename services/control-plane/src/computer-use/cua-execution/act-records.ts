import { randomUUID } from "node:crypto";
import type { ComputerAction } from "@agent-in-box/computer-use";
import type { CuaScreenshotRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { validateActionId } from "../cua-execution.policy";
import type { CuaExecutionDeps } from "./context";
import { display as readDisplay, screenshotBase64, screenshotRecord } from "./observe";
import type { ActionRow, CuaActionInput, CuaActionResult, TaskBinding } from "./types";

/**
 * Marks an action that never reached a terminal state as abandoned. A row
 * already executed or failed by the normal path is left untouched.
 */
export async function abandonAction(
  deps: CuaExecutionDeps,
  actionId: string,
  error: unknown,
): Promise<void> {
  const aborted = error instanceof Error && error.name === "AbortError";
  const code = aborted
    ? "client_aborted"
    : error instanceof PersistenceError
      ? error.code
      : "action_failed";
  const message = error instanceof Error ? error.message : String(error);
  await deps.db
    .updateTable("cua_actions")
    .set({
      status: aborted ? "cancelled" : "failed",
      error_code: code,
      error_message: message.slice(0, 1000),
    })
    .where("id", "=", actionId)
    .where("status", "in", ["pending", "pending_approval"])
    .execute();
}

export async function replayAction(
  deps: CuaExecutionDeps,
  actionId: string,
  binding: TaskBinding,
  action: ComputerAction,
): Promise<CuaActionResult | null> {
  const existing = await deps.db
    .selectFrom("cua_actions")
    .selectAll()
    .where("id", "=", actionId)
    .executeTakeFirst();
  if (!existing) return null;
  if (
    existing.task_id !== binding.task.id ||
    existing.execution_attempt !== binding.executionAttempt ||
    existing.action_json !== JSON.stringify(action)
  ) {
    throw new PersistenceError("conflict", "动作 ID 已用于其他任务、代际或参数");
  }
  if (existing.status !== "executed" || !existing.after_screenshot_id) {
    // An in-flight/failed/unknown outcome is never replayed as a new input.
    throw new PersistenceError("conflict", "原动作结果已保留，但未确认成功，不能重放输入");
  }
  const after = await screenshotRecord(
    deps,
    binding.task.id,
    existing.after_screenshot_id,
    binding.executionAttempt,
  );
  return {
    taskId: binding.task.id,
    actionId,
    status: "executed",
    ok: true,
    screenshotId: after.id,
    afterScreenshot: {
      screenshotId: after.id,
      width: after.width,
      height: after.height,
      dpi: after.dpi ?? 96,
      scaleFactor: after.scaleFactor ?? 1,
      dataBase64: await screenshotBase64(deps, binding.task.id, after.id),
    },
  };
}

export async function insertAction(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  actionId: string,
  action: ComputerAction,
  source: CuaScreenshotRecord | null,
): Promise<ActionRow> {
  const existing = await deps.db
    .selectFrom("cua_actions")
    .select("id")
    .where("id", "=", actionId)
    .executeTakeFirst();
  if (existing) throw new PersistenceError("conflict", "动作 ID 已被使用");
  const display = source
    ? {
        width: source.width,
        height: source.height,
        dpi: source.dpi,
        scaleFactor: source.scaleFactor,
      }
    : await readDisplay(deps, binding.vmId);
  await deps.db
    .insertInto("cua_actions")
    .values({
      id: actionId,
      task_id: binding.task.id,
      worker_id: binding.workerId,
      vm_id: binding.vmId,
      execution_attempt: binding.executionAttempt,
      lease_id: binding.leaseId,
      action_type: action.type,
      action_json: JSON.stringify(action),
      source_screenshot_id: source?.id ?? null,
      before_screenshot_id: source?.id ?? null,
      after_screenshot_id: null,
      display_json: JSON.stringify(display),
      status: "pending_approval",
      result_json: null,
      error_code: null,
      error_message: null,
      approval_id: null,
      created_at: deps.now().toISOString(),
      executed_at: null,
      duration_ms: null,
    })
    .execute();
  return {
    id: actionId,
    type: action.type,
    beforeScreenshotId: source?.id ?? null,
    status: "pending_approval",
  };
}

export async function recordRejectedAction(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  input: CuaActionInput,
  code: string,
  message: string,
): Promise<void> {
  const action = input.action;
  if (!action || typeof action.type !== "string") return;
  const actionId = validateActionId(input.actionId) ?? randomUUID();
  const screenshotId =
    input.screenshotId ?? ("screenshotId" in action ? action.screenshotId : undefined);
  let source: CuaScreenshotRecord | null = null;
  if (screenshotId) {
    try {
      source = await screenshotRecord(
        deps,
        binding.task.id,
        screenshotId,
        binding.executionAttempt,
      );
    } catch {
      source = null;
    }
  }
  try {
    // Rejected payloads are attacker-controlled. Keep only the action type
    // when a malformed request is oversized, so it cannot fill SQLite.
    const serialized = JSON.stringify(action);
    const safeAction =
      Buffer.byteLength(serialized, "utf8") > 32 * 1024
        ? ({ type: action.type } as ComputerAction)
        : action;
    await insertAction(deps, binding, actionId, safeAction, source ?? null);
  } catch {
    // A rejected attempt must never mask the original validation error.
    return;
  }
  await deps.db
    .updateTable("cua_actions")
    .set({ status: "blocked", error_code: code, error_message: message.slice(0, 2000) })
    .where("id", "=", actionId)
    .execute();
}

export async function updateActionFailure(
  deps: CuaExecutionDeps,
  actionId: string,
  code: string,
  message: string,
): Promise<void> {
  await deps.db
    .updateTable("cua_actions")
    .set({
      status: "failed",
      error_code: code,
      error_message: message.slice(0, 2000),
      executed_at: deps.now().toISOString(),
    })
    .where("id", "=", actionId)
    .execute();
}
