import path from "node:path";
import { isSafeAbsoluteGuestPath, isWindowsGuestPath } from "@agent-in-box/domain";
import { PersistenceError } from "../persistence/errors";

/** Longest Guest path accepted by isSafeAbsoluteGuestPath (also Windows-safe). */
export const MAX_GUEST_TASK_PATH_LENGTH = 240;

export type GuestTaskDirectoryKind = "inputs" | "outputs";

/**
 * Task directories live directly under the project workspace:
 * `<workspace>/.agent-in-box/tasks/<taskId>/{inputs,outputs}`.
 * Keeping the layout compact leaves room for long workspace paths inside the
 * 240-character Guest path limit.
 */
export function guestTaskDirectory(
  workspace: string,
  osFamily: string,
  taskId: string,
  kind: GuestTaskDirectoryKind,
): string {
  return joinGuestPath(
    joinGuestPath(joinGuestPath(workspace, ".agent-in-box", osFamily), "tasks", osFamily),
    `${taskId}/${kind}`,
    osFamily,
  );
}

/** Extracts a safe extension (`.png`, `.pdf`) or an empty string. */
export function guestFileExtension(originalName: string): string {
  const rawExtension = path.extname(originalName);
  return /^\.[A-Za-z0-9]{1,16}$/.test(rawExtension) ? rawExtension : "";
}

/**
 * Staged inputs use their stable attachment position instead of the 36-char
 * Inbox UUID, keeping long workspaces under the Guest path limit. The Worker
 * prompt still maps the original display name to this path.
 */
export function guestAttachmentPath(
  workspace: string,
  osFamily: string,
  taskId: string,
  position: number,
  originalName: string,
): string {
  const fileName = `${position}${guestFileExtension(originalName)}`;
  return joinGuestPath(
    guestTaskDirectory(workspace, osFamily, taskId, "inputs"),
    fileName,
    osFamily,
  );
}

export function joinGuestPath(parent: string, child: string, osFamily: string): string {
  const windows = osFamily === "windows" || isWindowsGuestPath(parent);
  const cleanChild = child.replace(/[\\/]+/g, windows ? "\\" : "/");
  const result = windows
    ? `${parent.replace(/[\\/]+$/, "")}\\${cleanChild}`
    : `${parent.replace(/\/+$/, "")}/${cleanChild}`;
  if (!isSafeAbsoluteGuestPath(result)) {
    throw new PersistenceError("validation_failed", "Guest 任务文件路径无效或过长");
  }
  return result;
}

/** Ensures worst-case task input paths (uuid + longest position + max extension) fit the 240 cap. */
export function assertWorkspaceTaskPathBudget(workspace: string, osFamily: string): void {
  try {
    guestAttachmentPath(
      workspace,
      osFamily,
      "00000000-0000-0000-0000-000000000000",
      8,
      "file.abcdefghijklmnop",
    );
  } catch {
    throw new PersistenceError(
      "validation_failed",
      `工作目录过长（${workspace.length} 字符）：为任务输入/产物子目录预留后需控制在 240 字符以内，请选择更短的目录`,
    );
  }
}
