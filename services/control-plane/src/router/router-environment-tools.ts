// Controlled execution-environment tools for the Router.
//
// Every operation delegates to existing business services (VmService,
// GuestService, ProjectService, Ssh* services, ResourceManagerService,
// HostInspectionService, ImageService, AgentProfileService). The Router never
// receives a host shell, Supervisor/QMP access, raw SSH credentials or a raw SSH
// command channel. Tool handlers enforce `additionalProperties: false` at
// runtime and never auto-confirm SSH host-key (TOFU) challenges.

import net from "node:net";
import os from "node:os";
import {
  defaultIsolatedWorkspacePath,
  isGuestVolumeRoot,
  normalizeGuestWorkspacePath,
} from "@agent-in-box/domain";
import type {
  GuestAgentCapabilities,
  ProjectDetail,
  SshHostKeyView,
  SshProfileView,
  SshTargetInfo,
  VmEdition,
  VmInstanceView,
} from "@agent-in-box/protocol";
import type { AgentProfileService } from "../agents/agent-profile.service";
import type { HostInspectionService } from "../host/host-inspection.service";
import type { ImageService } from "../images/image.service";
import { PersistenceError } from "../persistence/errors";
import type { ProjectService } from "../projects/project.service";
import { autoStartDecision, isVmPowerStartable } from "../resources/resource-policy";
import type { ResourceManagerService } from "../resources/resource-manager.service";
import { isAllowedSshDestinationAddress, resolveSshTargetAddresses } from "../ssh/ssh-address";
import type { SshFileTransferService } from "../ssh/ssh-file-transfer.service";
import type { SshKnownHostService } from "../ssh/ssh-known-hosts";
import type { SshProfileService } from "../ssh/ssh-profile.service";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { redactErrorText } from "../security/redaction";
import { isLoopbackAddress } from "../security/outbound";
import type { GuestService } from "../vms/guest.service";
import type { VmService } from "../vms/vm.service";
import { assertWorkerModelForVm } from "../workers/worker-runtime/vm-capabilities";
import { assertTargetBrowserAvailable } from "../workers/worker-runtime/browser-capability";
import type { RouterWorkerToolContext, RouterWorkerToolSpec } from "./router-worker-tools";

export const ROUTER_ENVIRONMENT_TOOL_DEPS = Symbol("AGENT_IN_BOX_ROUTER_ENVIRONMENT_TOOL_DEPS");

export const ROUTER_ENVIRONMENT_TOOL_NAMES = [
  "list_execution_targets",
  "inspect_execution_target",
  "prepare_execution_target",
  "create_managed_vm",
  "connect_saved_ssh_target",
  "ensure_project_workspace",
  "check_execution_readiness",
] as const;

/** Environment tools with real persisted side effects (used by autonomy no-op detection). */
export const ROUTER_STATE_CHANGING_ENVIRONMENT_TOOLS = [
  "prepare_execution_target",
  "create_managed_vm",
  "connect_saved_ssh_target",
  "ensure_project_workspace",
] as const;

export interface RouterEnvironmentToolDeps {
  vms: Pick<VmService, "list" | "get" | "create" | "start" | "getRecord">;
  guest: Pick<GuestService, "version" | "heartbeat" | "capabilities">;
  projects: Pick<ProjectService, "get" | "bind" | "updateBinding">;
  sshProfiles: Pick<SshProfileService, "list" | "get">;
  sshTargets: SshTargetRuntimeService;
  knownHosts: Pick<SshKnownHostService, "list">;
  sshFiles: Pick<SshFileTransferService, "contextForTarget">;
  resources: Pick<ResourceManagerService, "report">;
  host: Pick<HostInspectionService, "inspect">;
  images: Pick<ImageService, "list" | "get">;
  agentProfiles?: Pick<AgentProfileService, "get" | "resolveModel">;
}

const MAX_ID_LENGTH = 200;
const MAX_LIST_LIMIT = 100;
const MAX_NAME_LENGTH = 64;
const GIB = 1024 * 1024 * 1024;
/** Router-created local QEMU VMs are bounded so the host is never overcommitted. */
const MAX_MANAGED_LOCAL_VMS = 8;
const MAX_VM_CPU_COUNT = 16;
const MAX_VM_MEMORY_GB = 32;
const MAX_VM_DISK_GB = 256;
const MIN_VM_DISK_GB = 20;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_TOOL_TEXT = 500;

/** Paths below these prefixes are never valid project workspaces. */
const FORBIDDEN_POSIX_SUBTREES = [
  "/proc",
  "/sys",
  "/dev",
  "/etc",
  "/boot",
  "/run",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
] as const;

/** Exact paths (subdirectories are allowed) that must never be a project workspace root. */
const FORBIDDEN_POSIX_ROOTS = [
  "/",
  "/usr",
  "/var",
  "/root",
  "/home",
  "/tmp",
  "/opt",
  "/mnt",
  "/media",
  "/srv",
] as const;

interface ReadinessBlocker {
  code: string;
  message: string;
  remediationTool: string | null;
}

interface ReadinessOptions {
  targetId: string;
  projectId?: string;
  agentProfileId?: string;
  requireDesktop?: boolean;
  requireBrowser?: boolean;
  requireWrite?: boolean;
  minMemoryBytes?: number;
}

interface EnsureWorkspaceResult {
  projectId: string;
  targetId: string;
  vmId: string;
  targetKind: "vm" | "ssh";
  created: boolean;
  updated: boolean;
  binding: {
    bindingId: string;
    guestWorkspacePath: string;
    isPrimary: boolean;
  };
  warnings: string[];
}

/** Optional SshTargetRuntimeService capability introduced alongside execution workspace preflight. */
interface SshWorkspaceProbeOutcome {
  path: string;
  writable: boolean;
  noexec: boolean;
  created: boolean;
  error: string | null;
}

type SshWorkspaceEnsureFn = (
  targetId: string,
  workspacePath?: string | null,
  options?: { create?: boolean; ensureConnected?: boolean },
) => Promise<{
  targetId: string;
  path: string;
  created: boolean;
  writable: boolean;
  noexec?: boolean;
}>;

interface FingerprintIssue {
  status: "untrusted" | "mismatch";
  host: string;
  port: number;
  keyType: string | null;
  fingerprint: string;
  expectedFingerprint: string | null;
  action: "confirm_host_key_in_ui" | "resolve_host_key_mismatch_in_ui";
  message: string;
}

export function environmentToolSpecs(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec[] {
  return [
    listExecutionTargets(deps),
    inspectExecutionTarget(deps),
    prepareExecutionTarget(deps),
    createManagedVm(deps),
    connectSavedSshTarget(deps),
    ensureProjectWorkspace(deps),
    checkExecutionReadiness(deps),
  ];
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function listExecutionTargets(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "list_execution_targets",
      description:
        "List existing execution targets (local managed QEMU VMs and saved SSH remote hosts) plus saved SSH connection profiles. Read-only; never connects to new hosts and never exposes host shell, Supervisor or credentials. Use before choosing an existing target to prepare or reuse.",
      parameters: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["all", "vm", "ssh"],
            description:
              "Filter targets: vm = local QEMU VMs only, ssh = SSH targets only, all (default).",
          },
          projectId: {
            type: "string",
            description: "Only include targets already bound to this project.",
          },
          includeSshProfiles: {
            type: "boolean",
            description:
              "Include saved SSH profiles (default true) so unlinked profiles can be connected.",
          },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIST_LIMIT },
        },
        additionalProperties: false,
      },
    },
    handler: async (rawArgs) => {
      const args = asArgs(rawArgs, ["kind", "projectId", "includeSshProfiles", "limit"]);
      const kind = optionalEnum(args, "kind", ["all", "vm", "ssh"] as const) ?? "all";
      const projectId = optionalId(args, "projectId");
      const includeSshProfiles = optionalBool(args, "includeSshProfiles") ?? true;
      const limit = optionalBoundedInt(args, "limit", 1, MAX_LIST_LIMIT) ?? MAX_LIST_LIMIT;

      const [list, profiles] = await Promise.all([
        deps.vms.list(),
        includeSshProfiles ? deps.sshProfiles.list() : Promise.resolve([]),
      ]);
      const targets = list.items
        .filter((view) => {
          const isSsh = view.vm.targetKind === "ssh";
          if (kind === "vm" && isSsh) return false;
          if (kind === "ssh" && !isSsh) return false;
          if (projectId && !view.boundProjects.some((item) => item.id === projectId)) {
            return false;
          }
          return true;
        })
        .slice(0, limit)
        .map((view) => compactTargetSummary(view, profiles));

      return {
        targets,
        sshProfiles: profiles.slice(0, limit).map(compactSshProfile),
        supervisor: list.supervisor,
        notes: [
          "目标 ID 与 vmId 相同；已授权 SSH 主机只能是 sshProfiles 中由用户预先保存的档案。",
          "首次连接未固定指纹的 SSH 主机会要求用户在界面确认指纹，Router 不能代为自动确认。",
          "check_execution_readiness 提供实时握手与项目绑定核验后的准确可用性。",
        ],
      };
    },
  };
}

function inspectExecutionTarget(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "inspect_execution_target",
      description:
        "Read one existing execution target's detailed state, workspace policy, pinned SSH host-key fingerprint (public fingerprint only) and optional live readiness. Read-only; does not start VMs, connect SSH or run commands.",
      parameters: {
        type: "object",
        properties: targetIdProperties({
          projectId: { type: "string" },
          agentProfileId: { type: "string" },
        }),
        additionalProperties: false,
      },
    },
    handler: async (rawArgs, context) => {
      context?.signal?.throwIfAborted();
      const args = asArgs(rawArgs, ["targetId", "vmId", "projectId", "agentProfileId"]);
      const targetId = resolveTargetId(args);
      const projectId = optionalId(args, "projectId");
      const agentProfileId = optionalId(args, "agentProfileId");
      const view = await deps.vms.get(targetId);
      const isSsh = view.vm.targetKind === "ssh";
      const [bindings, sshDetail, pinnedKeys] = await Promise.all([
        loadBindingDetails(deps, view),
        isSsh ? inspectSshTarget(deps, targetId, view.ssh ?? null) : Promise.resolve(null),
        isSsh ? deps.knownHosts.list().catch(() => [] as SshHostKeyView[]) : Promise.resolve([]),
      ]);
      const sshProfile = sshDetail?.profile ?? null;
      const pinned = sshProfile
        ? (pinnedKeys.find(
            (item) => item.host === sshProfile.host.toLowerCase() && item.port === sshProfile.port,
          ) ?? null)
        : null;
      const readiness = await safeReadiness(deps, {
        targetId,
        ...(projectId ? { projectId } : {}),
        ...(agentProfileId ? { agentProfileId } : {}),
      });
      return {
        target: {
          ...compactTargetSummary(view, sshProfile ? [sshProfile] : []),
          cpuCount: view.vm.cpuCount,
          memoryBytes: view.vm.memoryBytes,
          diskBytes: view.vm.diskBytes,
          imageId: view.vm.imageId,
          provisioning: {
            state: view.vm.provisioning.state,
            message: truncateOrNull(view.vm.provisioning.message, MAX_TOOL_TEXT),
          },
          scheduling: {
            canAutoStart: view.scheduling.canAutoStart,
            blockedReason: view.scheduling.blockedReason,
          },
          bindings,
          sharing: view.sharing,
          queueCount: view.queue.length,
          activeWorkerCount: view.activeWorkers.length,
        },
        ssh: sshDetail
          ? {
              profile: sshDetail.profileView,
              connection: sshDetail.connection,
              pinnedHostKey: pinned
                ? {
                    host: pinned.host,
                    port: pinned.port,
                    keyType: pinned.keyType,
                    fingerprint: pinned.fingerprint,
                    source: pinned.source,
                  }
                : null,
              defaultWorkspacePath: sshDetail.connection?.defaultWorkspacePath ?? null,
              additionalAllowedRoots: sshDetail.additionalAllowedRoots,
            }
          : null,
        readiness,
      };
    },
  };
}

function prepareExecutionTarget(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "prepare_execution_target",
      description:
        "Prepare an existing target for Workers: start a stopped local QEMU VM (subject to host memory budget and host reserve) or connect an existing SSH target using its saved profile. Never creates VMs or SSH profiles, never touches host shell, and stops at fingerprint confirmation when host-key TOFU is required (user must confirm in Settings UI). Pass projectId to also evaluate project binding readiness.",
      parameters: {
        type: "object",
        properties: targetIdProperties({
          projectId: { type: "string" },
          agentProfileId: { type: "string" },
          requireDesktop: { type: "boolean" },
          requireWrite: { type: "boolean" },
          waitForReady: {
            type: "boolean",
            description: "When true, poll readiness until ready or timeoutMs (default false).",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: MAX_WAIT_TIMEOUT_MS,
            description: `Bounded wait budget when waitForReady is true (default ${DEFAULT_WAIT_TIMEOUT_MS}).`,
          },
        }),
        additionalProperties: false,
      },
    },
    handler: async (rawArgs, context) => {
      const args = asArgs(rawArgs, [
        "targetId",
        "vmId",
        "projectId",
        "agentProfileId",
        "requireDesktop",
        "requireWrite",
        "waitForReady",
        "timeoutMs",
      ]);
      const targetId = resolveTargetId(args);
      const projectId = optionalId(args, "projectId");
      const agentProfileId = optionalId(args, "agentProfileId");
      const requireDesktop = optionalBool(args, "requireDesktop");
      const requireWrite = optionalBool(args, "requireWrite");
      const waitForReady = optionalBool(args, "waitForReady") ?? false;
      const timeoutMs =
        optionalBoundedInt(args, "timeoutMs", 1000, MAX_WAIT_TIMEOUT_MS) ?? DEFAULT_WAIT_TIMEOUT_MS;

      context?.signal?.throwIfAborted();
      const record = await deps.vms.getRecord(targetId);
      const readinessOptions: Omit<ReadinessOptions, "targetId"> = {
        ...(projectId ? { projectId } : {}),
        ...(agentProfileId ? { agentProfileId } : {}),
        ...(requireDesktop !== undefined ? { requireDesktop } : {}),
        ...(requireWrite !== undefined ? { requireWrite } : {}),
      };

      if (record.targetKind === "ssh") {
        const infoBefore = await deps.sshTargets.getInfo(targetId);
        const profile = await requireTargetSshProfile(deps, infoBefore, targetId);
        await assertSshEndpointAllowedForConnect(profile);
        const alreadyConnected = isSshTargetConnected(infoBefore);
        if (!alreadyConnected) {
          try {
            await deps.sshTargets.start(targetId);
          } catch (error) {
            context?.signal?.throwIfAborted();
            const issue = extractFingerprintIssue(error);
            if (issue) {
              const readiness = await safeReadiness(deps, {
                targetId,
                ...readinessOptions,
              });
              return {
                prepared: false,
                targetId,
                vmId: targetId,
                kind: "ssh",
                status:
                  issue.status === "untrusted"
                    ? "needs_fingerprint_confirmation"
                    : "fingerprint_mismatch",
                needsUserAction: issue.action,
                fingerprint: issue,
                ready: false,
                readiness,
                nextAction: issue.message,
              };
            }
            throw error;
          }
        }
        context?.signal?.throwIfAborted();
        // Ensure an already-bound workspace directory is present and writable
        // once the target is connected (subdirectory bindings made while
        // stopped were not created by ProjectService.bind or performConnect).
        let workspaceProbe: Record<string, unknown> | null = null;
        if (projectId) {
          const connectedNow = isSshTargetConnected(
            await deps.sshTargets.getInfo(targetId).catch(() => infoBefore),
          );
          if (connectedNow) {
            const boundPath = await findBoundWorkspacePath(deps, projectId, targetId);
            if (boundPath) {
              workspaceProbe = await ensureReadySshWorkspaceOnTarget(deps, targetId, boundPath);
            }
          }
        }
        const initialReadiness = await safeReadiness(deps, {
          targetId,
          ...readinessOptions,
        });
        if (waitForReady && !(initialReadiness.ready as boolean)) {
          const waited = await waitForTargetReadiness(
            deps,
            targetId,
            readinessOptions,
            timeoutMs,
            context,
          );
          return {
            prepared: waited.ready,
            targetId,
            vmId: targetId,
            kind: "ssh",
            status: waited.ready ? "ready" : "preparing",
            alreadyConnected,
            timedOut: !waited.ready,
            ready: waited.ready,
            workspaceProbe,
            readiness: waited,
          };
        }
        return {
          prepared: initialReadiness.ready,
          targetId,
          vmId: targetId,
          kind: "ssh",
          status: initialReadiness.ready ? "ready" : "preparing",
          alreadyConnected,
          ready: initialReadiness.ready,
          workspaceProbe,
          readiness: initialReadiness,
        };
      }

      const viewBefore = await deps.vms.get(targetId);
      const wasRunning = viewBefore.vm.powerState === "running";
      if (!wasRunning) {
        if (!isVmPowerStartable(viewBefore.vm.powerState)) {
          throw new PersistenceError(
            "conflict",
            `VM 当前状态 ${viewBefore.vm.powerState} 不能启动准备，请稍后再试`,
          );
        }
        const report = await deps.resources.report();
        const decision = autoStartDecision({
          requiredBytes: viewBefore.vm.memoryBytes,
          allocatedBytes: report.allocatedMemoryBytes,
          budgetBytes: report.effectiveBudgetBytes,
          freeMemoryBytes: report.freeMemoryBytes,
          hostReserveBytes: report.hostReserveBytes,
        });
        if (!decision.canStart) {
          throw new PersistenceError(
            "conflict",
            `宿主资源预算不足，未启动 VM：${decision.reason ?? "内存预算不足"}`,
            { reason: "resource_budget_exceeded" },
          );
        }
        await deps.vms.start(targetId);
      }
      context?.signal?.throwIfAborted();

      const initialReadiness = await safeReadiness(deps, {
        targetId,
        ...readinessOptions,
      });
      if (waitForReady && !(initialReadiness.ready as boolean)) {
        const waited = await waitForTargetReadiness(
          deps,
          targetId,
          readinessOptions,
          timeoutMs,
          context,
        );
        return {
          prepared: waited.ready,
          targetId,
          vmId: targetId,
          kind: "vm",
          alreadyRunning: wasRunning,
          started: !wasRunning,
          status: waited.ready ? "ready" : "preparing",
          timedOut: !waited.ready,
          ready: waited.ready,
          readiness: waited,
        };
      }
      return {
        prepared: initialReadiness.ready,
        targetId,
        vmId: targetId,
        kind: "vm",
        alreadyRunning: wasRunning,
        started: !wasRunning,
        status: initialReadiness.ready ? "ready" : "preparing",
        ready: initialReadiness.ready,
        readiness: initialReadiness,
      };
    },
  };
}

function createManagedVm(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "create_managed_vm",
      description:
        "Create a bounded local managed QEMU VM from an already downloaded and checksum-verified catalog image (built-in desktop or server edition). Only local QEMU VMs: never creates cloud/paid instances, SSH profiles, custom host seed images or arbitrary host paths. Enforces VM count cap, host virtualization readiness and host memory budget. Pass projectId to also bind a safe project workspace.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "1-64 character VM name (default: Router 托管 VM).",
          },
          edition: {
            type: "string",
            enum: ["desktop", "server"],
            description:
              "desktop includes GUI/Computer Use; server is headless Linux (default desktop).",
          },
          imageId: {
            type: "string",
            description:
              "Optional available verified catalog image ID. Omit to pick the local available built-in Linux image for the edition.",
          },
          cpuCount: {
            type: "integer",
            minimum: 1,
            maximum: MAX_VM_CPU_COUNT,
            description: "1-16 vCPU (default 2-4 depending on host CPU count).",
          },
          memoryGb: {
            type: "integer",
            minimum: 1,
            maximum: MAX_VM_MEMORY_GB,
            description: "1-32 GiB RAM (default 2/4/8 GiB depending on host total RAM).",
          },
          diskGb: {
            type: "integer",
            minimum: MIN_VM_DISK_GB,
            maximum: MAX_VM_DISK_GB,
            description: `Disk size in GiB (${MIN_VM_DISK_GB}-${MAX_VM_DISK_GB}, default 40).`,
          },
          projectId: {
            type: "string",
            description: "Optional existing project to bind after creation.",
          },
          guestWorkspacePath: {
            type: "string",
            description:
              "Optional guest workspace path used only with projectId; validated before VM creation.",
          },
          isPrimary: {
            type: "boolean",
            description: "Make the new binding primary for the project.",
          },
          start: {
            type: "boolean",
            description:
              "Start the VM immediately after creation (default false; use prepare_execution_target to start and prepare).",
          },
        },
        additionalProperties: false,
      },
    },
    handler: async (rawArgs, context) => {
      const args = asArgs(rawArgs, [
        "name",
        "edition",
        "imageId",
        "cpuCount",
        "memoryGb",
        "diskGb",
        "projectId",
        "guestWorkspacePath",
        "isPrimary",
        "start",
      ]);
      const name = optionalText(args, "name", MAX_NAME_LENGTH) ?? "Router 托管 VM";
      if (/[\r\n\0]/.test(name)) {
        throw new PersistenceError("validation_failed", "VM 名称不能包含控制字符");
      }
      const edition: VmEdition =
        optionalEnum(args, "edition", ["desktop", "server"] as const) ?? "desktop";
      const explicitImageId = optionalId(args, "imageId");
      const cpuCount =
        optionalBoundedInt(args, "cpuCount", 1, MAX_VM_CPU_COUNT) ?? defaultManagedCpuCount();
      const memoryGb =
        optionalBoundedInt(args, "memoryGb", 1, MAX_VM_MEMORY_GB) ?? defaultManagedMemoryGb();
      const diskGb = optionalBoundedInt(args, "diskGb", MIN_VM_DISK_GB, MAX_VM_DISK_GB) ?? 40;
      const projectId = optionalId(args, "projectId");
      const guestWorkspacePath = optionalText(args, "guestWorkspacePath", 240);
      if (guestWorkspacePath !== undefined && projectId === undefined) {
        throw new PersistenceError(
          "validation_failed",
          "guestWorkspacePath 只有同时提供 projectId 时才能使用",
        );
      }
      const isPrimary = optionalBool(args, "isPrimary");
      const start = optionalBool(args, "start") ?? false;

      context?.signal?.throwIfAborted();
      // Validate project up front so we never create a VM for an invalid project.
      if (projectId) await requireActiveProject(deps, projectId);

      const list = await deps.vms.list();
      if (!list.supervisor.available) {
        throw new PersistenceError(
          "unavailable",
          `VM Supervisor 不可用：${list.supervisor.message ?? "虚拟机运行组件尚未就绪"}`,
        );
      }
      const localVmCount = list.items.filter((item) => item.vm.targetKind !== "ssh").length;
      if (localVmCount >= MAX_MANAGED_LOCAL_VMS) {
        throw new PersistenceError(
          "conflict",
          `本地托管 VM 数量已达上限（${MAX_MANAGED_LOCAL_VMS} 台），请复用现有目标或先清理闲置 VM`,
          { reason: "managed_vm_limit_reached" },
        );
      }

      const image = explicitImageId
        ? await deps.images.get(explicitImageId)
        : await pickAvailableBuiltInImage(deps, edition);
      if (image.status !== "available" || !image.localPath || !image.verifiedAt) {
        throw new PersistenceError(
          "unavailable",
          `镜像 ${image.id} 尚未下载并通过完整性校验，不能创建 VM；请先在镜像页面完成下载校验`,
        );
      }
      // Validate explicit workspace path before any VM row is created.
      if (projectId && guestWorkspacePath !== undefined) {
        validateSafeWorkspacePath(guestWorkspacePath, image.osFamily);
      }

      const inspection = await deps.host.inspect(undefined, { fresh: true });
      if (!inspection.ready) {
        const failed = inspection.checks
          .filter((check) => check.status === "error" || check.status === "unknown")
          .map((check) => check.message)
          .slice(0, 3)
          .join("；");
        throw new PersistenceError(
          "unavailable",
          `宿主尚不满足本地虚拟机运行条件：${failed || "请先完成宿主虚拟化检查与设置"}`,
          { reason: "host_not_ready" },
        );
      }

      const report = await deps.resources.report();
      const requiredBytes = memoryGb * GIB;
      const decision = autoStartDecision({
        requiredBytes,
        allocatedBytes: report.allocatedMemoryBytes,
        budgetBytes: report.effectiveBudgetBytes,
        freeMemoryBytes: report.freeMemoryBytes,
        hostReserveBytes: report.hostReserveBytes,
      });
      if (!decision.canStart) {
        throw new PersistenceError(
          "conflict",
          `宿主资源预算不足，未创建 VM：${decision.reason ?? "内存预算不足"}`,
          { reason: "resource_budget_exceeded" },
        );
      }

      context?.signal?.throwIfAborted();
      // seedImagePath is deliberately never accepted or forwarded: image and
      // provisioning recipe come exclusively from the verified catalog image.
      const created = await deps.vms.create({
        name,
        imageId: image.id,
        cpuCount,
        memoryGb,
        diskGb,
        edition,
        provisioning: "auto",
      });
      const targetId = created.vm.id;
      const warnings: string[] = [];
      let started = false;
      let startError: string | null = null;

      if (start) {
        try {
          context?.signal?.throwIfAborted();
          await deps.vms.start(targetId);
          started = true;
        } catch (error) {
          // Never throw after the VM row exists: a blind retry by the model would
          // otherwise create duplicate VMs.
          startError = errorMessage(error);
          warnings.push(
            `VM 已创建但首次启动失败：${startError}；可调用 prepare_execution_target 重试启动`,
          );
        }
      }

      let binding: EnsureWorkspaceResult | null = null;
      let bindingError: string | null = null;
      if (projectId) {
        try {
          binding = await ensureWorkspaceForProject(deps, {
            projectId,
            targetId,
            ...(guestWorkspacePath !== undefined ? { guestWorkspacePath } : {}),
            ...(isPrimary !== undefined ? { isPrimary } : {}),
          });
        } catch (error) {
          bindingError = errorMessage(error);
          warnings.push(`VM 已创建，但项目绑定未完成：${bindingError}`);
        }
      }

      const readiness = await safeReadiness(deps, {
        targetId,
        ...(projectId ? { projectId } : {}),
      });
      const targetView = await deps.vms.get(targetId).catch(() => created);
      return {
        created: true,
        targetId,
        vmId: targetId,
        kind: "vm",
        name: targetView.vm.name,
        edition: targetView.vm.edition ?? edition,
        imageId: image.id,
        started,
        powerState: targetView.vm.powerState,
        binding,
        bindingError,
        warnings,
        ready: readiness.ready,
        readiness,
        nextAction: readiness.ready
          ? "可用 create_worker 在该目标上启动 Worker"
          : !started
            ? "调用 prepare_execution_target 启动并准备该 VM（首次 cloud-init 初始化需要一些时间）"
            : "调用 check_execution_readiness 查看剩余阻塞项（Guest 初始化与项目绑定完成后可启动 Worker）",
      };
    },
  };
}

function connectSavedSshTarget(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "connect_saved_ssh_target",
      description:
        "Ensure an execution target exists for a user-saved SSH profile and connect it (deploying/verifying the managed remote runtime via SshTargetRuntimeService). Only accepts a saved profileId: never accepts host, port, username, password or key arguments. Refuses loopback/host-local addresses. Never auto-confirms host keys: untrusted or changed fingerprints return needs_fingerprint_confirmation for the user to confirm in Settings UI. Optional projectId validates and ensures workspace binding BEFORE connecting (existing binding paths immutable; new SSH binding limited to target default directory or safe subdirectory), failing explicitly on violation.",
      parameters: {
        type: "object",
        properties: {
          profileId: {
            type: "string",
            description: "Existing user-saved SSH profile ID (from list_execution_targets).",
          },
          projectId: {
            type: "string",
            description: "Optional existing project to bind to the target.",
          },
          guestWorkspacePath: {
            type: "string",
            description:
              "Optional path used only with projectId: must equal the target's default workspace or be a safe subdirectory of it (never overrides an existing binding path).",
          },
          isPrimary: { type: "boolean" },
        },
        required: ["profileId"],
        additionalProperties: false,
      },
    },
    handler: async (rawArgs, context) => {
      const args = asArgs(rawArgs, ["profileId", "projectId", "guestWorkspacePath", "isPrimary"]);
      const profileId = requiredId(args, "profileId");
      const projectId = optionalId(args, "projectId");
      const guestWorkspacePath = optionalText(args, "guestWorkspacePath", 240);
      if (guestWorkspacePath !== undefined && !projectId) {
        throw new PersistenceError(
          "validation_failed",
          "guestWorkspacePath 只有同时提供 projectId 时才能使用",
        );
      }
      const isPrimary = optionalBool(args, "isPrimary");

      context?.signal?.throwIfAborted();
      if (projectId) await requireActiveProject(deps, projectId);
      const profile = await deps.sshProfiles.get(profileId);
      await assertSshEndpointAllowedForConnect(profile);

      // Never pass a model-supplied defaultWorkspacePath override here:
      // ensureTargetForProfile updates an existing target's default path when
      // one is supplied.
      const ensured = await deps.sshTargets.ensureTargetForProfile(profileId, {});
      const targetId = ensured.targetId;

      // Validate/ensure the project binding BEFORE opening any SSH connection.
      // Any path violation or existing-binding override throws explicitly —
      // never downgraded to a warning after a connection has been made.
      let binding: EnsureWorkspaceResult | null = null;
      if (projectId) {
        binding = await ensureWorkspaceForProject(deps, {
          projectId,
          targetId,
          ...(guestWorkspacePath !== undefined ? { guestWorkspacePath } : {}),
          ...(isPrimary !== undefined ? { isPrimary } : {}),
        });
      }

      const infoBefore = await deps.sshTargets.getInfo(targetId);
      const alreadyConnected = isSshTargetConnected(infoBefore);
      let connectedInfo: SshTargetInfo = infoBefore;

      if (!alreadyConnected) {
        try {
          connectedInfo = await deps.sshTargets.start(targetId);
        } catch (error) {
          context?.signal?.throwIfAborted();
          const issue = extractFingerprintIssue(error);
          if (issue) {
            return {
              connected: false,
              created: ensured.created,
              targetId,
              vmId: targetId,
              profileId,
              status:
                issue.status === "untrusted"
                  ? "needs_fingerprint_confirmation"
                  : "fingerprint_mismatch",
              needsUserAction: issue.action,
              fingerprint: issue,
              binding,
              ready: false,
              nextAction: issue.message,
            };
          }
          throw error;
        }
      }
      context?.signal?.throwIfAborted();

      // performConnect preflights only the target default directory. A safe
      // binding subdirectory chosen while disconnected must be ensured once
      // connected; reject noexec/unwritable mounts rather than reporting ready.
      let workspaceProbe: Record<string, unknown> | null = null;
      if (binding && isSshTargetConnected(connectedInfo)) {
        workspaceProbe = await ensureReadySshWorkspaceOnTarget(
          deps,
          targetId,
          binding.binding.guestWorkspacePath,
        );
      }

      const warnings: string[] = [];

      const [freshProfile, pinnedKeys, readiness] = await Promise.all([
        deps.sshProfiles.get(profileId).catch(() => profile),
        deps.knownHosts.list().catch(() => [] as SshHostKeyView[]),
        safeReadiness(deps, {
          targetId,
          ...(projectId ? { projectId } : {}),
        }),
      ]);
      const pinned =
        pinnedKeys.find(
          (item) =>
            item.host === freshProfile.host.toLowerCase() && item.port === freshProfile.port,
        ) ?? null;
      const connected = isSshTargetConnected(connectedInfo);
      return {
        connected,
        created: ensured.created,
        targetId,
        vmId: targetId,
        profileId,
        alreadyConnected,
        status: connected ? "connected" : connectedInfo.connectionPhase,
        progressMessage: truncateOrNull(connectedInfo.progressMessage, MAX_TOOL_TEXT),
        lastError: truncateOrNull(connectedInfo.lastError, MAX_TOOL_TEXT),
        hostKeyPinned: freshProfile.hostKeyPinned,
        pinnedFingerprint: pinned
          ? { keyType: pinned.keyType, fingerprint: pinned.fingerprint }
          : null,
        readOnly: freshProfile.readOnly,
        commandApproval: freshProfile.commandApproval,
        binding,
        workspaceProbe,
        warnings,
        ready: readiness.ready,
        readiness,
      };
    },
  };
}

function ensureProjectWorkspace(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "ensure_project_workspace",
      description:
        "Idempotently ensure a project-to-target workspace binding. Existing binding directories are NEVER modified by the model (only isPrimary can be promoted). When guestWorkspacePath is omitted on a NEW binding, a per-project isolated subdirectory is created (under /home/aib-worker/workspace/projects for Linux VM, or under the target's explicitly configured default workspace for SSH). Explicit guestWorkspacePath for a NEW SSH binding must equal the target's explicitly configured default workspace or be a safe subdirectory inside it (no adjacent prefixes, .., dot segments, repeated slashes or hidden credential directories such as .ssh/.aws); if the target lacks a safe default workspace root, this refuses with instructions for the user to configure it in SSH Settings. Never unbinds targets or widens additionalAllowedRoots.",
      parameters: {
        type: "object",
        properties: targetIdProperties({
          projectId: { type: "string" },
          guestWorkspacePath: {
            type: "string",
            description:
              "Optional guest directory; omit to create a per-project isolated directory. For SSH: must stay inside target's default workspace root (new binding only). For existing bindings: must match the already-bound path or be omitted.",
          },
          isPrimary: {
            type: "boolean",
            description: "Pass true to promote this binding to the project's primary target.",
          },
        }),
        required: ["projectId"],
        additionalProperties: false,
      },
    },
    handler: async (rawArgs, context) => {
      const args = asArgs(rawArgs, [
        "projectId",
        "targetId",
        "vmId",
        "guestWorkspacePath",
        "isPrimary",
      ]);
      const projectId = requiredId(args, "projectId");
      const targetId = resolveTargetId(args);
      const guestWorkspacePath = optionalText(args, "guestWorkspacePath", 240);
      const isPrimary = optionalBool(args, "isPrimary");
      context?.signal?.throwIfAborted();

      const result = await ensureWorkspaceForProject(deps, {
        projectId,
        targetId,
        ...(guestWorkspacePath !== undefined ? { guestWorkspacePath } : {}),
        ...(isPrimary !== undefined ? { isPrimary } : {}),
      });
      let workspaceProbe: Record<string, unknown> | null = null;
      if (result.targetKind === "ssh") {
        const info = await deps.sshTargets.getInfo(targetId).catch(() => null);
        if (isSshTargetConnected(info)) {
          workspaceProbe = await ensureReadySshWorkspaceOnTarget(
            deps,
            targetId,
            result.binding.guestWorkspacePath,
          );
        }
      }
      const readiness = await safeReadiness(deps, { projectId, targetId });
      return { ...result, workspaceProbe, ready: readiness.ready, readiness };
    },
  };
}

function checkExecutionReadiness(deps: RouterEnvironmentToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "check_execution_readiness",
      description:
        "Read-only live readiness check for an execution target: real Guest Agent version/heartbeat handshake for local VMs (never trusts DB power_state alone) plus, when otherwise ready and supported by this build, VmService.verifyExecution's real Worker RPC self-check (failures block executionReady; never returns screenshots or raw error details). SSH targets check verified connectionPhase + workerRpcHealthy, plus resource budget/headroom, optional project binding & effective workspace path policy with non-creating writability/noexec verification on connected SSH targets, and optional Agent profile/engine/model/browser compatibility. Never starts targets.",
      parameters: {
        type: "object",
        properties: targetIdProperties({
          projectId: { type: "string" },
          agentProfileId: { type: "string" },
          requireDesktop: { type: "boolean", description: "Require desktop/CUA availability." },
          requireBrowser: {
            type: "boolean",
            description:
              "Require usable browser support (SSH targets use the Worker browser preflight).",
          },
          requireWrite: { type: "boolean", description: "Fail if SSH profile is read-only." },
          minMemoryBytes: {
            type: "integer",
            minimum: 0,
            description: "Optional minimum available target memory in bytes.",
          },
        }),
        additionalProperties: false,
      },
    },
    handler: async (rawArgs, context) => {
      context?.signal?.throwIfAborted();
      const args = asArgs(rawArgs, [
        "targetId",
        "vmId",
        "projectId",
        "agentProfileId",
        "requireDesktop",
        "requireBrowser",
        "requireWrite",
        "minMemoryBytes",
      ]);
      const targetId = resolveTargetId(args);
      const projectId = optionalId(args, "projectId");
      const agentProfileId = optionalId(args, "agentProfileId");
      const requireDesktop = optionalBool(args, "requireDesktop");
      const requireBrowser = optionalBool(args, "requireBrowser");
      const requireWrite = optionalBool(args, "requireWrite");
      const minMemoryBytes = optionalBoundedInt(args, "minMemoryBytes", 0, 1024 * GIB);
      const result = await evaluateTargetReadiness(deps, {
        targetId,
        ...(projectId ? { projectId } : {}),
        ...(agentProfileId ? { agentProfileId } : {}),
        ...(requireDesktop !== undefined ? { requireDesktop } : {}),
        ...(requireBrowser !== undefined ? { requireBrowser } : {}),
        ...(requireWrite !== undefined ? { requireWrite } : {}),
        ...(minMemoryBytes !== undefined ? { minMemoryBytes } : {}),
      });
      context?.signal?.throwIfAborted();
      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// Readiness evaluation
// ---------------------------------------------------------------------------

async function evaluateTargetReadiness(
  deps: RouterEnvironmentToolDeps,
  options: ReadinessOptions,
): Promise<Record<string, unknown>> {
  const view = await deps.vms.get(options.targetId);
  const vm = view.vm;
  const isSsh = vm.targetKind === "ssh";
  const blockers: ReadinessBlocker[] = [];
  const warnings: string[] = [];
  const addBlocker = (code: string, message: string, remediationTool: string | null = null) => {
    blockers.push({ code, message, remediationTool });
  };

  const edition: VmEdition | null = isSsh ? null : (vm.edition ?? "desktop");
  const computerUse = isSsh ? false : edition !== "server";
  let running = vm.powerState === "running";
  let handshakeVerified = false;
  let guestReady: boolean | null = null;
  let desktopAvailable: boolean | null = null;
  let screenshotCapable: boolean | null = null;
  let inputCapable: boolean | null = null;
  let fileTransferCapable: boolean | null = null;
  let resourceAdmitted: boolean | null = null;
  let readOnly: boolean | null = null;
  let commandApproval: string | null = null;
  let connectionPhase: string | null = null;
  let workerRpcHealthy: boolean | null = null;
  let memoryTotalBytes: number | null = null;
  let memoryAvailableBytes: number | null = null;
  let guestProvisioningState: string | null = null;
  let targetDefaultWorkspace: string | null = null;
  let sshTargetConnected = false;

  if (isSsh) {
    const sshInfo = view.ssh ?? (await deps.sshTargets.getInfo(options.targetId).catch(() => null));
    const profile = sshInfo?.profileId
      ? await deps.sshProfiles.get(sshInfo.profileId).catch(() => null)
      : null;
    targetDefaultWorkspace = sshInfo?.defaultWorkspacePath ?? profile?.defaultWorkspacePath ?? null;
    connectionPhase = sshInfo?.connectionPhase ?? "unknown";
    workerRpcHealthy = sshInfo?.workerRpcHealthy ?? false;
    running = vm.powerState === "running" || sshInfo?.connectionPhase === "connected";
    const connected = isSshTargetConnected(sshInfo) && sshInfo?.workerRpcHealthy === true;
    sshTargetConnected = connected;
    handshakeVerified = connected;
    guestReady = connected;
    if (!connected) {
      const detail = sshInfo?.lastError ?? sshInfo?.progressMessage ?? null;
      addBlocker(
        sshInfo?.connectionPhase === "connected" ? "worker_rpc_unhealthy" : "ssh_not_connected",
        detail
          ? `SSH 目标未就绪：${truncate(detail, 240)}`
          : "SSH 目标未连接或远端 Worker RPC 未通过健康检查",
        sshInfo?.profileId ? "connect_saved_ssh_target" : "prepare_execution_target",
      );
    }
    if (profile) {
      readOnly = profile.readOnly;
      commandApproval = profile.commandApproval;
      const endpointProblem = sshEndpointBlockReason(profile.host);
      if (endpointProblem) {
        addBlocker("ssh_host_not_allowed", endpointProblem, null);
      }
      if (profile.readOnly) {
        warnings.push("该 SSH 档案为只读模式，文件写入与非只读命令会被策略拒绝。");
        if (options.requireWrite) {
          addBlocker("ssh_profile_read_only", "任务需要写入，但 SSH 档案为只读模式", null);
        }
      }
      if (profile.commandApproval === "all") {
        warnings.push("该 SSH 档案对全部远程命令要求审批（commandApproval=all）。");
      } else if (profile.commandApproval === "non_readonly") {
        warnings.push("该 SSH 档案对非只读远程命令要求审批（commandApproval=non_readonly）。");
      }
      if (!profile.hostKeyPinned) {
        warnings.push("该 SSH 主机指纹尚未固定到本地信任库；首次连接需在界面完成指纹确认。");
      }
      if (!sshInfo?.profileId) {
        addBlocker("ssh_profile_missing", "SSH 目标未关联连接档案", null);
      }
    } else {
      addBlocker("ssh_profile_missing", "SSH 目标连接档案不存在", null);
    }
    const remoteResources = await deps.sshTargets
      .targetResources(options.targetId)
      .catch(() => null);
    memoryTotalBytes = remoteResources?.memoryTotalBytes ?? null;
    memoryAvailableBytes = remoteResources?.memoryAvailableBytes ?? null;
  } else {
    const provState = vm.provisioning.state;
    guestProvisioningState = provState;
    guestReady = provState === "ready" || provState === "none";
    if (provState === "failed") {
      addBlocker(
        "guest_provisioning_failed",
        `Guest 初始化失败：${vm.provisioning.message ?? "未知原因"}`,
        "prepare_execution_target",
      );
    } else if (provState === "waiting" || provState === "installing") {
      addBlocker(
        "guest_provisioning_in_progress",
        `Guest 正在初始化（${provState}），尚未完成运行时安装`,
        "prepare_execution_target",
      );
    }
    if (!running) {
      addBlocker(
        "vm_not_running",
        `本地 VM 未运行（当前 ${vm.powerState}）`,
        "prepare_execution_target",
      );
      const report = await deps.resources.report().catch(() => null);
      if (report) {
        const decision = autoStartDecision({
          requiredBytes: vm.memoryBytes,
          allocatedBytes: report.allocatedMemoryBytes,
          budgetBytes: report.effectiveBudgetBytes,
          freeMemoryBytes: report.freeMemoryBytes,
          hostReserveBytes: report.hostReserveBytes,
        });
        resourceAdmitted = decision.canStart;
        if (!decision.canStart) {
          addBlocker(
            "resource_budget_exceeded",
            decision.reason ?? "宿主内存预算不足，无法启动该 VM",
            null,
          );
        }
      } else {
        warnings.push("未能读取宿主资源预算快照。");
      }
    } else {
      resourceAdmitted = true;
      // Real loopback Guest Agent handshake: DB power_state alone is never enough.
      try {
        const handshake = await deps.guest.version(options.targetId);
        handshakeVerified = handshake.compatible !== false;
        if (!handshakeVerified) {
          addBlocker(
            "guest_protocol_incompatible",
            handshake.compatibilityError ?? "Guest Agent 协议版本不兼容",
            "prepare_execution_target",
          );
        }
      } catch (error) {
        addBlocker(
          "guest_handshake_failed",
          `Guest Agent 真实握手失败：${errorMessage(error)}`,
          "prepare_execution_target",
        );
      }
      try {
        const heartbeat = await deps.guest.heartbeat(options.targetId);
        if (heartbeat.compatible === false) {
          addBlocker(
            "guest_protocol_incompatible",
            heartbeat.compatibilityError ?? "Guest Agent 心跳协议不兼容",
            "prepare_execution_target",
          );
        }
        desktopAvailable = heartbeat.desktopAvailable;
        memoryTotalBytes = heartbeat.memory?.totalBytes ?? null;
        memoryAvailableBytes = heartbeat.memory?.availableBytes ?? null;
      } catch (error) {
        addBlocker(
          "guest_heartbeat_unavailable",
          `Guest Agent 心跳不可用：${errorMessage(error)}`,
          "prepare_execution_target",
        );
      }
      const caps: GuestAgentCapabilities | null = await deps.guest
        .capabilities(options.targetId)
        .catch(() => null);
      screenshotCapable = caps?.screenshot ?? null;
      inputCapable = caps?.input ?? null;
      fileTransferCapable = caps?.fileTransfer ?? null;
      if (options.requireDesktop) {
        if (!computerUse) {
          addBlocker("target_has_no_desktop", "服务器版 VM 没有图形桌面或 Computer Use 能力", null);
        } else if (desktopAvailable !== true || !screenshotCapable || !inputCapable) {
          addBlocker(
            "desktop_not_ready",
            "桌面会话、截图或输入能力未就绪，不能执行 Computer Use 任务",
            "prepare_execution_target",
          );
        }
      } else if (desktopAvailable === false && computerUse) {
        warnings.push("Guest 桌面当前不可用；服务器/无头任务不受影响。");
      }
    }
  }

  if (options.minMemoryBytes !== undefined) {
    if (memoryAvailableBytes === null) {
      warnings.push("目标可用内存暂不可读，无法核对 minMemoryBytes。");
    } else if (memoryAvailableBytes < options.minMemoryBytes) {
      addBlocker(
        "target_memory_below_requirement",
        `目标可用内存 ${memoryAvailableBytes} 字节低于要求的 ${options.minMemoryBytes} 字节`,
        null,
      );
    }
  }

  let workspace: Record<string, unknown> | null = null;
  let workspaceProbe: Record<string, unknown> | null = null;
  let probedWorkspaceWritable: boolean | null = null;
  let projectBound: boolean | null = null;
  let workspaceMatches: boolean | null = null;
  if (options.projectId !== undefined) {
    const project = await deps.projects.get(options.projectId).catch(() => null);
    if (!project) {
      projectBound = false;
      addBlocker("project_not_found", `项目不存在：${options.projectId}`, null);
    } else if (project.project.archivedAt !== null) {
      addBlocker("project_archived", "项目已归档，不能在其下派发新执行任务", null);
    } else {
      const binding =
        project.bindings.find((item) => item.binding.vmId === options.targetId)?.binding ?? null;
      projectBound = binding !== null;
      if (!binding) {
        addBlocker("project_not_bound", "项目尚未绑定到该执行目标", "ensure_project_workspace");
      } else {
        let effectiveWorkspaceRoot: string | null = null;
        if (isSsh) {
          const context = await deps.sshFiles
            .contextForTarget(options.targetId, options.projectId)
            .catch(() => null);
          if (!context) {
            addBlocker(
              "workspace_context_unavailable",
              "无法解析该目标的项目远程工作区策略上下文；请由用户检查目标与绑定配置",
              null,
            );
          } else {
            effectiveWorkspaceRoot = context.workspaceRoot;
            let cleanBinding: string | null = null;
            try {
              cleanBinding = validateSafeWorkspacePath(binding.guestWorkspacePath, vm.osFamily);
            } catch {
              cleanBinding = null;
            }
            let cleanRoot: string | null = null;
            if (targetDefaultWorkspace) {
              try {
                cleanRoot = validateSafeWorkspacePath(targetDefaultWorkspace, vm.osFamily);
              } catch {
                cleanRoot = null;
              }
            }
            let cleanEffective: string | null = null;
            try {
              cleanEffective = validateSafeWorkspacePath(context.workspaceRoot, vm.osFamily);
            } catch {
              cleanEffective = null;
            }
            if (!cleanBinding || !cleanRoot || !isPathEqualOrWithin(cleanRoot, cleanBinding)) {
              workspaceMatches = false;
              addBlocker(
                "workspace_outside_target_root",
                `项目绑定目录（${binding.guestWorkspacePath}）不在该 SSH 目标已授权默认目录（${targetDefaultWorkspace ?? "未配置"}）范围内；Router 不会覆盖已有绑定目录，请用户在设置中修正目标默认目录或项目绑定后再派发`,
                null,
              );
            } else if (!cleanEffective) {
              workspaceMatches = false;
              addBlocker(
                "workspace_path_mismatch",
                `目标有效工作目录（${context.workspaceRoot}）不是安全目录；请由用户检查目标默认目录配置`,
                null,
              );
            } else {
              const allowedByPolicy = context.allowedRoots.some((allowed) => {
                try {
                  assertCleanWorkspaceSegments(allowed);
                  return isPathEqualOrWithin(allowed, cleanBinding);
                } catch {
                  return false;
                }
              });
              // context.workspaceRoot is either the binding itself (when binding
              // takes priority) or its ancestor target default inside the same
              // authorized root. Both keep execution within the authorized root.
              const effectiveCompatible =
                isPathEqualOrWithin(cleanEffective, cleanBinding) &&
                isPathEqualOrWithin(cleanRoot, cleanEffective);
              workspaceMatches = allowedByPolicy && effectiveCompatible;
              if (!workspaceMatches) {
                addBlocker(
                  "workspace_path_mismatch",
                  `目标有效工作区（${context.workspaceRoot}）与项目绑定目录（${cleanBinding}）不在同一授权范围内或不在允许根列表中；Router 不覆盖已有绑定目录，请由用户核对目标与项目绑定设置`,
                  null,
                );
              }
              // Only probe directories proven inside the authorized root, and
              // never create or auto-connect during a read-only check.
              if (workspaceMatches && sshTargetConnected && getSshWorkspaceEnsure(deps)) {
                const probed = await probeSshWorkspaceOnTarget(
                  deps,
                  options.targetId,
                  cleanBinding,
                  { create: false },
                );
                if (probed) {
                  probedWorkspaceWritable = probed.writable && !probed.noexec && !probed.error;
                  workspaceProbe = {
                    path: probed.path,
                    writable: probed.writable,
                    noexec: probed.noexec,
                    checked: true,
                    ...(probed.error ? { error: probed.error } : {}),
                  };
                  if (probed.noexec) {
                    addBlocker(
                      "workspace_noexec",
                      `远端项目工作目录所在文件系统禁止执行程序（noexec）：${probed.path}；请用户在 SSH 设置中更换非 noexec 默认目录`,
                      null,
                    );
                  } else if (probed.error) {
                    addBlocker(
                      "workspace_not_writable",
                      `远端项目工作目录不存在或不可写：${probed.path}（${probed.error}）；可调用 prepare_execution_target 在授权根内检查/创建，或请用户检查权限`,
                      "prepare_execution_target",
                    );
                  }
                }
              }
            }
          }
        } else {
          effectiveWorkspaceRoot = binding.guestWorkspacePath;
          workspaceMatches = true;
        }
        workspace = {
          bindingId: binding.id,
          guestWorkspacePath: binding.guestWorkspacePath,
          effectiveWorkspaceRoot,
          isPrimary: binding.isPrimary,
        };
      }
    }
  }

  let profileCheck: Record<string, unknown> | null = null;
  let profileCompatible: boolean | null = null;
  let browserChecked = false;
  let browserAvailable: boolean | null = null;
  const runBrowserProbe = async (profile?: { capabilities?: readonly string[] | undefined }) => {
    if (browserChecked) return;
    browserChecked = true;
    if (!isSsh) {
      // Business preflight only probes SSH targets; local VM browsers run inside
      // the graphical guest session via Computer Use.
      browserAvailable = null;
      return;
    }
    try {
      await assertTargetBrowserAvailable(
        { sshTargets: deps.sshTargets },
        {
          vmId: options.targetId,
          isSsh: true,
          profile: profile ?? { capabilities: ["browser"] },
        },
      );
      browserAvailable = true;
    } catch (error) {
      browserAvailable = false;
      addBlocker("browser_unavailable", errorMessage(error), null);
    }
  };

  if (options.agentProfileId !== undefined) {
    const before = blockers.length;
    const service = deps.agentProfiles;
    if (!service) {
      addBlocker("agent_profile_service_unavailable", "Agent 档案服务不可用，无法校验档案", null);
    } else {
      const profile = await service.get(options.agentProfileId).catch(() => null);
      if (!profile) {
        addBlocker("agent_profile_not_found", `Agent 档案不存在：${options.agentProfileId}`, null);
      } else {
        if (!profile.enabled) {
          addBlocker("agent_profile_disabled", `Agent 档案已停用：${profile.name}`, null);
        }
        const offline = profile.credentialMode === "direct" && profile.toolPolicy === "native";
        if (offline && !isSsh) {
          addBlocker(
            "offline_profile_requires_ssh",
            "直连离线档案（credentialMode=direct, toolPolicy=native）只能用于 SSH 远程目标",
            null,
          );
        }
        if (profile.engineType === "claude-code" && !(isSsh && offline)) {
          addBlocker(
            "engine_target_mismatch",
            "Claude Code 引擎目前只支持 SSH 远程目标上的直连离线档案",
            null,
          );
        }
        let modelInfo: Record<string, unknown> | null = null;
        if (!isSsh) {
          try {
            const model = await service.resolveModel(profile.id);
            assertWorkerModelForVm(edition ?? undefined, model);
            modelInfo = {
              providerId: model.provider.id,
              modelId: model.model.id,
              imageCapable: true,
            };
          } catch (error) {
            modelInfo = {
              imageCapable: false,
              error: errorMessage(error),
            };
            addBlocker("model_capability_mismatch", errorMessage(error), null);
          }
        } else {
          const model = await service.resolveModel(profile.id).catch(() => null);
          modelInfo = model
            ? {
                providerId: model.provider.id,
                modelId: model.model.id,
                imageCapable: (model.model.input ?? ["text", "image"]).includes("image"),
              }
            : null;
        }
        profileCheck = {
          profileId: profile.id,
          name: profile.name,
          engineType: profile.engineType,
          offline,
          credentialMode: profile.credentialMode,
          toolPolicy: profile.toolPolicy,
          model: modelInfo,
        };
        if (profile.capabilities?.includes("browser")) {
          await runBrowserProbe(profile);
        }
      }
    }
    profileCompatible = blockers.length === before;
  }
  if (options.requireBrowser && !browserChecked) {
    await runBrowserProbe();
  }

  // Local managed VM Worker RPC self-check alignment with execution's
  // VmService.verifyExecution(id). Runs only after all other readiness checks
  // pass (so we never run heavy probes on stopped/unprovisioned VMs) and the
  // business method is available. SSH targets never use this method.
  let workerRpcVerified: boolean | null = null;
  let executionSelfCheck: Record<string, unknown> | null = null;
  const verifyVmExecution =
    vm.targetKind !== "ssh" && blockers.length === 0 ? getVmVerifyExecution(deps) : null;
  if (verifyVmExecution) {
    try {
      const result = await verifyVmExecution(options.targetId);
      if (result && typeof result === "object" && result.ok === true) {
        workerRpcVerified = true;
        executionSelfCheck = {
          checked: true,
          passed: true,
          ok: true,
          protocolVersion: safeVersionField(result.protocolVersion),
          engineVersion: safeVersionField(result.engineVersion),
          workerRpcVerified: true,
        };
      } else {
        workerRpcVerified = false;
        const rawError =
          result && typeof result === "object" ? (result as { error?: unknown }).error : undefined;
        const summary =
          typeof rawError === "string" ? sanitizeSelfCheckError(rawError) : "自检返回 ok !== true";
        executionSelfCheck = {
          checked: true,
          passed: false,
          ok: false,
          verificationCode: null,
          retryable: null,
          error: summary,
          workerRpcVerified: false,
        };
        addBlocker(
          "execution_selfcheck_failed",
          `本地 VM 真实执行自检（Worker RPC）未通过：${summary}`,
          "check_execution_readiness",
        );
      }
    } catch (error) {
      workerRpcVerified = false;
      const { verificationCode, retryable } = extractSelfCheckMeta(error);
      const summary = sanitizeSelfCheckError(error);
      executionSelfCheck = {
        checked: true,
        passed: false,
        ok: false,
        verificationCode,
        retryable,
        error: summary,
        workerRpcVerified: false,
      };
      addBlocker(
        "execution_selfcheck_failed",
        `本地 VM 真实执行自检（Worker RPC）未通过${verificationCode ? ` [${verificationCode}]` : ""}：${summary}`,
        retryable === false ? null : "check_execution_readiness",
      );
    }
  }

  const ready = blockers.length === 0;
  return {
    targetId: options.targetId,
    vmId: options.targetId,
    kind: isSsh ? "ssh" : "vm",
    edition,
    osFamily: vm.osFamily,
    powerState: vm.powerState,
    guestHealth: vm.guestHealth,
    ready,
    executionReady: ready,
    projectId: options.projectId ?? null,
    checks: {
      running,
      guestReady,
      handshakeVerified,
      desktopAvailable,
      projectBound,
      workspaceMatches,
      resourceAdmitted,
      profileCompatible,
      readOnly,
      workspaceWritable: isSsh
        ? probedWorkspaceWritable !== null
          ? probedWorkspaceWritable
          : readOnly !== null
            ? !readOnly
            : null
        : true,
      browserAvailable,
      workerRpcVerified,
    },
    connection: isSsh ? { connectionPhase, workerRpcHealthy } : null,
    capabilities: {
      computerUse,
      shellWorkspace: true,
      screenshot: screenshotCapable,
      input: inputCapable,
      fileTransfer: fileTransferCapable,
      guestProvisioningState,
      commandApproval,
    },
    resources: {
      memoryBytes: vm.memoryBytes,
      targetMemoryTotalBytes: memoryTotalBytes,
      targetMemoryAvailableBytes: memoryAvailableBytes,
    },
    workspace,
    workspaceProbe,
    executionSelfCheck,
    profile: profileCheck,
    blockers,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

async function safeReadiness(
  deps: RouterEnvironmentToolDeps,
  options: ReadinessOptions,
): Promise<Record<string, unknown>> {
  try {
    return await evaluateTargetReadiness(deps, options);
  } catch (error) {
    return {
      targetId: options.targetId,
      vmId: options.targetId,
      projectId: options.projectId ?? null,
      ready: false,
      executionReady: false,
      blockers: [
        {
          code: "readiness_probe_failed",
          message: `可用性探测未完成：${errorMessage(error)}`,
          remediationTool: "check_execution_readiness",
        },
      ],
      warnings: [],
    };
  }
}

async function waitForTargetReadiness(
  deps: RouterEnvironmentToolDeps,
  targetId: string,
  baseOptions: Omit<ReadinessOptions, "targetId">,
  timeoutMs: number,
  context: RouterWorkerToolContext,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let latest = await safeReadiness(deps, { targetId, ...baseOptions });
  while (!latest.ready && Date.now() < deadline) {
    context.signal?.throwIfAborted();
    const delay = Math.min(POLL_INTERVAL_MS, Math.max(10, deadline - Date.now()));
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    context.signal?.throwIfAborted();
    latest = await safeReadiness(deps, { targetId, ...baseOptions });
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Safe project workspace binding
// ---------------------------------------------------------------------------

/**
 * Optional capability bridge to SshTargetRuntimeService.ensureWorkspaceReady
 * (present once execution workspace preflight is merged, absent otherwise).
 * Kept structural and feature-detected so both module graphs compile without
 * cross-worktree type imports. Always binds `this` to the service instance.
 */
type VmVerifyExecutionFn = (id: string) => Promise<{
  ok?: unknown;
  protocolVersion?: unknown;
  engineVersion?: unknown;
}>;

/**
 * Optional bridge to execution's VmService.verifyExecution(id). Structural and
 * feature-detected so standalone router branches compile without that method on
 * VmService's Pick type. Always binds `this` to VmService.
 */
function getVmVerifyExecution(deps: RouterEnvironmentToolDeps): VmVerifyExecutionFn | null {
  const fn = (deps.vms as unknown as { verifyExecution?: unknown }).verifyExecution;
  if (typeof fn !== "function") return null;
  return (fn as VmVerifyExecutionFn).bind(deps.vms);
}

function safeVersionField(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:+-]{1,120}$/.test(value) ? value : null;
}

function extractSelfCheckMeta(error: unknown): {
  verificationCode: string | null;
  retryable: boolean | null;
} {
  if (typeof error !== "object" || error === null) {
    return { verificationCode: null, retryable: null };
  }
  const details = (error as { details?: unknown }).details;
  if (typeof details !== "object" || details === null) {
    return { verificationCode: null, retryable: null };
  }
  const record = details as { verificationCode?: unknown; retryable?: unknown };
  return {
    verificationCode:
      typeof record.verificationCode === "string" &&
      /^[a-z][a-z0-9_]{0,63}$/.test(record.verificationCode)
        ? record.verificationCode
        : null,
    retryable: typeof record.retryable === "boolean" ? record.retryable : null,
  };
}

/**
 * Error text for local VM self-check failures: redact credentials/tokens first,
 * then strip token-file paths, host filesystem paths and any embedded blobs so
 * no screenshot/base64 payload or sensitive host path reaches the Router.
 */
function sanitizeSelfCheckError(error: unknown): string {
  const text = redactErrorText(error)
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[REDACTED_IMAGE]")
    .replace(/base64,[A-Za-z0-9+/=]{12,}/gi, "base64,[REDACTED]")
    .replace(/[^\s"'`]*\.token\b/g, "[REDACTED_TOKEN_FILE]")
    .replace(/\b[A-Za-z]:[\\/][^\s"'`*,;<>|]+/g, "[REDACTED_HOST_PATH]")
    .replace(/\\\\[^\s"'`]+/g, "[REDACTED_HOST_PATH]")
    .replace(/(?:\/[^\s/"'`]+)*\/vms\/[0-9a-f-]{6,}[^\s"'`]*/gi, "[REDACTED_HOST_PATH]")
    .replace(/(?:\/[^\s/"'`]+)*\/\.agent-in-box[^\s"'`]*/g, "[REDACTED_HOST_PATH]")
    .replace(/\b[A-Za-z0-9+/=_-]{80,}\b/g, "[REDACTED_BLOB]");
  return truncate(text, 240);
}

function getSshWorkspaceEnsure(deps: RouterEnvironmentToolDeps): SshWorkspaceEnsureFn | null {
  const fn = (deps.sshTargets as unknown as { ensureWorkspaceReady?: unknown })
    .ensureWorkspaceReady;
  if (typeof fn !== "function") return null;
  return (fn as SshWorkspaceEnsureFn).bind(deps.sshTargets);
}

async function probeSshWorkspaceOnTarget(
  deps: RouterEnvironmentToolDeps,
  targetId: string,
  workspacePath: string,
  options: { create: boolean },
): Promise<SshWorkspaceProbeOutcome | null> {
  const fn = getSshWorkspaceEnsure(deps);
  if (!fn) return null;
  const safePath = validateSafeWorkspacePath(workspacePath, "linux");
  try {
    const result = await fn(targetId, safePath, {
      create: options.create,
      // Never let a read-only or post-connect workspace probe trigger a new SSH connection.
      ensureConnected: false,
    });
    const writable = result?.writable === true;
    const noexec = result?.noexec === true;
    return {
      path: typeof result?.path === "string" ? result.path : safePath,
      writable,
      noexec,
      created: result?.created === true,
      error: !writable
        ? "远端工作目录不可写"
        : noexec
          ? "远端工作目录所在文件系统禁止执行程序（noexec）"
          : null,
    };
  } catch (error) {
    return {
      path: safePath,
      writable: false,
      noexec: false,
      created: false,
      error: errorMessage(error),
    };
  }
}

/**
 * After a target is connected, ensure a bound workspace directory exists inside
 * its authorized root and is writable and executable. Throws on failure so
 * callers never report a project ready on a missing, unwritable or noexec folder.
 */
async function ensureReadySshWorkspaceOnTarget(
  deps: RouterEnvironmentToolDeps,
  targetId: string,
  workspacePath: string,
): Promise<Record<string, unknown> | null> {
  const probed = await probeSshWorkspaceOnTarget(deps, targetId, workspacePath, {
    create: true,
  });
  if (!probed) return null;
  if (probed.error || !probed.writable || probed.noexec) {
    throw new PersistenceError(
      "validation_failed",
      `远端项目工作目录不可用（${probed.path}）：${probed.error ?? "不可写或禁止执行程序"}。请用户在 SSH 设置中检查目录权限或更换非 noexec 默认目录（Router 不会擅自改换已授权绑定路径）`,
      {
        reason: probed.noexec ? "workspace_noexec" : "workspace_not_writable",
      },
    );
  }
  return {
    path: probed.path,
    writable: probed.writable,
    noexec: probed.noexec,
    created: probed.created,
  };
}

async function findBoundWorkspacePath(
  deps: RouterEnvironmentToolDeps,
  projectId: string,
  targetId: string,
): Promise<string | null> {
  const project = await deps.projects.get(projectId).catch(() => null);
  return (
    project?.bindings.find((item) => item.binding.vmId === targetId)?.binding.guestWorkspacePath ??
    null
  );
}

async function ensureWorkspaceForProject(
  deps: RouterEnvironmentToolDeps,
  input: {
    projectId: string;
    targetId: string;
    guestWorkspacePath?: string;
    isPrimary?: boolean;
  },
): Promise<EnsureWorkspaceResult> {
  const project = await requireActiveProject(deps, input.projectId);
  const record = await deps.vms.getRecord(input.targetId);
  if (record.targetKind !== "vm" && record.targetKind !== "ssh") {
    throw new PersistenceError("forbidden", "只允许绑定受管 VM 或已配置 SSH 执行目标");
  }
  const isSsh = record.targetKind === "ssh";
  const warnings: string[] = [];
  let targetDefaultWorkspace: string | null = null;

  if (isSsh) {
    const info = await deps.sshTargets.getInfo(input.targetId).catch(() => null);
    const profile = info?.profileId
      ? await deps.sshProfiles.get(info.profileId).catch(() => null)
      : null;
    if (!profile) {
      throw new PersistenceError("conflict", "SSH 目标未关联有效的连接档案，不能安全绑定项目目录");
    }
    // Pure local check (no network I/O): never allow binding a host-loopback profile.
    const endpointProblem = sshEndpointBlockReason(profile.host);
    if (endpointProblem) throw new PersistenceError("forbidden", endpointProblem);
    // Authorized root comes only from explicit target/profile default workspace
    // configuration — never guessed from homeDir or generic fallbacks.
    targetDefaultWorkspace = info?.defaultWorkspacePath ?? profile.defaultWorkspacePath;
    if (profile.readOnly) {
      warnings.push("SSH 档案为只读模式：绑定后只能执行只读任务。");
    }
  }

  const existing =
    project.bindings.find((item) => item.binding.vmId === input.targetId)?.binding ?? null;

  if (existing) {
    // Existing binding directories are immutable to Router tools. updateBinding
    // is only ever called with { isPrimary: true } and NEVER guestWorkspacePath.
    const existingPath = validateSafeWorkspacePath(existing.guestWorkspacePath, record.osFamily);
    if (input.guestWorkspacePath !== undefined) {
      const requested = validateSafeWorkspacePath(input.guestWorkspacePath, record.osFamily);
      if (stripTrailingSlash(requested) !== stripTrailingSlash(existingPath)) {
        throw new PersistenceError(
          "conflict",
          `项目在该目标上的绑定目录已存在（${existingPath}），Router 不允许覆盖已有绑定目录；如需更换目录，请由用户在项目设置中修改或重新绑定`,
          {
            reason: "binding_workspace_immutable",
            bindingId: existing.id,
            existingWorkspacePath: existingPath,
            requestedWorkspacePath: requested,
          },
        );
      }
    }
    let updated = false;
    let finalIsPrimary = existing.isPrimary;
    if (input.isPrimary === true && !existing.isPrimary) {
      const detail = await deps.projects.updateBinding(input.projectId, existing.id, {
        isPrimary: true,
      });
      updated = true;
      const refreshed = detail.bindings.find((item) => item.binding.id === existing.id)?.binding;
      finalIsPrimary = refreshed?.isPrimary ?? true;
    }
    return {
      projectId: input.projectId,
      targetId: input.targetId,
      vmId: input.targetId,
      targetKind: isSsh ? ("ssh" as const) : ("vm" as const),
      created: false,
      updated,
      binding: {
        bindingId: existing.id,
        guestWorkspacePath: existingPath,
        isPrimary: finalIsPrimary,
      },
      warnings,
    };
  }

  // New binding below: never updates any other project's or target's binding.
  let normalizedPath: string;
  if (isSsh) {
    const authorizedRoot = requireSshAuthorizedRoot(targetDefaultWorkspace, record.osFamily);
    if (input.guestWorkspacePath === undefined) {
      normalizedPath = validateSafeWorkspacePath(
        defaultIsolatedWorkspacePath({
          projectId: input.projectId,
          projectName: project.project.name,
          osFamily: record.osFamily,
          targetKind: "ssh",
          targetDefaultWorkspacePath: authorizedRoot,
        }),
        record.osFamily,
      );
    } else {
      const requested = validateSafeWorkspacePath(input.guestWorkspacePath, record.osFamily);
      if (!isPathEqualOrWithin(authorizedRoot, requested)) {
        throw new PersistenceError(
          "forbidden",
          `新绑 SSH 工作目录只能是已授权目标默认目录（${authorizedRoot}）或其安全子目录，拒绝越界目录：${requested}`,
          {
            reason: "ssh_workspace_outside_target_root",
            authorizedRoot,
            requestedWorkspacePath: requested,
          },
        );
      }
      normalizedPath = requested;
    }
  } else {
    normalizedPath =
      input.guestWorkspacePath !== undefined
        ? validateSafeWorkspacePath(input.guestWorkspacePath, record.osFamily)
        : defaultLocalVmWorkspace(project, record.osFamily);
  }

  try {
    const detail = await deps.projects.bind(input.projectId, {
      vmId: input.targetId,
      guestWorkspacePath: normalizedPath,
      ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
    });
    const bound = detail.bindings.find((item) => item.binding.vmId === input.targetId)?.binding;
    return {
      projectId: input.projectId,
      targetId: input.targetId,
      vmId: input.targetId,
      targetKind: isSsh ? ("ssh" as const) : ("vm" as const),
      created: true,
      updated: false,
      binding: {
        bindingId: bound?.id ?? "",
        guestWorkspacePath: bound?.guestWorkspacePath ?? normalizedPath,
        isPrimary: bound?.isPrimary ?? input.isPrimary === true,
      },
      warnings,
    };
  } catch (error) {
    // Concurrent same-path ensure is idempotent; a raced DIFFERENT path is refused,
    // never silently substituted and never overwritten.
    if (error instanceof PersistenceError && error.code === "conflict") {
      const latest = await deps.projects.get(input.projectId);
      const raced = latest.bindings.find((item) => item.binding.vmId === input.targetId)?.binding;
      if (raced) {
        if (stripTrailingSlash(raced.guestWorkspacePath) !== stripTrailingSlash(normalizedPath)) {
          throw new PersistenceError(
            "conflict",
            `并发绑定已写入不同目录（${raced.guestWorkspacePath}），与请求的 ${normalizedPath} 不一致；Router 不覆盖已有绑定`,
            {
              reason: "binding_workspace_immutable",
              bindingId: raced.id,
              existingWorkspacePath: raced.guestWorkspacePath,
              requestedWorkspacePath: normalizedPath,
            },
          );
        }
        return {
          projectId: input.projectId,
          targetId: input.targetId,
          vmId: input.targetId,
          targetKind: isSsh ? ("ssh" as const) : ("vm" as const),
          created: false,
          updated: false,
          binding: {
            bindingId: raced.id,
            guestWorkspacePath: raced.guestWorkspacePath,
            isPrimary: raced.isPrimary,
          },
          warnings,
        };
      }
    }
    throw error;
  }
}

function requireSshAuthorizedRoot(rawRoot: string | null | undefined, osFamily: string): string {
  if (typeof rawRoot !== "string" || !rawRoot.trim()) {
    throw new PersistenceError(
      "conflict",
      "该 SSH 目标尚未配置默认工作目录（授权根目录），Router 不会猜测 home 目录或改用其他路径；请用户在 设置 → SSH 远程主机 中为该目标或连接档案人工配置默认工作目录后再试",
      { reason: "ssh_default_workspace_missing" },
    );
  }
  try {
    return validateSafeWorkspacePath(rawRoot, osFamily);
  } catch (error) {
    throw new PersistenceError(
      "conflict",
      `SSH 目标默认工作目录（${rawRoot}）不满足安全边界（${errorMessage(error)}）；请用户在 设置 → SSH 远程主机 中人工配置非系统、非隐藏的安全默认目录后再试`,
      { reason: "ssh_default_workspace_unsafe" },
    );
  }
}

function defaultLocalVmWorkspace(project: ProjectDetail, osFamily: string): string {
  try {
    return validateSafeWorkspacePath(
      defaultIsolatedWorkspacePath({
        projectId: project.project.id,
        projectName: project.project.name,
        osFamily,
        targetKind: "vm",
        legacyDefaultGuestWorkspacePath:
          project.project.workspaceConfig.defaultGuestWorkspacePath ?? null,
      }),
      osFamily,
    );
  } catch {
    return osFamily === "windows"
      ? defaultIsolatedWorkspacePath({
          projectId: project.project.id,
          projectName: null,
          osFamily: "windows",
          targetKind: "vm",
        })
      : defaultIsolatedWorkspacePath({
          projectId: project.project.id,
          projectName: null,
          osFamily: "linux",
          targetKind: "vm",
        });
  }
}

function validateSafeWorkspacePath(value: unknown, osFamily: string): string {
  let normalized: string;
  try {
    normalized = normalizeGuestWorkspacePath(typeof value === "string" ? value : "");
  } catch (error) {
    throw new PersistenceError(
      "validation_failed",
      `Guest 工作目录无效：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const windowsDrivePath = /^[A-Za-z]:\\/.test(normalized);
  if (osFamily === "windows" && !windowsDrivePath) {
    throw new PersistenceError(
      "validation_failed",
      "Windows 目标必须使用盘符绝对路径（如 C:\\work\\project）",
    );
  }
  if (
    osFamily !== "windows" &&
    (windowsDrivePath || !normalized.startsWith("/") || normalized.includes("\\"))
  ) {
    throw new PersistenceError(
      "validation_failed",
      "Linux 目标必须使用安全的 POSIX 绝对路径，不能绑定宿主 Windows 路径",
    );
  }
  if (isForbiddenWorkspacePath(normalized)) {
    throw new PersistenceError(
      "validation_failed",
      `工作目录不能是文件系统根或系统关键目录：${normalized}`,
    );
  }
  assertCleanWorkspaceSegments(normalized);
  return normalized;
}

/**
 * Reject traversal/dot segments, repeated separators, control characters and
 * hidden directories (.ssh, .aws, .gnupg, .kube, .config, ...). Rejecting all
 * leading-dot segments also prevents binding into credential/config directories
 * or cwd hidden subdirectories that could expose secrets to a Worker.
 */
function assertCleanWorkspaceSegments(normalized: string): void {
  if (/[\x00-\x1f\x7f]/.test(normalized)) {
    throw new PersistenceError("validation_failed", "工作目录不能包含控制字符");
  }
  const segments = normalized.startsWith("/")
    ? (() => {
        if (normalized.startsWith("//") || normalized.includes("//") || normalized.includes("\\")) {
          throw new PersistenceError("validation_failed", "工作目录不能包含重复斜杠或反斜杠");
        }
        return normalized.slice(1).split("/");
      })()
    : normalized.slice(3).replace(/\//g, "\\").split("\\");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new PersistenceError("validation_failed", "工作目录不能包含 .、.. 或空路径段");
    }
    if (segment.startsWith(".")) {
      throw new PersistenceError(
        "validation_failed",
        `工作目录不能位于隐藏目录下（如 .ssh、.aws、.gnupg、.kube、.config 等）：${segment}`,
      );
    }
  }
}

/** Segment-boundary containment (never matches adjacent prefixes like /work-evil). */
function isPathEqualOrWithin(root: string, candidate: string): boolean {
  const r = stripTrailingSlash(root);
  const c = stripTrailingSlash(candidate);
  if (c === r) return true;
  if (r === "/") return c.startsWith("/");
  const separator = r.includes("\\") && !r.startsWith("/") ? "\\" : "/";
  return c.startsWith(`${r}${separator}`);
}

function isForbiddenWorkspacePath(normalized: string): boolean {
  if (isGuestVolumeRoot(normalized)) return true;
  if (normalized.startsWith("/")) {
    if ((FORBIDDEN_POSIX_ROOTS as readonly string[]).includes(normalized)) return true;
    return FORBIDDEN_POSIX_SUBTREES.some(
      (root) => normalized === root || normalized.startsWith(`${root}/`),
    );
  }
  const upper = normalized.toUpperCase().replace(/\//g, "\\");
  const rest = upper.slice(2);
  const windowsSubtrees = [
    "\\WINDOWS",
    "\\PROGRAM FILES",
    "\\PROGRAM FILES (X86)",
    "\\DOCUMENTS AND SETTINGS",
    "\\SYSTEM VOLUME INFORMATION",
    "\\$RECYCLE.BIN",
  ];
  if (windowsSubtrees.some((root) => rest === root || rest.startsWith(`${root}\\`))) {
    return true;
  }
  if (rest === "\\PROGRAMDATA" || rest === "\\USERS" || rest === "\\BOOT") return true;
  // C:\Users\<name> is the whole profile home; require a concrete project subfolder.
  return /^[A-Z]:\\USERS\\[^\\]+$/.test(upper);
}

// ---------------------------------------------------------------------------
// SSH authorization and host-key fingerprint helpers
// ---------------------------------------------------------------------------

/** Synchronous host check used on pure read/binding paths (no DNS lookup). */
function sshEndpointBlockReason(host: string): string | null {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "localhost.localdomain" ||
    normalized === "0.0.0.0" ||
    normalized === "10.0.2.2"
  ) {
    return `SSH 目标 ${host} 指向宿主本机回环或虚拟网络宿主网关；Router 环境工具拒绝借此访问宿主。`;
  }
  if (net.isIP(normalized) !== 0) {
    if (isLoopbackAddress(normalized)) {
      return `SSH 目标地址 ${normalized} 是回环地址，Router 环境工具拒绝借此访问宿主本机。`;
    }
    if (!isAllowedSshDestinationAddress(normalized)) {
      return `SSH 目标地址 ${normalized} 属于禁止访问的链路本地/metadata/保留网段。`;
    }
  }
  return null;
}

async function assertSshEndpointAllowedForConnect(profile: {
  host: string;
  port: number;
}): Promise<void> {
  const problem = sshEndpointBlockReason(profile.host);
  if (problem) throw new PersistenceError("forbidden", problem);
  // Also resolve DNS names so a hostname pointing at 127.0.0.1 cannot bounce
  // the managed remote runtime onto the host machine. Literal IPs do not
  // trigger DNS lookups in resolveSshTargetAddresses.
  const addresses = await resolveSshTargetAddresses(profile.host);
  for (const entry of addresses) {
    if (isLoopbackAddress(entry.address)) {
      throw new PersistenceError(
        "forbidden",
        `SSH 主机 ${profile.host} 解析到回环地址 ${entry.address}，Router 拒绝连接宿主本机。`,
      );
    }
  }
}

async function requireTargetSshProfile(
  deps: RouterEnvironmentToolDeps,
  info: SshTargetInfo,
  targetId: string,
): Promise<SshProfileView> {
  if (!info.profileId) {
    throw new PersistenceError("conflict", `SSH 目标未关联连接档案：${targetId}`);
  }
  return deps.sshProfiles.get(info.profileId);
}

function isSshTargetConnected(info: SshTargetInfo | null | undefined): boolean {
  if (!info) return false;
  return info.connectionPhase === "connected" && info.workerRpcHealthy;
}

/**
 * Convert TOFU/mismatch errors into a user-action payload. challengeId is
 * intentionally withheld so the model can never self-approve TOFU by calling
 * the HTTP host-key confirmation endpoint; the user confirms from the
 * authenticated Settings UI (SshTofuDialog / host-keys/confirm).
 */
interface FingerprintErrorDetails {
  reason?: unknown;
  host?: unknown;
  port?: unknown;
  keyType?: unknown;
  fingerprint?: unknown;
  expectedFingerprint?: unknown;
}

function extractFingerprintIssue(error: unknown): FingerprintIssue | null {
  if (!(error instanceof PersistenceError) || error.code !== "conflict" || !error.details) {
    return null;
  }
  if (typeof error.details !== "object") return null;
  const details = error.details as FingerprintErrorDetails;
  if (
    details.reason === "ssh_host_key_untrusted" &&
    typeof details.host === "string" &&
    typeof details.port === "number" &&
    typeof details.fingerprint === "string"
  ) {
    return {
      status: "untrusted",
      host: details.host,
      port: details.port,
      keyType: typeof details.keyType === "string" ? details.keyType : null,
      fingerprint: details.fingerprint,
      expectedFingerprint: null,
      action: "confirm_host_key_in_ui",
      message:
        `首次连接 ${details.host}:${details.port} 需要用户确认 SSH 主机指纹（${details.fingerprint}）。` +
        "请在桌面端设置 → SSH 远程主机中测试连接并核对指纹后点击确认（由已认证会话完成 TOFU），完成后再重试。Router 不会自动信任未知指纹。",
    };
  }
  if (
    details.reason === "ssh_host_key_mismatch" &&
    typeof details.host === "string" &&
    typeof details.port === "number" &&
    typeof details.fingerprint === "string"
  ) {
    return {
      status: "mismatch",
      host: details.host,
      port: details.port,
      keyType: typeof details.keyType === "string" ? details.keyType : null,
      fingerprint: details.fingerprint,
      expectedFingerprint:
        typeof details.expectedFingerprint === "string" ? details.expectedFingerprint : null,
      action: "resolve_host_key_mismatch_in_ui",
      message:
        `服务器 ${details.host}:${details.port} 指纹与已记录指纹不一致（可能存在中间人攻击或密钥已更换），已拒绝连接。` +
        "请用户核实服务器身份后在设置页处理旧指纹记录；Router 不会覆盖或删除已固定指纹。",
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Project, image and compact view helpers
// ---------------------------------------------------------------------------

async function requireActiveProject(deps: RouterEnvironmentToolDeps, projectId: string) {
  const detail = await deps.projects.get(projectId);
  if (detail.project.archivedAt !== null) {
    throw new PersistenceError("conflict", `项目已归档，不能绑定执行环境：${projectId}`);
  }
  return detail;
}

async function pickAvailableBuiltInImage(deps: RouterEnvironmentToolDeps, edition: VmEdition) {
  const expectedProfile = edition === "server" ? "linux-server-worker" : "linux-desktop-worker";
  const catalog = await deps.images.list();
  const candidates = catalog.items.filter(
    (item) =>
      item.osFamily === "linux" &&
      item.provisioningProfile === expectedProfile &&
      item.status === "available" &&
      Boolean(item.verifiedAt) &&
      Boolean(item.localPath),
  );
  const hostArch = process.arch === "arm64" ? "arm64" : "amd64";
  const preferred = candidates.find((item) => item.architecture === hostArch) ?? candidates[0];
  if (!preferred) {
    throw new PersistenceError(
      "unavailable",
      `本地没有已下载并通过校验的 ${edition === "server" ? "服务器版" : "桌面版"}内置 Linux 镜像；请先在镜像页下载校验镜像，或直接复用现有 VM/SSH 目标。create_managed_vm 不会未经确认下载大镜像。`,
    );
  }
  return preferred;
}

async function loadBindingDetails(deps: RouterEnvironmentToolDeps, view: VmInstanceView) {
  const projectIds = view.boundProjects.map((item) => item.id).slice(0, 50);
  const results = await Promise.all(
    projectIds.map(async (projectId) => {
      const detail = await deps.projects.get(projectId).catch(() => null);
      if (!detail) return null;
      const binding = detail.bindings.find((item) => item.binding.vmId === view.vm.id)?.binding;
      return {
        projectId,
        guestWorkspacePath: binding?.guestWorkspacePath ?? null,
        isPrimary: binding?.isPrimary ?? false,
      };
    }),
  );
  return view.boundProjects.slice(0, 50).map((project, index) => ({
    projectId: project.id,
    name: project.name,
    isPrimary: project.isPrimary,
    archived: Boolean(project.archivedAt),
    guestWorkspacePath: results[index]?.guestWorkspacePath ?? null,
  }));
}

async function inspectSshTarget(
  deps: RouterEnvironmentToolDeps,
  targetId: string,
  fallback: SshTargetInfo | null,
) {
  const info = await deps.sshTargets.getInfo(targetId).catch(() => fallback);
  const profile = info?.profileId
    ? await deps.sshProfiles.get(info.profileId).catch(() => null)
    : null;
  return {
    profile,
    profileView: profile ? compactSshProfile(profile) : null,
    additionalAllowedRoots: info?.additionalAllowedRoots ?? [],
    connection: info
      ? {
          connectionPhase: info.connectionPhase,
          desiredState: info.desiredState,
          workerRpcHealthy: info.workerRpcHealthy,
          progressMessage: truncateOrNull(info.progressMessage, MAX_TOOL_TEXT),
          lastError: truncateOrNull(info.lastError, MAX_TOOL_TEXT),
          defaultWorkspacePath: info.defaultWorkspacePath,
          lastConnectedAt: info.lastConnectedAt,
        }
      : null,
  };
}

function compactTargetSummary(
  view: VmInstanceView,
  profiles: readonly SshProfileView[],
): Record<string, unknown> {
  const vm = view.vm;
  const isSsh = vm.targetKind === "ssh";
  const edition: VmEdition | null = isSsh ? null : (vm.edition ?? "desktop");
  const profile = isSsh ? (profiles.find((item) => item.linkedTargetId === vm.id) ?? null) : null;
  const sshInfo = isSsh ? (view.ssh ?? null) : null;
  return {
    targetId: vm.id,
    vmId: vm.id,
    name: vm.name,
    kind: isSsh ? "ssh" : "vm",
    edition,
    osFamily: vm.osFamily,
    powerState: vm.powerState,
    guestHealth: vm.guestHealth,
    provisioningState: vm.provisioning.state,
    boundProjects: view.boundProjects.map((project) => ({
      projectId: project.id,
      name: project.name,
      isPrimary: project.isPrimary,
      archived: Boolean(project.archivedAt),
    })),
    capabilities: {
      computerUse: isSsh ? false : edition !== "server",
      shellWorkspace: true,
    },
    ssh: isSsh
      ? {
          profileId: profile?.id ?? sshInfo?.profileId ?? null,
          host: profile?.host ?? sshInfo?.host ?? null,
          port: profile?.port ?? sshInfo?.port ?? null,
          connectionPhase: sshInfo?.connectionPhase ?? "unknown",
          desiredState: sshInfo?.desiredState ?? null,
          workerRpcHealthy: sshInfo?.workerRpcHealthy ?? false,
          defaultWorkspacePath:
            profile?.defaultWorkspacePath ?? sshInfo?.defaultWorkspacePath ?? null,
          hostKeyPinned: profile?.hostKeyPinned ?? null,
          readOnly: profile?.readOnly ?? null,
          commandApproval: profile?.commandApproval ?? null,
        }
      : null,
    resourceSummary: {
      cpuCount: isSsh ? null : vm.cpuCount,
      memoryBytes: isSsh ? null : vm.memoryBytes,
      queueCount: view.queue.length,
      activeWorkerCount: view.activeWorkers.length,
    },
  };
}

function compactSshProfile(profile: SshProfileView): Record<string, unknown> {
  return {
    profileId: profile.id,
    name: profile.name,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authType: profile.authType,
    readOnly: profile.readOnly,
    commandApproval: profile.commandApproval,
    rootWarning: profile.rootWarning,
    hostKeyPinned: profile.hostKeyPinned,
    defaultWorkspacePath: profile.defaultWorkspacePath,
    linkedTargetId: profile.linkedTargetId,
    lastTestStatus: profile.lastTestStatus,
    lastTestMessage: truncateOrNull(profile.lastTestMessage, MAX_TOOL_TEXT),
  };
}

// ---------------------------------------------------------------------------
// Strict argument validation
// ---------------------------------------------------------------------------

function targetIdProperties(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    targetId: {
      type: "string",
      description: "Execution target ID (equals vmId). Provide targetId or vmId.",
    },
    vmId: {
      type: "string",
      description: "Alias of targetId for compatibility with create_task / create_worker.",
    },
    ...extra,
  };
}

function asArgs(
  rawArgs: Record<string, unknown>,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    throw new PersistenceError("validation_failed", "工具参数必须是 JSON 对象");
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(rawArgs)) {
    if (!allowed.has(key)) {
      throw new PersistenceError(
        "validation_failed",
        `不支持的工具参数：${key}（本工具不接受宿主路径、原始 SSH 连接参数或命令）`,
      );
    }
  }
  return rawArgs;
}

function resolveTargetId(args: Record<string, unknown>): string {
  const targetId = optionalId(args, "targetId");
  const vmId = optionalId(args, "vmId");
  if (targetId && vmId && targetId !== vmId) {
    throw new PersistenceError("validation_failed", "targetId 与 vmId 不一致");
  }
  const resolved = targetId ?? vmId;
  if (!resolved) throw new PersistenceError("validation_failed", "必须提供 targetId（或 vmId）");
  return resolved;
}

function requiredId(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim() || value.length > MAX_ID_LENGTH) {
    throw new PersistenceError(
      "validation_failed",
      `${field} 必须是 1～${MAX_ID_LENGTH} 个字符的字符串`,
    );
  }
  return value.trim();
}

function optionalId(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  return requiredId(args, field);
}

function optionalText(
  args: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new PersistenceError(
      "validation_failed",
      `${field} 必须是 1～${maxLength} 个字符的字符串`,
    );
  }
  return value.trim();
}

function optionalBool(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new PersistenceError("validation_failed", `${field} 必须是布尔值`);
  }
  return value;
}

function optionalBoundedInt(
  args: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new PersistenceError("validation_failed", `${field} 必须是 ${min}～${max} 的整数`);
  }
  return value;
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  values: readonly T[],
): T | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new PersistenceError("validation_failed", `${field} 必须是 ${values.join("、")} 之一`);
  }
  return value as T;
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/[\\/]+$/, "") : value;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function truncateOrNull(value: string | null | undefined, maxLength: number): string | null {
  return typeof value === "string" ? truncate(value, maxLength) : null;
}

function errorMessage(error: unknown): string {
  return truncate(error instanceof Error ? error.message : String(error), MAX_TOOL_TEXT);
}

function defaultManagedCpuCount(): number {
  const count = Math.max(2, Math.min(4, Math.floor(os.cpus().length / 2)));
  return Math.min(count, MAX_VM_CPU_COUNT);
}

function defaultManagedMemoryGb(): number {
  const totalGb = Math.floor(os.totalmem() / GIB || 0);
  if (totalGb >= 24) return 8;
  if (totalGb >= 12) return 4;
  return 2;
}
