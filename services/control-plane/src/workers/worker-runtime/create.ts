import { randomUUID } from "node:crypto";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import {
  AGENT_PROFILE_DEFAULT_ID,
  type AgentProfileRecord,
  type WorkerArchiveRecord,
  type WorkerCreateRequest,
  type WorkerRecord,
  type WorkerView,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { toProjectRecord } from "../../persistence/mappers";
import { nowIso } from "../../persistence/time";
import {
  developmentSystemPrompt,
  headlessSystemPrompt,
  modelInputs,
  modelSpecMetadata,
  offlineNativeSystemPrompt,
  remoteWorkspaceSystemPrompt,
  summarySystemPrompt,
  systemPromptForOs,
} from "../worker-runtime.policy";
import { isSafePosixPath, posixQuote } from "../../ssh/ssh-util";
import { admitWorkerTargetMemory } from "./admission";
import { assertTargetBrowserAvailable } from "./browser-capability";
import { scheduleTick } from "./claim";
import { attach, detachActive, normalizeOfflineBudgetMs } from "./lifecycle";
import { assertWorkerModelForVm, workerSessionCapabilities } from "./vm-capabilities";
import { restoreContext } from "./resume";
import { ensureExecutionWorkspace } from "./workspace-prepare";
import {
  brokerBaseUrl,
  cuaBrokerBaseUrl,
  errorMessage,
  requireWorker,
  requireVm,
  view,
} from "./shared";
import type { WorkerGuestTarget, WorkerRuntimeContext, WorkerSshBridge } from "./types";

export async function createWorker(
  ctx: WorkerRuntimeContext,
  input: WorkerCreateRequest,
): Promise<WorkerView> {
  const project = await ctx.db
    .selectFrom("projects")
    .selectAll()
    .where("id", "=", input?.projectId)
    .executeTakeFirst();
  if (!project) throw new PersistenceError("not_found", `项目不存在：${input?.projectId}`);
  if (project.archived_at) throw new PersistenceError("conflict", "已归档项目不能创建 Worker");
  if (input.developmentMode === true && !ctx.development) {
    throw new PersistenceError("unavailable", "插件开发 Broker 不可用");
  }
  const mcpEnabled = toProjectRecord(project).agentConfig.mcpEnabled;
  const binding = await ctx.db
    .selectFrom("project_vm_bindings")
    .select(["guest_workspace_path"])
    .where("project_id", "=", input.projectId)
    .where("vm_id", "=", input.vmId)
    .executeTakeFirst();
  if (!binding) throw new PersistenceError("validation_failed", "目标 VM 尚未绑定到该项目");
  const vm = await requireVm(ctx, input.vmId);
  const isSsh = vm.targetKind === "ssh";
  // Server-edition VMs have no desktop: native filesystem/shell stay local to
  // the guest, and the CUA broker channel is completion-only (no desktop tools).
  const headless = !isSsh && vm.edition === "server";
  if (isSsh && input.developmentMode === true) {
    throw new PersistenceError("validation_failed", "SSH 远程目标不支持插件开发 Worker 模式");
  }
  if (!isSsh && vm.powerState !== "running") {
    throw new PersistenceError("conflict", "只有运行中的 VM 可以启动 Worker");
  }
  const profile = await resolveAgentProfile(ctx, input.agentProfileId);
  const offline =
    profile !== undefined && profile.credentialMode === "direct" && profile.toolPolicy === "native";
  if (profile?.engineType === "claude-code" && (!isSsh || !offline)) {
    throw new PersistenceError(
      "validation_failed",
      "Claude Code 引擎目前只支持直连（云端离线）会话：目标必须是 SSH 远程主机，且 agent 档案必须配置 credentialMode=direct、toolPolicy=native",
    );
  }
  if (offline && !isSsh) {
    throw new PersistenceError("unavailable", "云端离线模式仅适用于 SSH 远程目标");
  }
  if (isSsh && !ctx.sshTargets) throw new PersistenceError("unavailable", "SSH 目标运行桥接未配置");
  const archive = input.restoreArchiveId
    ? await requireArchiveForRestore(ctx, input.restoreArchiveId, input.projectId, input.vmId)
    : undefined;
  const conversationInput =
    archive && !input.conversationId ? { ...input, conversationId: archive.conversationId } : input;
  const conversationId = await resolveConversation(ctx, conversationInput);
  if (isSsh) {
    const otherTargetWorker = await ctx.db
      .selectFrom("workers")
      .innerJoin("vm_instances", "vm_instances.id", "workers.vm_id")
      .select(["workers.vm_id as vm_id", "vm_instances.target_kind as target_kind"])
      .where("workers.conversation_id", "=", conversationId)
      .where("workers.archived_at", "is", null)
      .where("workers.vm_id", "!=", input.vmId)
      .execute();
    if (otherTargetWorker.some((row) => row.target_kind === "ssh" || isSsh)) {
      throw new PersistenceError(
        "conflict",
        "该项目会话已绑定到其他执行主机（单会话单主机）；请新建会话操作另一台主机",
      );
    }
  }
  const model = await resolveWorkerModel(ctx, input, profile);
  if (!isSsh) assertWorkerModelForVm(vm.edition, model);
  if (offline && profile && model.provider.id !== profile.providerId) {
    throw new PersistenceError("conflict", "直连档案只能使用档案指定的网关");
  }
  // Reject local configuration and conversation conflicts before remote deployment.
  if (isSsh && ctx.sshTargets) {
    await ctx.sshTargets.ensureRunning(input.vmId);
    // Create the per-project directory even before offline preflight checks test -w.
    await ctx.sshTargets.ensureWorkspaceReady?.(input.vmId, binding.guest_workspace_path, {
      create: true,
      ensureConnected: false,
    });
  }
  if (!archive && input.forceNew !== true) {
    // Reuse only a live session on the requested engine and resolved model.
    // An explicit agentProfileId additionally pins the profile; when omitted,
    // any matching profile on the same engine/model may be reused.
    // Non-matching Workers in this conversation neither get reused nor block
    // creation with a conflict.
    const existing = await ctx.workers.findReusable(input.projectId, input.vmId, conversationId, {
      engineType: profile?.engineType ?? "pi-rpc",
      providerId: model.provider.id,
      modelId: model.model.id,
      ...(input.agentProfileId !== undefined ? { agentProfileId: input.agentProfileId } : {}),
    });
    if (existing) {
      if (!ctx.state.active.has(existing.id)) {
        throw new PersistenceError(
          "conflict",
          `Worker ${existing.id} 已存在（${existing.status}）；请恢复或归档后重试`,
        );
      }
      return view(ctx, existing);
    }
  }
  const bridge = isSsh ? await ctx.sshTargets!.getWorkerBridgeInfo(input.vmId) : null;
  await assertTargetBrowserAvailable(ctx, { vmId: input.vmId, isSsh, profile });
  let offlineCredential: string | null = null;
  let offlineCredentialSource: OfflineCredentialSource | null = null;
  if (offline) {
    if (model.provider.credentialCapability === "none") {
      throw new PersistenceError(
        "validation_failed",
        "无鉴权（credentialCapability=none）网关首版只支持隧道模式，禁止创建直连（云端离线）Worker",
      );
    }
    if (!bridge || !ctx.sshTargets) {
      throw new PersistenceError("unavailable", "SSH 目标运行桥接未配置");
    }
    await runOfflinePreflight(ctx.sshTargets, input.vmId, binding.guest_workspace_path);
    assertDirectGatewayReachable(model.provider.baseUrl);
    const credentialRef = profile?.credentialRef ?? null;
    offlineCredential = await readOfflineCredential(
      ctx,
      credentialRef,
      model.provider.credentialProviderId,
    );
    offlineCredentialSource = credentialRef === null ? "provider_main_key" : "profile_sub_key";
  }
  let target: WorkerGuestTarget;
  if (isSsh && bridge) {
    target = {
      workerId: "",
      vmId: input.vmId,
      host: "127.0.0.1",
      hostPort: bridge.localWorkerPort,
      storageRoot: bridge.storageRoot,
      tokenFile: bridge.tokenFile,
    };
  } else {
    const runtime = await ctx.supervisor.get(input.vmId);
    if (!runtime.workerHostPort) {
      throw new PersistenceError("unavailable", "该 VM 没有分配 Guest Worker RPC 回环端口");
    }
    target = {
      workerId: "",
      vmId: input.vmId,
      hostPort: runtime.workerHostPort,
      storageRoot: vm.storageRoot,
    };
  }
  const connection = ctx.connectorFactory(target);
  const handshake = await connection.handshake().catch((error: unknown) => {
    throw new PersistenceError(
      "unavailable",
      `无法连接${isSsh ? "远程目标隧道内" : " Guest"} Worker RPC：${error instanceof Error ? error.message : String(error)}`,
    );
  });
  if (!handshake.compatible) {
    throw new PersistenceError(
      "conflict",
      `Worker RPC/Engine 版本不兼容（protocol=${handshake.protocolVersion}, engine=${handshake.engineVersion}, session=${handshake.sessionVersion}）`,
    );
  }
  const advertisedEngines = advertisedEnginesFromHandshake(handshake);
  const requestedEngine = profile?.engineType ?? "pi-rpc";
  const engine = advertisedEngines.find((candidate) => candidate.engineType === requestedEngine);
  if (!engine) {
    const available = advertisedEngines.map((candidate) => candidate.engineType).join("、");
    throw new PersistenceError(
      "unavailable",
      `目标未安装该 agent 引擎：${requestedEngine}（可用：${available || "无"}）`,
    );
  }
  // Pi must match the pinned engine and session format regardless of whether the
  // target advertised it through legacy fields or the engines list; other
  // engines keep trusting their advertised versions.
  if (
    engine.engineType === "pi-rpc" &&
    (engine.engineVersion !== PI_ENGINE_VERSION ||
      engine.sessionVersion !== PI_SESSION_FORMAT_VERSION)
  ) {
    throw new PersistenceError(
      "conflict",
      `Worker 版本不兼容：要求 Pi ${PI_ENGINE_VERSION} / Session ${PI_SESSION_FORMAT_VERSION}，Guest 为 ${engine.engineVersion} / ${engine.sessionVersion}`,
    );
  }
  if (offline && !hasOfflineRuntimeFeatures(handshake.features)) {
    throw new PersistenceError("unavailable", "远端运行时版本过旧，不支持云端离线模式");
  }
  if (isSsh && !offline && !handshake.features?.includes("workspace_broker")) {
    throw new PersistenceError(
      "unavailable",
      "远端 Worker Runtime 不支持 workspace_broker 特性；请重新部署匹配版本的远端运行时",
    );
  }
  const workspacePath = await ensureExecutionWorkspace(ctx, {
    connection,
    target,
    projectId: input.projectId,
    vmId: input.vmId,
    osFamily: vm.osFamily,
    isSsh,
    workspacePath: binding.guest_workspace_path,
  });
  const memoryAdmission = await admitWorkerTargetMemory(ctx, {
    vmId: input.vmId,
    isSsh,
    profile,
  });
  const capabilities = workerSessionCapabilities({
    offline,
    isRemote: isSsh,
    edition: vm.edition,
    developmentMode: input.developmentMode === true,
    profile,
  });
  const worker = await ctx.workers.createWorker({
    projectId: input.projectId,
    vmId: input.vmId,
    conversationId,
    engineType: engine.engineType,
    engineVersion: engine.engineVersion,
    agentProfileId: profile?.id ?? null,
    capabilitySet: [...capabilities],
    developmentMode: !isSsh && input.developmentMode === true,
    developmentAutoEnable:
      !isSsh && input.developmentMode === true && input.aiPluginAutoEnable === true,
  });
  let issuedTokens: Awaited<ReturnType<typeof issueWorkerTokens>>;
  try {
    issuedTokens = await issueWorkerTokens(
      ctx,
      worker,
      model.provider.id,
      model.model.id,
      isSsh ? "workspace" : "cua",
    );
  } catch (error) {
    await ctx.workers.updateRuntime(worker.id, {
      status: "failed",
      currentTaskId: null,
      lastErrorCode: "token_issue_failed",
      lastErrorMessage: errorMessage(error),
    });
    throw error;
  }
  const { token, cuaToken } = issuedTokens;
  const cuaTokenValue = cuaToken?.token;
  try {
    const pluginSession = await newPluginSession(ctx, worker.id, worker.projectId);
    const development =
      input.developmentMode === true
        ? await ctx.development!.issue({
            workerId: worker.id,
            projectId: worker.projectId,
            autoEnable: input.aiPluginAutoEnable === true,
          })
        : null;
    const basePrompt = offline
      ? offlineNativeSystemPrompt(workspacePath)
      : isSsh
        ? remoteWorkspaceSystemPrompt(workspacePath, bridge?.shellPath)
        : headless
          ? headlessSystemPrompt(ctx.systemPrompt, vm.osFamily)
          : systemPromptForOs(ctx.systemPrompt, vm.osFamily);
    const handle = await connection.startSession({
      workerId: worker.id,
      projectId: worker.projectId,
      vmId: worker.vmId,
      workspacePath,
      engineType: engine.engineType,
      engineVersion: engine.engineVersion,
      sessionVersion: engine.sessionVersion,
      systemPrompt: archive
        ? summarySystemPrompt(basePrompt, archive.summary, isSsh, headless)
        : developmentSystemPrompt(basePrompt, !isSsh && input.developmentMode === true),
      capabilities,
      memoryAdmission,
      // Offline Workers must not load unvetted external MCP servers/tools.
      mcpEnabled: offline ? false : mcpEnabled,
      provider: model.provider.id,
      model: model.model.id,
      ...(offline
        ? {
            modelDirect: {
              baseUrl: model.provider.baseUrl,
              api: model.provider.api,
              provider: model.provider.id,
              model: model.model.id,
              credential: offlineCredential!,
              reasoning: model.model.reasoning === true,
              input: [...modelInputs(model)],
              ...modelSpecMetadata(model.model),
            },
            offline: { budgetMs: normalizeOfflineBudgetMs(bridge!.offlineBudgetMs) },
          }
        : {
            modelBroker: {
              baseUrl: bridge ? bridge.modelBrokerBaseUrl : brokerBaseUrl(ctx),
              token: token.token,
              provider: model.provider.id,
              model: model.model.id,
              api: model.provider.api,
              reasoning: model.model.reasoning === true,
              input: [...modelInputs(model)],
              ...modelSpecMetadata(model.model),
            },
            ...(bridge && cuaTokenValue
              ? {
                  workspaceBroker: {
                    baseUrl: bridge.workspaceBrokerBaseUrl,
                    token: cuaTokenValue,
                  },
                }
              : {}),
            ...(!bridge && cuaTokenValue
              ? {
                  computerUse: {
                    baseUrl: cuaBrokerBaseUrl(ctx),
                    token: cuaTokenValue,
                    ...(headless ? { completionOnly: true } : {}),
                  },
                }
              : {}),
          }),
      ...pluginSession,
      ...(development
        ? {
            pluginDevelopment: {
              baseUrl: ctx.development!.guestBaseUrl(),
              token: development.token,
            },
          }
        : {}),
    });
    await Promise.all([
      ctx.tokens.bindSession(token.context.id, handle.sessionId),
      ...(cuaToken ? [ctx.cuaTokens.bindSession(cuaToken.context.id, handle.sessionId)] : []),
    ]);
    const updated = await ctx.workers.updateRuntime(worker.id, {
      status: "idle",
      agentSessionRef: handle.archiveRef ?? null,
      sessionVersion: handle.sessionVersion ?? engine.sessionVersion,
      pluginSnapshotId: pluginSession.pluginSnapshotId ?? null,
      lastHeartbeatAt: nowIso(),
      lastErrorCode: null,
      lastErrorMessage: null,
      brokerTokenId: token.context.id,
      providerId: model.provider.id,
      modelId: model.model.id,
    });
    attach(ctx, worker.id, connection, handle, token.context.id, cuaToken?.context.id ?? null, {
      offline,
      credentialSource: offlineCredentialSource
        ? {
            source: offlineCredentialSource,
            credentialRef: profile?.credentialRef ?? null,
            providerId: model.provider.id,
          }
        : null,
    });
    if (offline && offlineCredentialSource) {
      await recordOfflineCredentialSource(ctx, {
        workerId: worker.id,
        source: offlineCredentialSource,
        credentialRef: profile?.credentialRef ?? null,
        providerId: model.provider.id,
      });
    }
    if (archive) {
      await restoreContext(ctx, worker, workspacePath, archive, "summary", null);
      scheduleTick(ctx);
      return view(ctx, await requireWorker(ctx, worker.id));
    }
    scheduleTick(ctx);
    return view(ctx, updated ?? worker);
  } catch (error) {
    detachActive(ctx, worker.id);
    const safeMessage = redactCredential(errorMessage(error), offlineCredential);
    await Promise.all([
      ctx.tokens.revoke(token.context.id, "worker_start_failed"),
      ...(cuaToken ? [ctx.cuaTokens.revoke(cuaToken.context.id, "worker_start_failed")] : []),
      ctx.development?.revokeWorker(worker.id) ?? Promise.resolve(),
    ]);
    await ctx.workers.updateRuntime(worker.id, {
      status: "failed",
      lastErrorCode: "worker_start_failed",
      lastErrorMessage: safeMessage,
    });
    throw new PersistenceError("unavailable", `Worker 会话启动失败：${safeMessage}`);
  }
}

interface AdvertisedEngine {
  engineType: string;
  engineVersion: string;
  sessionVersion: string;
}

function advertisedEnginesFromHandshake(handshake: {
  engineType: string;
  engineVersion: string;
  sessionVersion: string;
  engines?: AdvertisedEngine[];
}): AdvertisedEngine[] {
  if (handshake.engines && handshake.engines.length > 0) return handshake.engines;
  return [
    {
      engineType: handshake.engineType,
      engineVersion: handshake.engineVersion,
      sessionVersion: handshake.sessionVersion,
    },
  ];
}

async function resolveAgentProfile(
  ctx: WorkerRuntimeContext,
  agentProfileId: string | undefined,
): Promise<AgentProfileRecord | undefined> {
  if (agentProfileId !== undefined) {
    if (!ctx.profiles) throw new PersistenceError("unavailable", "Agent 档案服务不可用");
    const profile = await ctx.profiles.get(agentProfileId);
    if (!profile.enabled) {
      throw new PersistenceError("conflict", `该 agent 档案已停用：${profile.name}`);
    }
    return assertProfileModes(profile);
  }
  if (!ctx.profiles) return undefined;
  let profile: AgentProfileRecord;
  try {
    profile = await ctx.profiles.get(AGENT_PROFILE_DEFAULT_ID);
  } catch (error) {
    // A database without the seeded default profile behaves like no profile.
    if (error instanceof PersistenceError && error.code === "not_found") return undefined;
    throw error;
  }
  return assertProfileModes(profile);
}

function assertProfileModes(profile: AgentProfileRecord): AgentProfileRecord {
  const direct = profile.credentialMode === "direct";
  const native = profile.toolPolicy === "native";
  if (direct !== native) {
    throw new PersistenceError("unavailable", "云端离线模式需要同时开启直连凭据与原生工具");
  }
  return profile;
}

const OFFLINE_RUNTIME_FEATURES = ["model_proxy", "journal", "local_sink"] as const;
const OFFLINE_LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "0.0.0.0"] as const;

function hasOfflineRuntimeFeatures(features: readonly string[] | undefined): boolean {
  if (!features) return false;
  return OFFLINE_RUNTIME_FEATURES.every((feature) => features.includes(feature));
}

function assertDirectGatewayReachable(baseUrl: string): void {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    hostname = "";
  }
  if (OFFLINE_LOOPBACK_HOSTS.some((host) => hostname === host)) {
    throw new PersistenceError(
      "unavailable",
      "直连模式要求网关可从云端访问；本机回环网关只能走宿主隧道",
    );
  }
}

type OfflineCredentialSource = "profile_sub_key" | "provider_main_key";

async function readOfflineCredential(
  ctx: WorkerRuntimeContext,
  credentialRef: string | null,
  credentialProviderId: string,
): Promise<string> {
  if (!ctx.credentials) {
    throw new PersistenceError("unavailable", "模型凭据服务不可用");
  }
  let credential: string;
  try {
    if (credentialRef !== null) {
      if (typeof ctx.credentials.getProfileSecret !== "function") {
        throw new PersistenceError("unavailable", "宿主未配置档案子密钥读取");
      }
      credential = await ctx.credentials.getProfileSecret(credentialRef);
    } else {
      credential = await ctx.credentials.getSecret(credentialProviderId);
    }
  } catch (error) {
    // Keep the bridge's not_found so callers can tell a missing sub-key from
    // a bridge outage; its message carries the reference id, never a secret.
    if (error instanceof PersistenceError && error.code === "not_found") {
      throw error;
    }
    throw new PersistenceError("unavailable", errorMessage(error));
  }
  if (!credential) {
    throw new PersistenceError("unavailable", "模型凭据为空");
  }
  return credential;
}

/**
 * Records which credential kind the offline session received. Best-effort
 * diagnostic metadata: it carries the reference id, never the secret.
 */
async function recordOfflineCredentialSource(
  ctx: WorkerRuntimeContext,
  payload: {
    workerId: string;
    source: OfflineCredentialSource;
    credentialRef: string | null;
    providerId: string;
  },
): Promise<void> {
  try {
    await ctx.outbox.append("worker.offline_credential_source", payload, nowIso());
  } catch (error) {
    ctx.logger.warn(`记录离线凭据来源事件失败：${errorMessage(error)}`);
  }
}

/** Constant shell probe: prints any hard system paths writable by this user. */
const OUTSIDE_WORKSPACE_WRITABLE_CHECK =
  'for p in /etc /usr /usr/local /boot /root /var/lib; do if [ -e "$p" ] && [ -w "$p" ]; then printf \'%s \' "$p"; fi; done';

async function runOfflinePreflight(
  bridge: WorkerSshBridge,
  targetId: string,
  workspacePath: string,
): Promise<void> {
  if (!bridge.exec) {
    throw new PersistenceError(
      "unavailable",
      "SSH 目标运行桥接不支持远程命令执行，无法完成专用用户预检",
    );
  }
  if (!isSafePosixPath(workspacePath) || workspacePath === "/") {
    throw new PersistenceError(
      "unavailable",
      `专用用户预检未通过：工作目录路径无效或不能为根目录：${workspacePath}`,
    );
  }
  const exec = bridge.exec.bind(bridge);
  const failures: string[] = [];
  try {
    const uid = await exec(targetId, "id -u");
    const uidText = uid.stdout.trim();
    if (uid.code !== 0 || !/^\d+$/.test(uidText)) {
      failures.push("无法确认当前用户（id -u 执行失败或返回非数字 UID）");
    } else if (uidText === "0") {
      failures.push("当前用户为 root（uid=0）");
    } else if (uidText === "65534") {
      failures.push("当前用户为共享 nobody 账户（uid=65534），必须使用专用系统用户");
    }
  } catch (error) {
    failures.push(`无法确认当前用户（${errorMessage(error)}）`);
  }
  try {
    const groups = await exec(targetId, "id -nG");
    const groupList = groups.stdout.trim().split(/\s+/).filter(Boolean);
    if (groups.code !== 0) {
      failures.push("无法检查用户所属组（id -nG 执行失败）");
    } else if (groupList.includes("sudo") || groupList.includes("wheel")) {
      failures.push("当前用户属于 sudo/wheel 特权组，不满足不能 sudo 的要求");
    }
  } catch (error) {
    failures.push(`无法检查用户所属组（${errorMessage(error)}）`);
  }
  try {
    const sudo = await exec(targetId, "sudo -n true");
    if (sudo.code === 0) {
      failures.push("当前用户可免密 sudo");
    }
  } catch (error) {
    failures.push(`无法检查 sudo 权限（${errorMessage(error)}）`);
  }
  const quotedPath = posixQuote(workspacePath);
  try {
    const directory = await exec(targetId, `test -d ${quotedPath}`);
    if (directory.code !== 0) {
      failures.push(`工作目录不存在：${workspacePath}`);
    }
  } catch (error) {
    failures.push(`无法检查工作目录（${errorMessage(error)}）`);
  }
  try {
    const writable = await exec(targetId, `test -w ${quotedPath}`);
    if (writable.code !== 0) {
      failures.push(`工作目录不可写：${workspacePath}`);
    }
  } catch (error) {
    failures.push(`无法检查工作目录写权限（${errorMessage(error)}）`);
  }
  try {
    const outside = await exec(targetId, OUTSIDE_WORKSPACE_WRITABLE_CHECK);
    if (outside.code !== 0) {
      failures.push("无法检查工作区外目录写权限");
    } else if (outside.stdout.trim()) {
      failures.push(`工作区外系统目录可写（${outside.stdout.trim()}），不满足专用用户边界`);
    }
  } catch (error) {
    failures.push(`无法检查工作区外目录写权限（${errorMessage(error)}）`);
  }
  if (failures.length > 0) {
    throw new PersistenceError("unavailable", `专用用户预检未通过：${failures.join("；")}`);
  }
}

function redactCredential(message: string, credential: string | null): string {
  if (!credential) return message;
  return message.split(credential).join("[REDACTED]");
}

async function resolveWorkerModel(
  ctx: WorkerRuntimeContext,
  input: WorkerCreateRequest,
  profile: AgentProfileRecord | undefined,
) {
  // An explicit provider/model always overrides the profile's model source.
  if (input.providerId !== undefined || input.model !== undefined) {
    return ctx.providers.resolve(input.providerId, input.model, "worker");
  }
  if (profile && ctx.profiles) {
    return ctx.profiles.resolveModel(profile.id);
  }
  return ctx.providers.resolve(input.providerId, input.model);
}

async function issueWorkerTokens(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  providerId: string,
  modelId: string,
  audience: "cua" | "workspace" | null = "cua",
) {
  const token = await ctx.tokens.issue({
    workerId: worker.id,
    vmId: worker.vmId,
    sessionId: "pending",
    providerId,
    model: modelId,
    taskId: null,
  });
  // Server-edition Workers hold a CUA-audience token only for vm_task_complete:
  // requireBinding rejects every desktop CUA endpoint on server-edition VMs.
  if (audience === null) return { token, cuaToken: null };
  try {
    const cuaToken = await ctx.cuaTokens.issue({
      workerId: worker.id,
      vmId: worker.vmId,
      sessionId: "pending",
      taskId: null,
      audience,
    });
    return { token, cuaToken };
  } catch (error) {
    await ctx.tokens.revoke(token.context.id, "token_issue_failed").catch(() => undefined);
    throw error;
  }
}

async function newPluginSession(
  ctx: WorkerRuntimeContext,
  workerId: string,
  projectId: string,
): Promise<Pick<WorkerSessionSpec, "pluginSnapshotId" | "pluginPackages">> {
  if (!ctx.plugins) return {};
  const snapshot = await ctx.plugins.snapshot(workerId, projectId);
  return {
    pluginSnapshotId: snapshot.id,
    pluginPackages: await ctx.plugins.packages(snapshot),
  };
}

async function resolveConversation(
  ctx: WorkerRuntimeContext,
  input: WorkerCreateRequest,
): Promise<string> {
  if (input.conversationId) {
    const conversation = await ctx.db
      .selectFrom("conversations")
      .select(["id", "project_id", "kind"])
      .where("id", "=", input.conversationId)
      .executeTakeFirst();
    if (!conversation || conversation.project_id !== input.projectId) {
      throw new PersistenceError("validation_failed", "会话不属于该项目");
    }
    return conversation.id;
  }
  const existing = await ctx.db
    .selectFrom("conversations")
    .select("id")
    .where("project_id", "=", input.projectId)
    .where("kind", "=", "project")
    .orderBy("last_message_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (existing) return existing.id;
  const now = nowIso();
  const id = randomUUID();
  await ctx.db
    .insertInto("conversations")
    .values({
      id,
      kind: "project",
      project_id: input.projectId,
      title: "项目 Worker 会话",
      created_at: now,
      last_message_at: now,
    })
    .execute();
  return id;
}

async function requireArchiveForRestore(
  ctx: WorkerRuntimeContext,
  archiveId: string,
  projectId: string,
  vmId: string,
): Promise<WorkerArchiveRecord> {
  const archive = await ctx.archives.get(archiveId);
  if (!archive) throw new PersistenceError("not_found", `归档不存在：${archiveId}`);
  if (archive.projectId !== projectId || archive.vmId !== vmId) {
    throw new PersistenceError("validation_failed", "归档不属于目标项目或 VM");
  }
  return archive;
}
