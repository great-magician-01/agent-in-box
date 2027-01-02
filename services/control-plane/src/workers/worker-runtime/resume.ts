import { randomUUID } from "node:crypto";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import type {
  AgentProfileRecord,
  ModelDefinition,
  VmEdition,
  WorkerArchiveRecord,
  WorkerRecord,
  WorkerRestoreMode,
  WorkerResumeContextRecord,
  WorkerResumeEnvironment,
  WorkerResumeRequest,
  WorkerResumeResult,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { toProjectRecord } from "../../persistence/mappers";
import { nowIso } from "../../persistence/time";
import {
  createWorkerResumeEnvironment,
  developmentSystemPrompt,
  headlessSystemPrompt,
  modelInputs,
  modelSpecMetadata,
  normalizeResumeMode,
  remoteWorkspaceSystemPrompt,
  resumeBrief,
  summarySystemPrompt,
  systemPromptForOs,
} from "../worker-runtime.policy";
import { captureWorkerResumeScreenshot } from "../worker-resume-screenshot";
import { admitWorkerTargetMemory, type WorkerMemoryAdmissionSpec } from "./admission";
import { assertTargetBrowserAvailable } from "./browser-capability";
import { scheduleTick } from "./claim";
import { attach, detachActive } from "./lifecycle";
import { ensureExecutionWorkspace } from "./workspace-prepare";
import { assertWorkerModelForVm, workerSessionCapabilities } from "./vm-capabilities";
import {
  brokerBaseUrl,
  cuaBrokerBaseUrl,
  errorMessage,
  requireVm,
  requireWorker,
  view,
} from "./shared";
import type { CapturedResumeContext, WorkerGuestTarget, WorkerRuntimeContext } from "./types";

export async function resumeWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  request: WorkerResumeRequest = {},
  signal?: AbortSignal,
): Promise<WorkerResumeResult> {
  signal?.throwIfAborted();
  const worker = await requireWorker(ctx, workerId);
  if (ctx.state.active.has(workerId)) throw new PersistenceError("conflict", "Worker 已经连接");
  if (worker.status !== "archived" && worker.status !== "failed") {
    throw new PersistenceError("conflict", `Worker 状态 ${worker.status} 不能恢复`);
  }
  const profile = await assertResumableProfile(ctx, worker);
  const mode = normalizeResumeMode(request.mode);
  const archive = await ctx.archives.latestForWorker(workerId, "available");
  const nativeRef = worker.agentSessionRef ?? archive?.archiveRef ?? null;
  const summaryText = archive?.summary ?? worker.archiveSummary ?? null;
  const nativeCompatible =
    worker.engineType === "pi-rpc" &&
    worker.engineVersion === PI_ENGINE_VERSION &&
    (worker.sessionVersion === null || worker.sessionVersion === PI_SESSION_FORMAT_VERSION) &&
    (!archive ||
      (archive.engineVersion === PI_ENGINE_VERSION &&
        archive.sessionVersion === PI_SESSION_FORMAT_VERSION));
  let restoreMode: WorkerRestoreMode;
  let notice: string | null = null;
  if (mode === "native") {
    if (!nativeRef) throw new PersistenceError("conflict", "Worker 没有可恢复的原生会话");
    if (!nativeCompatible) {
      throw new PersistenceError(
        "conflict",
        `原生会话版本不兼容：要求 Pi ${PI_ENGINE_VERSION} / Session ${PI_SESSION_FORMAT_VERSION}`,
      );
    }
    restoreMode = "native";
  } else if (mode === "summary") {
    if (!summaryText) throw new PersistenceError("conflict", "Worker 没有可用的归档摘要");
    restoreMode = "summary";
  } else if (nativeRef && nativeCompatible) {
    restoreMode = "native";
  } else if (summaryText) {
    restoreMode = "summary";
    notice = nativeRef
      ? `原生会话版本不兼容（engine=${worker.engineVersion}, session=${worker.sessionVersion ?? "未知"}），已按归档摘要创建新的 Agent Session`
      : "Worker 没有可恢复的原生会话，已按归档摘要创建新的 Agent Session";
  } else {
    throw new PersistenceError("conflict", "Worker 没有可恢复的会话引用或摘要");
  }
  const [binding, vm, model, project] = await Promise.all([
    ctx.db
      .selectFrom("project_vm_bindings")
      .select(["guest_workspace_path"])
      .where("project_id", "=", worker.projectId)
      .where("vm_id", "=", worker.vmId)
      .executeTakeFirst(),
    requireVm(ctx, worker.vmId),
    ctx.providers.resolve(worker.providerId ?? undefined, worker.modelId ?? undefined),
    ctx.db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", worker.projectId)
      .executeTakeFirstOrThrow(),
  ]);
  if (!binding) throw new PersistenceError("conflict", "目标 VM 已解绑，不能恢复 Worker");
  const isSsh = vm.targetKind === "ssh";
  // Server-edition VMs have no desktop: the resumed Worker keeps native
  // filesystem and shell tools plus the completion-only CUA channel, with no
  // desktop tools, CUA screen surface or desktop prompt.
  const vmEdition: VmEdition = isSsh ? "desktop" : vm.edition;
  const headless = vmEdition === "server";
  if (!isSsh) assertWorkerModelForVm(vm.edition, model);
  if (isSsh) {
    if (!ctx.sshTargets) throw new PersistenceError("unavailable", "SSH 目标运行桥接未配置");
    await ctx.sshTargets.ensureRunning(worker.vmId);
  } else if (vm.powerState !== "running") {
    throw new PersistenceError("conflict", "目标 VM 未运行");
  }
  let target: WorkerGuestTarget;
  let remoteBridge: Awaited<
    ReturnType<NonNullable<typeof ctx.sshTargets>["getWorkerBridgeInfo"]>
  > | null = null;
  if (isSsh) {
    remoteBridge = await ctx.sshTargets!.getWorkerBridgeInfo(worker.vmId);
    target = {
      workerId,
      vmId: worker.vmId,
      host: "127.0.0.1",
      hostPort: remoteBridge.localWorkerPort,
      storageRoot: remoteBridge.storageRoot,
      tokenFile: remoteBridge.tokenFile,
    };
  } else {
    const runtime = await ctx.supervisor.get(worker.vmId);
    if (!runtime.workerHostPort) {
      throw new PersistenceError("unavailable", "VM 没有 Worker RPC 端口");
    }
    target = {
      workerId,
      vmId: worker.vmId,
      hostPort: runtime.workerHostPort,
      storageRoot: vm.storageRoot,
    };
  }
  await assertTargetBrowserAvailable(ctx, {
    vmId: worker.vmId,
    isSsh,
    profile,
    persistedCapabilities: worker.capabilitySet,
  });
  const memoryAdmission = await admitWorkerTargetMemory(ctx, {
    vmId: worker.vmId,
    isSsh,
    profile,
  });
  signal?.throwIfAborted();
  await ctx.workers.updateRuntime(workerId, {
    status: worker.status === "failed" ? "starting" : "restoring",
    currentTaskId: null,
    lastErrorCode: null,
    lastErrorMessage: null,
  });
  let connection = ctx.connectorFactory(target);
  const workspacePath = await ensureExecutionWorkspace(ctx, {
    connection,
    target,
    projectId: worker.projectId,
    vmId: worker.vmId,
    osFamily: vm.osFamily,
    isSsh,
    workspacePath: binding.guest_workspace_path,
  });
  const { token, cuaToken } = await issueResumeTokens(
    ctx,
    worker,
    model.provider.id,
    model.model.id,
    isSsh ? "workspace" : "cua",
  );
  try {
    const development =
      !isSsh && worker.developmentMode === true
        ? await ctx.development?.issue({
            workerId,
            projectId: worker.projectId,
            autoEnable: worker.developmentAutoEnable === true,
          })
        : null;
    if (!isSsh && worker.developmentMode === true && !development) {
      throw new PersistenceError("unavailable", "插件开发 Broker 不可用");
    }
    const basePrompt = isSsh
      ? remoteWorkspaceSystemPrompt(workspacePath, remoteBridge?.shellPath)
      : headless
        ? headlessSystemPrompt(ctx.systemPrompt, vm.osFamily)
        : systemPromptForOs(ctx.systemPrompt, vm.osFamily);
    const baseSpec = await existingPluginSession(
      ctx,
      worker,
      sessionSpec(
        ctx,
        worker,
        vmEdition,
        workspacePath,
        model.provider.id,
        model.model.id,
        token.token,
        cuaToken?.token ?? null,
        model.provider.api,
        model.model.reasoning === true,
        restoreMode === "summary" && summaryText
          ? summarySystemPrompt(basePrompt, summaryText, isSsh, headless)
          : isSsh || headless
            ? basePrompt
            : undefined,
        toProjectRecord(project).agentConfig.mcpEnabled,
        modelInputs(model),
        remoteBridge
          ? {
              modelBaseUrl: remoteBridge.modelBrokerBaseUrl,
              workspaceBaseUrl: remoteBridge.workspaceBrokerBaseUrl,
            }
          : null,
        { profile, memoryAdmission },
        model.model,
      ),
    );
    if (development) {
      baseSpec.pluginDevelopment = {
        baseUrl: ctx.development!.guestBaseUrl(),
        token: development.token,
      };
    }
    let handle: WorkerSessionHandle;
    if (restoreMode === "native" && nativeRef) {
      try {
        handle = await connection.resume(nativeRef, baseSpec);
      } catch (error) {
        if (mode !== "auto" || !summaryText) throw error;
        restoreMode = "summary";
        notice = `原生会话恢复失败（${errorMessage(error)}），已按归档摘要创建新的 Agent Session`;
        connection = ctx.connectorFactory(target);
        handle = await connection.startSession({
          ...baseSpec,
          systemPrompt: summarySystemPrompt(basePrompt, summaryText, isSsh, headless),
        });
      }
    } else {
      handle = await connection.startSession(baseSpec);
    }
    await Promise.all([
      ctx.tokens.bindSession(token.context.id, handle.sessionId),
      ...(cuaToken ? [ctx.cuaTokens.bindSession(cuaToken.context.id, handle.sessionId)] : []),
    ]);
    signal?.throwIfAborted();
    await ctx.workers.updateRuntime(workerId, {
      status: "restoring",
      currentTaskId: null,
      agentSessionRef: handle.archiveRef ?? nativeRef,
      sessionVersion: handle.sessionVersion ?? worker.sessionVersion,
      lastHeartbeatAt: nowIso(),
      lastErrorCode: null,
      lastErrorMessage: null,
      brokerTokenId: token.context.id,
    });
    await ctx.db
      .updateTable("workers")
      .set({ archived_at: null })
      .where("id", "=", workerId)
      .execute();
    attach(ctx, workerId, connection, handle, token.context.id, cuaToken?.context.id ?? null, {
      offline: baseSpec.modelDirect !== undefined,
    });
    const context = await restoreContext(
      ctx,
      worker,
      workspacePath,
      archive ?? null,
      restoreMode,
      notice,
    );
    signal?.throwIfAborted();
    if (archive) await ctx.archives.markRestored(archive.id);
    if (!context.injected) {
      const retryHint = headless
        ? "恢复环境注入失败，请在下一回合先检查工作区与目标状态"
        : "恢复环境注入失败，请在下一回合先调用 vm_screenshot 重新观察";
      notice = `${notice ? `${notice}；` : ""}${retryHint}`;
      await ctx.workers.updateRuntime(workerId, { status: "idle", currentTaskId: null });
    }
    ctx.logger.log(
      `Worker ${workerId} restored with ${restoreMode} session${notice ? `: ${notice}` : ""}`,
    );
    await ctx.outbox.append(
      "worker.resumed",
      {
        workerId,
        restoreMode,
        archiveId: archive?.id ?? null,
        notice,
      },
      nowIso(),
    );
    scheduleTick(ctx);
    return {
      worker: view(ctx, await requireWorker(ctx, workerId)),
      restoreMode,
      context: context.record,
      notice,
    };
  } catch (error) {
    const active = ctx.state.active.get(workerId);
    detachActive(ctx, workerId);
    if (active) {
      await active.connection.close(active.sessionId).catch(() => undefined);
    }
    await Promise.all([
      ctx.tokens.revoke(token.context.id, "worker_resume_failed"),
      ...(cuaToken ? [ctx.cuaTokens.revoke(cuaToken.context.id, "worker_resume_failed")] : []),
      ctx.development?.revokeWorker(workerId) ?? Promise.resolve(),
    ]);
    await ctx.workers.updateRuntime(workerId, {
      status: "failed",
      lastErrorCode: "worker_resume_failed",
      lastErrorMessage: errorMessage(error),
    });
    throw new PersistenceError("unavailable", `Worker 会话恢复失败：${errorMessage(error)}`);
  }
}

/**
 * Direct (offline) sessions carry their model gateway and credential as a
 * modelDirect session spec, which a resumed broker session cannot reproduce.
 * Refuse explicitly instead of silently downgrading to the host Model Broker.
 */
async function assertResumableProfile(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
): Promise<AgentProfileRecord | undefined> {
  // The persisted capability set is the authoritative record of how the
  // session was started, so it decides even without the profile service.
  if (worker.capabilitySet.includes("offline")) {
    throw new PersistenceError("unavailable", "云端离线 Worker 不支持恢复会话；请新建 Worker");
  }
  if (!worker.agentProfileId || !ctx.profiles) return undefined;
  let profile: AgentProfileRecord;
  try {
    profile = await ctx.profiles.get(worker.agentProfileId);
  } catch (error) {
    // A profile removed since the session started cannot be direct.
    if (error instanceof PersistenceError && error.code === "not_found") return undefined;
    throw error;
  }
  if (profile.credentialMode === "direct" && profile.toolPolicy === "native") {
    throw new PersistenceError("unavailable", "云端离线 Worker 不支持恢复会话；请新建 Worker");
  }
  return profile;
}

/**
 * Issues both tokens for resume. A CUA token failure used to leave the model
 * token valid and the Worker stuck in "restoring" until a control-plane
 * restart; now it revokes the issued token and marks the Worker failed.
 */
async function issueResumeTokens(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  providerId: string,
  modelId: string,
  audience: "cua" | "workspace" | null = "cua",
) {
  try {
    const token = await ctx.tokens.issue({
      workerId: worker.id,
      vmId: worker.vmId,
      sessionId: "pending",
      providerId,
      model: modelId,
      taskId: null,
    });
    // A server-edition Worker receives a CUA-audience token used only for
    // task completion: requireBinding rejects every desktop CUA call on a
    // server-edition VM and complete() rejects screen evidence.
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
      await ctx.tokens.revoke(token.context.id, "worker_resume_failed").catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await ctx.workers.updateRuntime(worker.id, {
      status: "failed",
      currentTaskId: null,
      lastErrorCode: "worker_resume_token_failed",
      lastErrorMessage: errorMessage(error),
    });
    throw new PersistenceError("unavailable", `Worker 会话恢复失败：${errorMessage(error)}`);
  }
}

async function existingPluginSession(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  spec: WorkerSessionSpec,
): Promise<WorkerSessionSpec> {
  if (!ctx.plugins || !worker.pluginSnapshotId) return spec;
  const snapshot = await ctx.plugins.snapshotById(worker.pluginSnapshotId);
  if (!snapshot) throw new PersistenceError("conflict", "Worker 的插件会话快照不存在");
  return {
    ...spec,
    pluginSnapshotId: snapshot.id,
    pluginPackages: await ctx.plugins.packages(snapshot),
  };
}

export async function restoreContext(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  workspacePath: string,
  archive: WorkerArchiveRecord | null,
  restoreMode: WorkerRestoreMode,
  notice: string | null,
): Promise<CapturedResumeContext> {
  const environment = await buildResumeEnvironment(ctx, worker, workspacePath, archive);
  const contextId = randomUUID();
  const createdAt = nowIso();
  let imageBase64: string | null = null;
  let screenshot: WorkerResumeContextRecord["screenshot"] = null;
  let screenshotPath: string | null = null;
  const isRemote = worker.capabilitySet.includes("remote_workspace");
  // A server-edition Worker has no computer_use capability, so there is no
  // desktop to observe and no screenshot to attach to the resume brief.
  const isHeadless = !isRemote && !worker.capabilitySet.includes("computer_use");
  if (!isRemote && !isHeadless) {
    try {
      const observed = await ctx.guest.observe(worker.vmId);
      const captured = await captureWorkerResumeScreenshot({
        root: ctx.resumeContextRoot,
        workerId: worker.id,
        dataBase64: observed.screenshot.dataBase64,
        width: observed.screenshot.width,
        height: observed.screenshot.height,
        capturedAt: observed.screenshot.capturedAt,
      });
      screenshot = captured.screenshot;
      screenshotPath = captured.screenshotPath;
      imageBase64 = captured.imageBase64;
    } catch (error) {
      ctx.logger.warn(
        `Worker resume screenshot unavailable for ${worker.id}: ${errorMessage(error)}`,
      );
    }
  }
  await ctx.db
    .insertInto("worker_resume_contexts")
    .values({
      id: contextId,
      worker_id: worker.id,
      archive_id: archive?.id ?? null,
      restore_mode: restoreMode,
      screenshot_path: screenshotPath,
      screenshot_sha256: screenshot?.sha256 ?? null,
      screenshot_width: screenshot?.width ?? null,
      screenshot_height: screenshot?.height ?? null,
      environment_json: JSON.stringify(environment),
      created_at: createdAt,
    })
    .execute();
  const record: WorkerResumeContextRecord = {
    id: contextId,
    workerId: worker.id,
    archiveId: archive?.id ?? null,
    restoreMode,
    screenshot,
    environment,
    createdAt,
  };
  const active = ctx.state.active.get(worker.id);
  if (!active) {
    return { record, imageBase64, injected: false };
  }
  active.restoreMode = restoreMode;
  active.restoredAt = record.createdAt;
  active.contextInjection = true;
  try {
    await ctx.workers.updateRuntime(
      worker.id,
      {
        status: "running",
        currentTaskId: null,
      },
      record.createdAt,
    );
    await active.connection.prompt(active.sessionId, {
      text: resumeBrief(restoreMode, environment, notice, isRemote, isHeadless),
      ...(imageBase64 ? { images: [{ mimeType: "image/png" as const, data: imageBase64 }] } : {}),
    });
    return { record, imageBase64, injected: true };
  } catch (error) {
    ctx.logger.warn(`Worker resume context injection failed: ${errorMessage(error)}`);
    try {
      await active.connection.abort(active.sessionId);
    } catch {
      // The RPC may already be down; idle state still requires a fresh observation.
    }
    active.contextInjection = false;
    await ctx.workers.updateRuntime(worker.id, { status: "idle", currentTaskId: null });
    return { record, imageBase64, injected: false };
  }
}

async function buildResumeEnvironment(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  workspacePath: string,
  archive: WorkerArchiveRecord | null,
): Promise<WorkerResumeEnvironment> {
  const archivedAt = archive?.createdAt ?? worker.archivedAt;
  const [vm, tasks, sharedBindings] = await Promise.all([
    ctx.db
      .selectFrom("vm_instances")
      .select(["name", "power_state", "guest_health"])
      .where("id", "=", worker.vmId)
      .executeTakeFirstOrThrow(),
    ctx.db
      .selectFrom("tasks")
      .selectAll()
      .where("project_id", "=", worker.projectId)
      .where("vm_id", "=", worker.vmId)
      .orderBy("updated_at", "desc")
      .limit(10)
      .execute(),
    ctx.db
      .selectFrom("project_vm_bindings")
      .innerJoin("projects", "projects.id", "project_vm_bindings.project_id")
      .select(["projects.id as id", "projects.name as name", "projects.archived_at as archived_at"])
      .where("project_vm_bindings.vm_id", "=", worker.vmId)
      .where("project_vm_bindings.project_id", "!=", worker.projectId)
      .orderBy("projects.created_at", "asc")
      .execute(),
  ]);
  const sharedProjectIds = sharedBindings.map((project) => project.id);
  const [sharedTasks, ownActivities, sharedActivities] = await Promise.all([
    ctx.db
      .selectFrom("tasks")
      .select(["project_id", "status", "updated_at", "objective"])
      .where("vm_id", "=", worker.vmId)
      .where("project_id", "in", sharedProjectIds.length > 0 ? sharedProjectIds : [""])
      .where("status", "in", [
        "created",
        "waiting_resources",
        "waiting_vm",
        "queued",
        "running",
        "waiting_approval",
        "waiting_human",
        "blocked",
      ])
      .execute(),
    archivedAt
      ? ctx.db
          .selectFrom("project_activities")
          .select(["type", "created_at"])
          .where("project_id", "=", worker.projectId)
          .where("created_at", ">", archivedAt)
          .orderBy("created_at", "desc")
          .limit(50)
          .execute()
      : Promise.resolve([]),
    archivedAt && sharedProjectIds.length > 0
      ? ctx.db
          .selectFrom("project_activities")
          .select(["project_id", "type", "created_at"])
          .where("project_id", "in", sharedProjectIds)
          .where("created_at", ">", archivedAt)
          .orderBy("created_at", "desc")
          .limit(100)
          .execute()
      : Promise.resolve([]),
  ]);
  return createWorkerResumeEnvironment({
    worker,
    workspacePath,
    archive,
    vm,
    tasks,
    sharedBindings,
    sharedTasks,
    ownActivities,
    sharedActivities,
    now: ctx.now(),
    capturedAt: nowIso(),
  });
}

function sessionSpec(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  vmEdition: VmEdition,
  workspacePath: string,
  providerId: string,
  modelId: string,
  brokerToken: string,
  cuaToken: string | null,
  providerApi: "openai-completions" | "anthropic-messages" = "openai-completions",
  reasoning = false,
  systemPrompt?: string,
  mcpEnabled = false,
  inputModalities: readonly ("text" | "image")[] = ["text", "image"],
  remoteBroker?: { modelBaseUrl: string; workspaceBaseUrl: string } | null,
  shared?: {
    profile?: AgentProfileRecord | undefined;
    memoryAdmission: WorkerMemoryAdmissionSpec;
  },
  modelMetadata: Pick<ModelDefinition, "name" | "contextWindow" | "maxTokens"> = {},
): WorkerSessionSpec {
  const isRemote = Boolean(remoteBroker) || worker.capabilitySet.includes("remote_workspace");
  const capabilities = workerSessionCapabilities({
    isRemote,
    edition: vmEdition,
    developmentMode: worker.developmentMode === true,
    profile: shared?.profile,
    persistedCapabilities: worker.capabilitySet,
  });
  return {
    workerId: worker.id,
    projectId: worker.projectId,
    vmId: worker.vmId,
    workspacePath,
    engineType: "pi-rpc",
    engineVersion: PI_ENGINE_VERSION,
    sessionVersion: PI_SESSION_FORMAT_VERSION,
    systemPrompt: isRemote
      ? developmentSystemPrompt(systemPrompt ?? remoteWorkspaceSystemPrompt(workspacePath), false)
      : developmentSystemPrompt(systemPrompt ?? ctx.systemPrompt, worker.developmentMode === true),
    capabilities,
    ...(shared ? { memoryAdmission: shared.memoryAdmission } : {}),
    mcpEnabled,
    provider: providerId,
    model: modelId,
    modelBroker: {
      baseUrl: remoteBroker?.modelBaseUrl ?? brokerBaseUrl(ctx),
      token: brokerToken,
      provider: providerId,
      model: modelId,
      api: providerApi,
      reasoning,
      input: [...inputModalities],
      ...modelSpecMetadata(modelMetadata),
    },
    ...(isRemote && remoteBroker && cuaToken
      ? { workspaceBroker: { baseUrl: remoteBroker.workspaceBaseUrl, token: cuaToken } }
      : isRemote || !cuaToken
        ? {}
        : {
            computerUse: {
              baseUrl: cuaBrokerBaseUrl(ctx),
              token: cuaToken,
              ...(vmEdition === "server" ? { completionOnly: true } : {}),
            },
          }),
  };
}
