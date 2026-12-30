import { randomUUID } from "node:crypto";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import type {
  WorkerArchiveRecord,
  WorkerCreateRequest,
  WorkerRecord,
  WorkerView,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { toProjectRecord } from "../../persistence/mappers";
import { nowIso } from "../../persistence/time";
import {
  assertImageCapableWorkerModel,
  developmentSystemPrompt,
  modelInputs,
  remoteWorkspaceSystemPrompt,
  summarySystemPrompt,
  systemPromptForOs,
} from "../worker-runtime.policy";
import { scheduleTick } from "./claim";
import { attach, detachActive } from "./lifecycle";
import { restoreContext } from "./resume";
import {
  brokerBaseUrl,
  cuaBrokerBaseUrl,
  errorMessage,
  requireWorker,
  requireVm,
  view,
} from "./shared";
import type { WorkerGuestTarget, WorkerRuntimeContext } from "./types";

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
  if (isSsh && input.developmentMode === true) {
    throw new PersistenceError("validation_failed", "SSH 远程目标不支持插件开发 Worker 模式");
  }
  if (!isSsh && vm.powerState !== "running") {
    throw new PersistenceError("conflict", "只有运行中的 VM 可以启动 Worker");
  }
  if (isSsh) {
    if (!ctx.sshTargets) throw new PersistenceError("unavailable", "SSH 目标运行桥接未配置");
    await ctx.sshTargets.ensureRunning(input.vmId);
  }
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
  if (!archive && input.forceNew !== true) {
    const existing = await ctx.workers.findReusable(input.projectId, input.vmId, conversationId);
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
  const model = await ctx.providers.resolve(input.providerId, input.model);
  if (!isSsh) assertImageCapableWorkerModel(model);
  const bridge = isSsh ? await ctx.sshTargets!.getWorkerBridgeInfo(input.vmId) : null;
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
  if (
    handshake.engineVersion !== PI_ENGINE_VERSION ||
    handshake.sessionVersion !== PI_SESSION_FORMAT_VERSION
  ) {
    throw new PersistenceError(
      "conflict",
      `Worker 版本不兼容：要求 Pi ${PI_ENGINE_VERSION} / Session ${PI_SESSION_FORMAT_VERSION}，Guest 为 ${handshake.engineVersion} / ${handshake.sessionVersion}`,
    );
  }
  if (isSsh && !handshake.features?.includes("workspace_broker")) {
    throw new PersistenceError(
      "unavailable",
      "远端 Worker Runtime 不支持 workspace_broker 特性；请重新部署匹配版本的远端运行时",
    );
  }
  const worker = await ctx.workers.createWorker({
    projectId: input.projectId,
    vmId: input.vmId,
    conversationId,
    engineType: "pi-rpc",
    engineVersion: handshake.engineVersion,
    capabilitySet: isSsh
      ? ["remote_workspace"]
      : input.developmentMode === true
        ? ["computer_use", "filesystem", "shell"]
        : ["computer_use"],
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
    const basePrompt = isSsh
      ? remoteWorkspaceSystemPrompt(binding.guest_workspace_path, bridge?.shellPath)
      : systemPromptForOs(ctx.systemPrompt, vm.osFamily);
    const handle = await connection.startSession({
      workerId: worker.id,
      projectId: worker.projectId,
      vmId: worker.vmId,
      workspacePath: binding.guest_workspace_path,
      engineType: "pi-rpc",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      systemPrompt: archive
        ? summarySystemPrompt(basePrompt, archive.summary, isSsh)
        : developmentSystemPrompt(basePrompt, !isSsh && input.developmentMode === true),
      capabilities: isSsh
        ? ["remote_workspace"]
        : input.developmentMode === true
          ? ["computer_use", "filesystem", "shell"]
          : ["computer_use"],
      mcpEnabled,
      provider: model.provider.id,
      model: model.model.id,
      modelBroker: {
        baseUrl: bridge ? bridge.modelBrokerBaseUrl : brokerBaseUrl(ctx),
        token: token.token,
        provider: model.provider.id,
        model: model.model.id,
        api: model.provider.api,
        reasoning: model.model.reasoning === true,
        input: [...modelInputs(model)],
      },
      ...(bridge
        ? { workspaceBroker: { baseUrl: bridge.workspaceBrokerBaseUrl, token: cuaToken.token } }
        : { computerUse: { baseUrl: cuaBrokerBaseUrl(ctx), token: cuaToken.token } }),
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
      ctx.cuaTokens.bindSession(cuaToken.context.id, handle.sessionId),
    ]);
    const updated = await ctx.workers.updateRuntime(worker.id, {
      status: "idle",
      agentSessionRef: handle.archiveRef ?? null,
      sessionVersion: handle.sessionVersion ?? handshake.sessionVersion,
      pluginSnapshotId: pluginSession.pluginSnapshotId ?? null,
      lastHeartbeatAt: nowIso(),
      lastErrorCode: null,
      lastErrorMessage: null,
      brokerTokenId: token.context.id,
      providerId: model.provider.id,
      modelId: model.model.id,
    });
    attach(ctx, worker.id, connection, handle, token.context.id, cuaToken.context.id);
    if (archive) {
      await restoreContext(ctx, worker, binding.guest_workspace_path, archive, "summary", null);
      scheduleTick(ctx);
      return view(ctx, await requireWorker(ctx, worker.id));
    }
    scheduleTick(ctx);
    return view(ctx, updated ?? worker);
  } catch (error) {
    detachActive(ctx, worker.id);
    await Promise.all([
      ctx.tokens.revoke(token.context.id, "worker_start_failed"),
      ctx.cuaTokens.revoke(cuaToken.context.id, "worker_start_failed"),
      ctx.development?.revokeWorker(worker.id) ?? Promise.resolve(),
    ]);
    await ctx.workers.updateRuntime(worker.id, {
      status: "failed",
      lastErrorCode: "worker_start_failed",
      lastErrorMessage: errorMessage(error),
    });
    throw new PersistenceError("unavailable", `Worker 会话启动失败：${errorMessage(error)}`);
  }
}

async function issueWorkerTokens(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  providerId: string,
  modelId: string,
  audience: "cua" | "workspace" = "cua",
) {
  const token = await ctx.tokens.issue({
    workerId: worker.id,
    vmId: worker.vmId,
    sessionId: "pending",
    providerId,
    model: modelId,
    taskId: null,
  });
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
