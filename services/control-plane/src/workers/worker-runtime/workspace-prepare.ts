import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeGuestWorkspacePath, isWindowsGuestPath } from "@agent-in-box/domain";
import { PersistenceError } from "../../persistence/errors";
import { joinGuestPath } from "../../tasks/task-file-paths";
import type { WorkerGuestConnection, WorkerGuestTarget, WorkerRuntimeContext } from "./types";

export interface EnsureExecutionWorkspaceInput {
  connection: WorkerGuestConnection;
  target: WorkerGuestTarget;
  projectId: string;
  vmId: string;
  osFamily: string;
  isSsh: boolean;
  workspacePath: string;
}

/**
 * Creates/prepares the binding workspace on the target and resolves its real
 * path so Worker Pi cwd (spec.workspacePath), system prompt, SSH Workspace Broker
 * workspaceRoot and staged task directories all use the exact same directory.
 * Legacy runtimes fall back to Guest Agent's verified parent-creating upload.
 */
export async function ensureExecutionWorkspace(
  ctx: WorkerRuntimeContext,
  input: EnsureExecutionWorkspaceInput,
): Promise<string> {
  let normalized: string;
  try {
    normalized = normalizeGuestWorkspacePath(input.workspacePath);
  } catch (error) {
    throw new PersistenceError(
      "validation_failed",
      `项目绑定工作目录无效：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (input.isSsh) {
    const bridge = ctx.sshTargets;
    if (!bridge) return normalized;
    if (typeof bridge.ensureWorkspaceReady === "function") {
      const ready = await bridge.ensureWorkspaceReady(input.vmId, normalized, {
        create: true,
        ensureConnected: false,
      });
      const candidate = ready.path?.trim() || normalized;
      const canonical = normalizePosixCanonical(candidate, normalized);
      await persistCanonicalBinding(ctx, input, normalized, canonical);
      return canonical;
    }
    // Lightweight SSH bridge without workspace preflight support (tests/legacy bridge).
    return normalized;
  }

  if (typeof input.connection.prepareWorkspace === "function") {
    try {
      const prepared = await input.connection.prepareWorkspace({
        path: normalized,
        create: true,
      });
      // prepareWorkspace ran on the target runtime itself and resolved realpath;
      // its result is authoritative. Do not reject based on path style vs
      // vm.osFamily: host-simulated targets (e.g. smoke VMs on a Windows host)
      // legitimately bind a host-native directory path.
      const canonical = normalizeGuestWorkspacePath(prepared.path);
      await persistCanonicalBinding(ctx, input, normalized, canonical);
      return canonical;
    } catch (error) {
      if (!isMissingWorkspaceFsRoute(error)) {
        throw new PersistenceError(
          "validation_failed",
          `工作目录在目标内不可用：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Older Guest Worker runtime (real client, server route 404): create
      // parents via Guest Agent's verified parent-creating upload.
      await createWorkspaceViaGuestAgent(ctx, input.vmId, input.osFamily, normalized);
    }
  }

  // Lightweight fake connection in tests without prepareWorkspace: unchanged.
  return normalized;
}

function normalizePosixCanonical(candidate: string, fallback: string): string {
  try {
    const normalized = normalizeGuestWorkspacePath(candidate);
    return isWindowsGuestPath(normalized) || !normalized.startsWith("/") ? fallback : normalized;
  } catch {
    return fallback;
  }
}

async function persistCanonicalBinding(
  ctx: WorkerRuntimeContext,
  input: EnsureExecutionWorkspaceInput,
  previous: string,
  canonical: string,
): Promise<void> {
  if (canonical === previous) return;
  try {
    await ctx.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: canonical })
      .where("project_id", "=", input.projectId)
      .where("vm_id", "=", input.vmId)
      .where("guest_workspace_path", "=", previous)
      .execute();
  } catch (error) {
    ctx.logger.warn(
      `同步绑定真实路径失败（继续使用会话目录）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function createWorkspaceViaGuestAgent(
  ctx: WorkerRuntimeContext,
  vmId: string,
  osFamily: string,
  workspace: string,
): Promise<void> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "aib-ws-init-")).catch(() => null);
  if (!tempDir) return;
  try {
    const content = Buffer.from("agent-in-box workspace\n", "utf8");
    const sourcePath = path.join(tempDir, `workspace-init-${randomUUID()}`);
    await writeFile(sourcePath, content, { mode: 0o600 });
    const sha256 = createHash("sha256").update(content).digest("hex");
    const markerDir = joinGuestPath(workspace, ".agent-in-box", osFamily);
    const guestPath = joinGuestPath(markerDir, "workspace-init", osFamily);
    await ctx.guest.uploadFile(vmId, {
      sourcePath,
      guestPath,
      sha256,
      sizeBytes: content.byteLength,
    });
  } catch (error) {
    throw new PersistenceError(
      "unavailable",
      `无法为该项目创建虚拟机隔离工作目录（${workspace}）：${error instanceof Error ? error.message : String(error)}。请确认目录位于虚拟机默认工作区内，或升级 Guest Agent / Worker 运行时。`,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function isMissingWorkspaceFsRoute(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const code = (error as { code?: unknown } | null)?.code;
  return status === 404 || code === "workspace_fs_unsupported";
}
