/**
 * Business rules that are independent of transport and persistence.
 * Keep this package free of NestJS, React, database drivers and OS process access.
 */

import type { ProjectVmBindingRecord, TaskStatus, WorkerStatus } from "@agent-in-box/protocol";

export interface TaskTransitionContext {
  hasVmLease: boolean;
  userApproved: boolean;
}

const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  created: ["waiting_resources", "waiting_vm", "queued", "cancelled", "blocked"],
  waiting_resources: ["waiting_vm", "queued", "cancelled", "blocked"],
  waiting_vm: ["waiting_resources", "queued", "cancelled", "blocked", "failed"],
  queued: ["running", "waiting_vm", "cancelled", "blocked"],
  running: [
    "waiting_approval",
    "waiting_human",
    "disconnected",
    "awaiting_acceptance",
    "completed",
    "failed",
    "cancelled",
    "blocked",
  ],
  waiting_approval: ["running", "disconnected", "blocked", "cancelled", "failed"],
  // The Worker turn is over; resuming starts a fresh turn through the queue.
  waiting_human: ["queued", "waiting_vm", "blocked", "cancelled", "failed"],
  blocked: ["created", "waiting_vm", "queued", "cancelled", "failed"],
  // The host lost contact with the target while the Worker turn continues
  // offline within its budget; only reconnect or evidence completion leave it.
  disconnected: ["running", "awaiting_acceptance", "cancelled"],
  // The Worker reported completion and entered the acceptance gate. Acceptance
  // completes it; rejection requeues it directly for rework without parking it
  // in blocked, or a human/system cancels or blocks it explicitly.
  awaiting_acceptance: ["completed", "blocked", "cancelled", "created", "queued", "waiting_vm"],
  completed: [],
  failed: ["created", "waiting_vm", "queued"],
  cancelled: [],
};

const WORKER_TRANSITIONS: Record<WorkerStatus, readonly WorkerStatus[]> = {
  starting: ["running", "idle", "failed"],
  running: ["idle", "failed"],
  idle: ["running", "archiving", "failed"],
  archiving: ["archived", "idle", "failed"],
  archived: ["restoring", "failed"],
  restoring: ["idle", "failed"],
  failed: ["starting", "archived"],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export function canTransitionWorker(from: WorkerStatus, to: WorkerStatus): boolean {
  return WORKER_TRANSITIONS[from].includes(to);
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TASK_TRANSITIONS[status].length === 0;
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new Error(`Illegal task transition: ${from} -> ${to}`);
  }
}

export interface VmLeaseRecord {
  id: string;
  vmId: string;
  owner: "worker" | "human";
  taskId: string | null;
  acquiredAt: string;
  expiresAt: string;
  preemptible: boolean;
}

export function isLeaseActive(lease: VmLeaseRecord, now: Date): boolean {
  return new Date(lease.expiresAt).getTime() > now.getTime();
}

/**
 * A project may bind several VMs, and several projects may share one VM.
 * Exactly one binding per project is marked primary when a project has any VM.
 */
export function validateBindings(bindings: readonly ProjectVmBindingRecord[]): string[] {
  const errors: string[] = [];
  const primaryCount = bindings.filter((binding) => binding.isPrimary).length;

  if (bindings.length > 0 && primaryCount !== 1) {
    errors.push(`Expected exactly one primary VM binding, found ${primaryCount}`);
  }

  const seenVmIds = new Set<string>();
  for (const binding of bindings) {
    if (seenVmIds.has(binding.vmId)) {
      errors.push(`Duplicate binding for VM ${binding.vmId}`);
    }
    seenVmIds.add(binding.vmId);
  }

  return errors;
}

export function normalizeQueuePriority(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(-100, Math.min(100, Math.trunc(value)));
}

/** Guest paths are configuration only; they are never host filesystem paths. */
export function isWindowsGuestPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value.trim());
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment === "..");
}

/**
 * Accepts both POSIX and Windows drive-absolute guest paths. UNC paths, device
 * paths, alternate data streams and parent segments are rejected so the same
 * value can be used by policy checks, workspace backups and the Guest Agent.
 */
export function isSafeAbsoluteGuestPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > 240 ||
    normalized.includes("\0") ||
    hasParentSegment(normalized)
  ) {
    return false;
  }
  if (normalized.startsWith("/")) {
    return !normalized.startsWith("//");
  }
  if (!isWindowsGuestPath(normalized)) {
    return false;
  }
  // Reject C:\path:stream and device namespaces after the drive prefix.
  return !normalized.slice(2).includes(":");
}

export function isGuestVolumeRoot(value: string): boolean {
  const normalized = value.trim().replace(/[\\/]+$/, "");
  return normalized === "/" || normalized === "" || /^[A-Za-z]:$/.test(normalized);
}

export function normalizeGuestWorkspacePath(value: string): string {
  const normalized = value.trim();
  if (!isSafeAbsoluteGuestPath(normalized) || isGuestVolumeRoot(normalized)) {
    throw new Error(
      "Guest workspace must be an absolute POSIX or Windows drive path without '..' or a filesystem root",
    );
  }
  if (normalized.startsWith("/")) {
    return normalized.replace(/\/+$/, "") || "/";
  }
  const drive = normalized.slice(0, 2).toUpperCase();
  const relative = normalized.slice(2).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = relative
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      // Win32 treats "work." and "work " as "work"; reject/normalize aliases.
      const trimmed = segment.replace(/[ .]+$/g, "");
      if (!trimmed) {
        throw new Error("Guest workspace path contains an invalid segment");
      }
      return trimmed;
    });
  return `${drive}\\${segments.join("\\")}`;
}

function normalizeGuestPathForCompare(value: string): { normalized: string; windows: boolean } {
  const windows = isWindowsGuestPath(value);
  const separated = windows ? value.trim().replace(/\\/g, "/") : value.trim();
  // Guest Agents clean paths with filepath.Clean before filesystem access. Apply
  // the equivalent safe subset here so aliases cannot bypass shared-workspace
  // conflict detection. Parent segments have already been rejected.
  const parts = separated.split("/").filter((segment) => segment !== "" && segment !== ".");
  let normalized: string;
  if (windows) {
    const drive = parts.shift() ?? "C:";
    const cleaned = parts.map((segment) => segment.replace(/[ .]+$/g, ""));
    normalized = `${drive}/${cleaned.join("/")}`;
  } else {
    normalized = `/${parts.join("/")}`;
  }
  return { normalized: windows ? normalized.toLowerCase() : normalized, windows };
}

export function guestPathsEqual(left: string, right: string): boolean {
  if (!isSafeAbsoluteGuestPath(left) || !isSafeAbsoluteGuestPath(right)) return false;
  const a = normalizeGuestPathForCompare(left);
  const b = normalizeGuestPathForCompare(right);
  return a.windows === b.windows && a.normalized === b.normalized;
}

/**
 * Case-insensitive containment for Windows paths and case-sensitive
 * containment for POSIX paths. Mixed path families never match.
 */
export function guestPathEqualsOrWithin(candidate: string, root: string): boolean {
  if (!isSafeAbsoluteGuestPath(candidate) || !isSafeAbsoluteGuestPath(root)) {
    return false;
  }
  const a = normalizeGuestPathForCompare(candidate);
  const b = normalizeGuestPathForCompare(root);
  if (a.windows !== b.windows) return false;
  return (
    a.normalized === b.normalized || a.normalized.startsWith(`${b.normalized.replace(/\/$/, "")}/`)
  );
}

export * from "./schedule";
export * from "./ssh";

/** Default writable workspace roots in standard Linux/Windows VM images. */
export const DEFAULT_VM_LINUX_WORKSPACE = "/home/aib-worker/workspace";
export const DEFAULT_VM_WINDOWS_WORKSPACE = "C:\\Users\\aib\\AgentInBox\\workspace";

export interface DefaultIsolatedWorkspaceInput {
  projectId: string;
  projectName?: string | null;
  osFamily: string;
  targetKind?: "vm" | "ssh" | string;
  /** Authorized default workspace root on an SSH target (isolated subdirs are created inside it). */
  targetDefaultWorkspacePath?: string | null;
  /** Legacy explicit project default; reused as base only when safe and writable for the target OS. */
  legacyDefaultGuestWorkspacePath?: string | null;
}

function isolatedProjectFolderName(
  projectName: string | null | undefined,
  projectId: string,
): string {
  const slug = (projectName ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20)
    .replace(/-+$/g, "");
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) throw new Error("项目标识不适用于工作目录");
  return `${slug || "project"}-${projectId}`;
}

/**
 * Deterministic per-project execution directory on a target:
 * - Linux VM: inside /home/aib-worker/workspace/projects/... (allowed by Worker systemd ReadWritePaths
 *   and Guest Agent workspace roots, and below policy root /home).
 * - Windows VM: inside C:\Users\aib\AgentInBox\workspace\projects\... (or a safe legacy Windows base).
 * - SSH: inside the target's explicitly authorized default workspace root.
 * Existing bindings never call this unless the caller explicitly requests a default path.
 */
export function defaultIsolatedWorkspacePath(input: DefaultIsolatedWorkspaceInput): string {
  const folder = isolatedProjectFolderName(input.projectName, input.projectId);
  if (input.targetKind === "ssh") {
    const root = (input.targetDefaultWorkspacePath ?? "").trim();
    let normalizedRoot: string;
    try {
      normalizedRoot = normalizeGuestWorkspacePath(root);
    } catch {
      throw new Error("SSH 目标尚未配置安全的默认工作目录，无法生成项目隔离目录");
    }
    if (isWindowsGuestPath(normalizedRoot) || !normalizedRoot.startsWith("/")) {
      throw new Error("SSH 目标默认工作目录必须是 POSIX 绝对路径");
    }
    return normalizeGuestWorkspacePath(`${normalizedRoot}/projects/${folder}`);
  }
  if (input.osFamily === "windows") {
    let base = DEFAULT_VM_WINDOWS_WORKSPACE;
    const legacy = (input.legacyDefaultGuestWorkspacePath ?? "").trim();
    if (legacy && isWindowsGuestPath(legacy)) {
      try {
        base = normalizeGuestWorkspacePath(legacy);
      } catch {
        base = DEFAULT_VM_WINDOWS_WORKSPACE;
      }
    }
    const joined = `${base.replace(/\\+$/g, "")}\\projects\\${folder}`;
    return normalizeGuestWorkspacePath(joined);
  }
  let base = DEFAULT_VM_LINUX_WORKSPACE;
  const legacy = (input.legacyDefaultGuestWorkspacePath ?? "").trim();
  if (legacy.startsWith("/")) {
    try {
      const normalized = normalizeGuestWorkspacePath(legacy);
      if (guestPathEqualsOrWithin(normalized, DEFAULT_VM_LINUX_WORKSPACE)) base = normalized;
    } catch {
      // Keep the sandbox-writable default base.
    }
  }
  return normalizeGuestWorkspacePath(`${base}/projects/${folder}`);
}

/** POSIX containment helper for target paths (canonical input expected). */
export function isPosixPathWithin(candidate: string, root: string): boolean {
  if (typeof candidate !== "string" || typeof root !== "string") return false;
  if (!candidate.startsWith("/") || !root.startsWith("/")) return false;
  if (candidate.split("/").includes("..") || root.split("/").includes("..")) return false;
  const clean = (value: string): string => {
    const parts = value.split("/").filter((part) => part !== "" && part !== ".");
    return `/${parts.join("/")}`;
  };
  const a = clean(candidate);
  const b = clean(root);
  return a === b || a.startsWith(`${b === "/" ? "" : b}/`);
}
export * from "./acceptance";
