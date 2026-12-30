import { isWorkspaceTraceActionType } from "@agent-in-box/protocol";
import { redactText } from "../security/redaction";

/**
 * Approval details safe to show in the local UI. Only workspace action types are
 * exposed (never CUA type_text payloads, which may contain passwords/OTPs).
 */
export function workspaceApprovalDetail(
  actionType: string,
  actionJson: string,
): Record<string, unknown> | undefined {
  if (!isWorkspaceTraceActionType(actionType)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(actionJson);
  } catch {
    return { kind: "workspace", tool: actionType };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "workspace", tool: actionType };
  }
  const obj = parsed as Record<string, unknown>;
  const detail: Record<string, unknown> = {
    kind: "workspace",
    tool: typeof obj.tool === "string" ? obj.tool : actionType,
  };
  for (const key of ["command", "path", "cwd", "preview"] as const) {
    if (typeof obj[key] === "string") {
      detail[key] = redactText((obj[key] as string).slice(0, 16_000));
    }
  }
  for (const key of ["sizeBytes", "exitCode"] as const) {
    if (typeof obj[key] === "number" && Number.isFinite(obj[key])) detail[key] = obj[key];
  }
  if (typeof obj.sha256 === "string" && /^[a-f0-9]{64}$/i.test(obj.sha256))
    detail.sha256 = obj.sha256.toLowerCase();
  return detail;
}
