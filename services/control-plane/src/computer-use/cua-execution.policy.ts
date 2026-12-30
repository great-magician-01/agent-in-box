import { convertComputerActionCoordinates, type ComputerAction } from "@agent-in-box/computer-use";
import type {
  ComputerActionType,
  TraceActionType,
  CuaActionRecord,
  CuaActionStatus,
  CuaCompleteRequest,
  CuaPolicy,
  CuaScreenshotKind,
  CuaScreenshotRecord,
  GuestInputAction,
  TaskRecord,
} from "@agent-in-box/protocol";
import { guestPathEqualsOrWithin, isSafeAbsoluteGuestPath } from "@agent-in-box/domain";
import { PersistenceError } from "../persistence/errors";

const WAIT_ACTION = new Set<ComputerActionType>(["wait"]);

export function isWaitAction(type: ComputerActionType): boolean {
  return WAIT_ACTION.has(type);
}

export function validateActionId(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) && value.length <= 128 ? value : null;
}

export function convertActionForDisplay(
  action: ComputerAction,
  source: Pick<CuaScreenshotRecord, "width" | "height"> | null,
): ComputerAction {
  return source ? convertComputerActionCoordinates(action, source.width, source.height) : action;
}

export function toGuestAction(action: ComputerAction): GuestInputAction {
  const {
    screenshotId: _screenshotId,
    coordinateSpace: _coordinateSpace,
    ...rest
  } = action as ComputerAction & {
    screenshotId?: string;
    coordinateSpace?: string;
  };
  void _screenshotId;
  void _coordinateSpace;
  return rest as unknown as GuestInputAction;
}

export function approvalSummary(task: TaskRecord, action: ComputerAction): string {
  let detail: string = action.type;
  if (action.type === "type_text")
    detail = `type_text(${action.text.length} 字符，内容已隐藏，避免 OTP/密码进入通知)`;
  if (action.type === "keypress") detail = `keypress(${action.keys.join("+")})`;
  if (action.type === "click" || action.type === "move") {
    detail = `${action.type}(${action.point.x},${action.point.y})`;
  }
  if (action.type === "drag") {
    detail = `drag(${action.from.x},${action.from.y} -> ${action.to.x},${action.to.y})`;
  }
  return `任务「${task.objective.slice(0, 120)}」请求执行 ${detail}`.slice(0, 1000);
}

export function validateCompletion(input: CuaCompleteRequest, policy: CuaPolicy): string | null {
  if (typeof input !== "object" || input === null) return "完成请求必须是对象";
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!summary || summary.length > 4000) return "完成摘要必须为 1～4000 个字符";
  if (!Array.isArray(input.evidence) || input.evidence.length === 0 || input.evidence.length > 8) {
    return "完成必须包含 1～8 项独立证据";
  }
  if (!input.evidence.some((item) => item.type !== "screenshot")) {
    return "截图只能作为辅助证据；请提供文件/进程校验，或请求人工验证目标状态";
  }
  if (!policy.credentials.allowInGuest && /api[_-]?key|secret|password/i.test(summary)) {
    return "完成摘要不得包含凭据信息";
  }
  if (
    input.artifacts !== undefined &&
    (!Array.isArray(input.artifacts) || input.artifacts.length > 8)
  ) {
    return "完成产物必须为最多 8 项的数组";
  }
  for (const artifact of input.artifacts ?? []) {
    if (typeof artifact !== "object" || artifact === null) return "产物项必须是对象";
    if (!isSafeAbsoluteGuestPath(artifact.path)) return "产物必须使用安全的 Guest 绝对路径";
    if (typeof artifact.sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(artifact.sha256)) {
      return "产物必须包含有效的 SHA-256";
    }
    if (!Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0) {
      return "产物必须包含有效的实际大小";
    }
    if (artifact.sizeBytes > policy.fileExchange.maxBytes) return "产物超过项目策略大小上限";
    if (
      artifact.name !== undefined &&
      (typeof artifact.name !== "string" || artifact.name.length > 180)
    ) {
      return "产物名称无效";
    }
    if (
      artifact.mediaType !== undefined &&
      (typeof artifact.mediaType !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,99}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,99}$/.test(
          artifact.mediaType,
        ))
    ) {
      return "产物媒体类型无效";
    }
  }
  for (const item of input.evidence) {
    if (typeof item !== "object" || item === null) return "证据项必须是对象";
    if (item.type === "screenshot") {
      if (typeof item.screenshotId !== "string" || !item.screenshotId)
        return "截图证据缺少 screenshotId";
      continue;
    }
    if (item.type === "file") {
      if (!isSafeAbsoluteGuestPath(item.path))
        return "文件证据必须使用安全的绝对 POSIX 或 Windows Guest 路径";
      if (item.sha256 !== undefined && !/^[a-fA-F0-9]{64}$/.test(item.sha256))
        return "文件证据 SHA-256 无效";
      if (
        item.sizeBytes !== undefined &&
        (!Number.isInteger(item.sizeBytes) || item.sizeBytes < 0)
      ) {
        return "文件证据大小无效";
      }
      continue;
    }
    if (item.type === "process") {
      if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 64) {
        return "进程证据名称无效";
      }
      continue;
    }
    return `不支持的证据类型：${String((item as { type?: unknown }).type)}`;
  }
  return null;
}

export function pathAllowed(candidate: string, roots: string[]): boolean {
  if (roots.length === 0) return false;
  return roots.some((root) => guestPathEqualsOrWithin(candidate, root));
}

const HUMAN_REQUIRED_GUEST_CODES = new Set(["session_locked", "secure_desktop"]);

export function isHumanRequiredGuestError(error: unknown): boolean {
  return (
    error instanceof PersistenceError &&
    typeof error.details === "object" &&
    error.details !== null &&
    HUMAN_REQUIRED_GUEST_CODES.has(
      String((error.details as { guestCode?: unknown }).guestCode ?? ""),
    )
  );
}

export function nextActionStreaks(input: {
  actionType: ComputerActionType;
  unchanged: boolean;
  previousSignature: string | null;
  signature: string;
  duplicateStreak: number;
  noProgressStreak: number;
}): { duplicateStreak: number; noProgressStreak: number; duplicate: boolean } {
  const duplicate =
    input.unchanged &&
    !isWaitAction(input.actionType) &&
    input.previousSignature === input.signature;
  return {
    duplicate,
    duplicateStreak: duplicate ? input.duplicateStreak + 1 : 0,
    noProgressStreak:
      input.unchanged && !isWaitAction(input.actionType) ? input.noProgressStreak + 1 : 0,
  };
}

export function toScreenshotRecord(row: {
  id: string;
  task_id: string;
  worker_id: string;
  vm_id: string;
  execution_attempt: number | null;
  kind: string;
  width: number;
  height: number;
  dpi: number | null;
  scale_factor: number | null;
  sha256: string;
  size_bytes: number;
  captured_at: string;
}): CuaScreenshotRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    workerId: row.worker_id,
    vmId: row.vm_id,
    executionAttempt: row.execution_attempt,
    kind: row.kind as CuaScreenshotKind,
    width: row.width,
    height: row.height,
    dpi: row.dpi,
    scaleFactor: row.scale_factor,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    capturedAt: row.captured_at,
  };
}

export function toActionRecord(row: {
  id: string;
  task_id: string;
  worker_id: string;
  vm_id: string;
  lease_id: string;
  execution_attempt: number | null;
  action_type: string;
  action_json: string;
  source_screenshot_id: string | null;
  before_screenshot_id: string | null;
  after_screenshot_id: string | null;
  display_json: string;
  status: string;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  approval_id: string | null;
  created_at: string;
  executed_at: string | null;
  duration_ms: number | null;
}): CuaActionRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    workerId: row.worker_id,
    vmId: row.vm_id,
    leaseId: row.lease_id,
    executionAttempt: row.execution_attempt,
    type: row.action_type as TraceActionType,
    action: safeJson(row.action_json),
    sourceScreenshotId: row.source_screenshot_id,
    beforeScreenshotId: row.before_screenshot_id,
    afterScreenshotId: row.after_screenshot_id,
    display: safeJson(row.display_json) as CuaActionRecord["display"],
    status: row.status as CuaActionStatus,
    result: row.result_json ? safeJson(row.result_json) : null,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    approvalId: row.approval_id,
    createdAt: row.created_at,
    executedAt: row.executed_at,
    durationMs: row.duration_ms,
  };
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}
