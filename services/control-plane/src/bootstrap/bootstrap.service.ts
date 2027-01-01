import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type {
  BootstrapStage,
  BootstrapState,
  BootstrapStatus,
  HostInspectionReport,
  ImageRecord,
  VmInstanceView,
} from "@agent-in-box/protocol";
import type { Kysely } from "kysely";
import { HostInspectionService } from "../host/host-inspection.service";
import { ImageService } from "../images/image.service";
import { ModelValidationService } from "../models/model-validation.service";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { ProjectService } from "../projects/project.service";
import { RouterRuntimeService } from "../router/router-runtime.service";
import { SettingsService } from "../settings/settings.service";
import {
  ExecutionCheckError,
  verifyVmExecutionCapability,
  type ExecutionCheckDeps,
} from "../vms/execution-check";
import { VmService } from "../vms/vm.service";
import {
  GIB,
  MIN_DESKTOP_HOST_MEMORY_BYTES,
  MIN_VM_PREP_FREE_DISK_BYTES,
  recommendVmResources,
} from "../vms/vm-resources";

const BOOTSTRAP_ID = "default";
const DEFAULT_PROJECT_NAME = "我的工作区";
const DEFAULT_VM_NAME = "默认工作环境";
const DEFAULT_GUEST_WORKSPACE = "/home/aib-worker/workspace";
const DESKTOP_PROFILE = "linux-desktop-worker";

export const BOOTSTRAP_OPTIONS = Symbol("AGENT_IN_BOX_BOOTSTRAP_OPTIONS");

export interface BootstrapOptions {
  autoResume?: boolean;
  pollIntervalMs?: number;
  provisioningTimeoutMs?: number;
  /** Budget for real Worker RPC / Guest Agent / screenshot self-check. */
  verificationTimeoutMs?: number;
  /** Grace period for a cold-starting Supervisor to answer before asking for runtime repair. */
  supervisorWaitMs?: number;
  /** Default true. Conversation readiness runs best-effort and never gates VM preparation. */
  autoModelValidation?: boolean;
  /** Test seam for the real self-check; default runs verifyVmExecutionCapability. */
  executionVerifier?: (input: { vmId: string; timeoutMs: number }) => Promise<void>;
  /** Test seams for the default verifier (WorkerRpcClient / GuestClient construction). */
  executionCheck?: ExecutionCheckDeps;
}

interface BootstrapResources {
  imageId?: string | null;
  vmId?: string | null;
  projectId?: string | null;
  bindingId?: string | null;
}

interface BootstrapRow {
  status: string;
  stage: string;
  conversation_ready: number;
  progress_json: string;
  resource_ids_json: string;
  required_action: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

class BootstrapCancelled extends Error {}

class BootstrapFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "BootstrapFailure";
  }
}

function isBootstrapCancelled(error: unknown): boolean {
  return error instanceof BootstrapCancelled;
}

@Injectable()
export class BootstrapService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BootstrapService.name);
  private readonly pollIntervalMs: number;
  private readonly provisioningTimeoutMs: number;
  private readonly verificationTimeoutMs: number;
  private readonly supervisorWaitMs: number;
  private running: Promise<void> | null = null;
  private conversationRunning: Promise<void> | null = null;
  private stopped = false;
  private cancelRequested = false;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly settings: SettingsService,
    private readonly validation: ModelValidationService,
    private readonly host: HostInspectionService,
    private readonly images: ImageService,
    private readonly vms: VmService,
    private readonly projects: ProjectService,
    @Optional() @Inject(BOOTSTRAP_OPTIONS) private readonly options: BootstrapOptions = {},
    @Optional() private readonly router?: RouterRuntimeService,
  ) {
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 1000);
    this.provisioningTimeoutMs = Math.max(
      this.pollIntervalMs,
      options.provisioningTimeoutMs ?? 45 * 60_000,
    );
    this.verificationTimeoutMs = Math.max(
      this.pollIntervalMs,
      options.verificationTimeoutMs ?? 180_000,
    );
    this.supervisorWaitMs = Math.max(0, options.supervisorWaitMs ?? 15_000);
  }

  onModuleInit(): void {
    if (this.options.autoResume === false) return;
    void this.resumeAfterRestart().catch((error: unknown) => {
      this.logger.warn(
        `Bootstrap resume failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async onModuleDestroy(): Promise<void> {
    // ImageService aborts active downloads during shutdown. Do not hold process
    // teardown open while a large download or Guest provisioning is in flight;
    // row stays "running" so the next launch resumes from persisted state.
    this.stopped = true;
  }

  async state(): Promise<BootstrapState> {
    const row = await this.row();
    if (!row) return emptyState();
    const resources = parseRecord(row.resource_ids_json) as BootstrapResources;
    return {
      status: normalizeStatus(row.status),
      stage: normalizeStage(row.stage),
      conversationReady: row.conversation_ready === 1,
      executionReady: row.status === "execution_ready",
      requiredAction: row.required_action as BootstrapState["requiredAction"],
      progress: parseRecord(row.progress_json) as BootstrapState["progress"],
      resources: {
        imageId: resources.imageId ?? null,
        vmId: resources.vmId ?? null,
        projectId: resources.projectId ?? null,
        bindingId: resources.bindingId ?? null,
      },
      error:
        row.error_code || row.error_message
          ? {
              code: row.error_code ?? "bootstrap_failed",
              message: row.error_message ?? "初始化未完成",
            }
          : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  async start(): Promise<BootstrapState> {
    this.stopped = false;
    if (this.running) return this.state();
    this.cancelRequested = false;
    // Set the single-flight marker synchronously, before any await, so two
    // concurrent start/retry calls cannot both create the default VM.
    this.running = this.beginStart()
      .catch((error: unknown) => {
        this.logger.warn(
          `Bootstrap start failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.running = null;
      });
    return this.state();
  }

  private async beginStart(): Promise<void> {
    const current = await this.state();
    if (current.status === "execution_ready") {
      // Environment is already verified. If a model was configured later,
      // refresh conversation readiness opportunistically without touching VM state.
      if (!current.conversationReady && this.options.autoModelValidation !== false) {
        void this.refreshConversationReady().catch(() => undefined);
      }
      return;
    }
    const now = nowIso();
    const existing = await this.row();
    if (!existing) {
      await this.db
        .insertInto("bootstrap_states")
        .values({
          id: BOOTSTRAP_ID,
          status: "running",
          stage: "checking_host",
          conversation_ready: 0,
          progress_json: JSON.stringify({ message: "正在准备虚拟机执行环境" }),
          resource_ids_json: "{}",
          required_action: null,
          error_code: null,
          error_message: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
        })
        .execute();
    } else {
      await this.update({
        status: "running",
        stage: "checking_host",
        required_action: null,
        error_code: null,
        error_message: null,
        completed_at: null,
        progress_json: JSON.stringify({ message: "正在继续准备虚拟机执行环境" }),
      });
    }
    await this.run();
  }

  async cancel(): Promise<BootstrapState> {
    this.cancelRequested = true;
    const current = await this.state();
    if (current.resources.imageId) {
      const image = await this.images.get(current.resources.imageId).catch(() => null);
      if (image && ["downloading", "verifying"].includes(image.status)) {
        await this.images.cancel(image.id).catch(() => undefined);
      }
    }
    await this.update({
      status: "cancelled",
      required_action: null,
      error_code: null,
      error_message: null,
      progress_json: JSON.stringify({ message: "已暂停自动准备；再次开始会从已完成步骤继续" }),
    });
    return this.state();
  }

  private async resumeAfterRestart(): Promise<void> {
    const row = await this.row();
    if (!row || row.status !== "running") return;
    this.logger.log("Resuming persisted bootstrap preparation");
    await this.start();
  }

  private async run(): Promise<void> {
    try {
      this.throwIfCancelled();
      // Conversation readiness and VM environment readiness are independent:
      // missing model, failed model validation or a text-only model must never
      // stop local VM preparation from running to completion.
      if (this.options.autoModelValidation !== false) {
        void this.refreshConversationReady().catch(() => undefined);
      }

      await this.transition("checking_host", "正在检查电脑虚拟化、内存与磁盘条件");
      // A bootstrap retry follows a user's fix (for example enabling WHPX in
      // firmware or freeing disk space), so never use the TTL-cached host report.
      const inspection = await this.host.inspect(undefined, { fresh: true });
      const hostIssues = hostResourceIssues(inspection);
      if (hostIssues.length > 0) {
        await this.waitForUser("enable_virtualization", "host_not_ready", hostIssues.join("；"));
        return;
      }

      await this.transition("preparing_runtime", "正在检查虚拟机运行服务与初始化组件");
      const supervisor = await this.waitForSupervisor();
      if (this.stopped || this.cancelRequested) return;
      if (!supervisor.available) {
        await this.waitForUser(
          "install_runtime",
          "runtime_unavailable",
          `虚拟机运行服务尚未连接。桌面应用会自动安装或重启运行组件；若未自动完成，请在「运行环境」设置中处理后重试。${
            supervisor.message ? `（原因：${supervisor.message}）` : ""
          }`,
        );
        return;
      }

      const supervisorHost = await this.supervisorHostReport();
      const runtimeIssue = evaluateSupervisorHost(supervisorHost);
      if (runtimeIssue) {
        await this.waitForUser(runtimeIssue.action, runtimeIssue.code, runtimeIssue.message);
        return;
      }

      const provisioning = this.provisioningAvailability();
      if (!provisioning.available) {
        await this.waitForUser(
          "install_runtime",
          "guest_runtime_unavailable",
          `虚拟机初始化组件尚未就绪。${provisioning.message ?? "请完成初始化组件准备后重试"}`,
        );
        return;
      }

      await this.transition("preparing_image", "正在准备桌面系统镜像");
      const catalog = await this.images.list();
      let image = catalog.items.find(
        (candidate) =>
          candidate.osFamily === "linux" &&
          candidate.architecture === hostArchitecture() &&
          candidate.provisioningProfile === DESKTOP_PROFILE,
      );
      image ??= catalog.items.find(
        (candidate) =>
          candidate.osFamily === "linux" && candidate.provisioningProfile === DESKTOP_PROFILE,
      );
      if (!image) {
        throw new BootstrapFailure(
          "image_missing",
          "镜像清单中还没有桌面版 Linux 镜像，请在「镜像」页刷新清单后重试",
          true,
        );
      }
      await this.resources({ imageId: image.id });
      if (image.status !== "available" || !image.localPath) {
        image = await this.downloadImage(image.id);
      }
      if (image.status !== "available") {
        const latest = await this.images.get(image.id).catch(() => image!);
        image = latest;
      }
      if (image.status !== "available" || !image.localPath) {
        throw new BootstrapFailure(
          "image_download_failed",
          image.errorMessage || "系统镜像尚未下载并通过完整性校验，请重试下载",
          true,
        );
      }
      this.throwIfCancelled();

      await this.transition("creating_default_vm", "正在创建或检查默认虚拟机");
      let vm = await this.resolveDefaultVm();
      if (!vm) {
        const sizing = recommendVmResources({
          totalMemoryBytes: inspection.totalMemoryBytes,
          freeMemoryBytes: inspection.freeMemoryBytes,
          edition: "desktop",
        });
        vm = await this.vms.create({
          name: DEFAULT_VM_NAME,
          imageId: image.id,
          cpuCount: sizing.cpuCount,
          memoryGb: sizing.memoryGb,
          diskGb: 40,
          provisioning: "auto",
          edition: "desktop",
        });
        await this.resources({ vmId: vm.vm.id });
      }
      const vmId = vm.vm.id;

      await this.provisionWithRecovery(vmId);
      this.throwIfCancelled();

      await this.transition("creating_default_workspace", "正在绑定默认项目与工作目录");
      const project = await this.ensureDefaultProject(vmId);
      const bindingId = bindingIdFor(project, vmId);

      await this.transition("verifying_execution", "正在连接 Agent 并进行真实握手与运行自检");
      const verifiedVm = await this.vms.get(vmId);
      if (verifiedVm.vm.provisioning.state !== "ready") {
        throw new BootstrapFailure(
          "provisioning_not_ready",
          "Guest 尚未完成自动初始化，不能标记为可执行环境",
          true,
        );
      }
      if ((verifiedVm.runtime?.powerState ?? verifiedVm.vm.powerState) !== "running") {
        await this.vms.start(vmId);
      }
      await this.verifyExecutionWithRetry(vmId);

      // Persist resource references and execution_ready together in a single
      // write so a crash can never expose execution_ready with stale refs.
      await this.db
        .updateTable("bootstrap_states")
        .set({
          status: "execution_ready",
          stage: "execution_ready",
          resource_ids_json: JSON.stringify({
            imageId: image.id,
            vmId,
            projectId: project.project.id,
            bindingId,
          } satisfies BootstrapResources),
          required_action: null,
          error_code: null,
          error_message: null,
          progress_json: JSON.stringify({
            message: "执行环境已通过真实自检，可以接收执行任务",
          }),
          completed_at: nowIso(),
          updated_at: nowIso(),
        })
        .where("id", "=", BOOTSTRAP_ID)
        .execute();
    } catch (error) {
      if (isBootstrapCancelled(error) || this.cancelRequested || this.stopped) return;
      const code = failureCode(error);
      const retryable = failureRetryable(error, code);
      await this.update({
        status: retryable ? "retryable_failed" : "blocked",
        required_action: "retry",
        error_code: code,
        error_message: error instanceof Error ? error.message : String(error),
        completed_at: null,
      }).catch(() => undefined);
      this.logger.warn(`Bootstrap paused: ${code} (${retryable ? "retryable" : "blocked"})`);
    }
  }

  /** Best-effort model + host Pi preflight. Never changes status or blocks VM prep. */
  private refreshConversationReady(): Promise<void> {
    if (this.conversationRunning) return this.conversationRunning;
    const task = this.runConversationCheck().finally(() => {
      if (this.conversationRunning === task) this.conversationRunning = null;
    });
    this.conversationRunning = task;
    return task;
  }

  private async runConversationCheck(): Promise<void> {
    try {
      if (this.stopped) return;
      const target = await this.resolveConversationModel();
      if (!target || this.stopped) return;
      const result = await this.validation
        .validate({ providerId: target.providerId, model: target.model })
        .catch(() => null);
      if (!result?.ok || this.stopped) return;
      let routerOk = true;
      if (this.router) {
        const preflight = await this.router
          .preflight()
          .catch(() => ({ ok: false, message: "Router 预检失败" }));
        routerOk = preflight.ok;
      }
      if (routerOk && !this.stopped) {
        await this.db
          .updateTable("bootstrap_states")
          .set({ conversation_ready: 1, updated_at: nowIso() })
          .where("id", "=", BOOTSTRAP_ID)
          .execute()
          .catch(() => undefined);
      }
    } catch {
      // Background conversation readiness is advisory; never fail environment prep.
    }
  }

  /**
   * Conversation readiness belongs to the Router's actual effective model
   * (`router.view()` already resolves env locks and default provider fallback),
   * never an unrelated Worker model when `selection.router` is null. Legacy
   * router mocks without `view()` (or partial stubs lacking selection fields)
   * fall back to settings selection.
   */
  private async resolveConversationModel(): Promise<{
    providerId: string;
    model: string;
  } | null> {
    if (this.router && typeof this.router.view === "function") {
      const view = await this.router.view().catch(() => null);
      if (view) {
        const providerId =
          typeof view.selectedProviderId === "string" ? view.selectedProviderId.trim() : "";
        const model = typeof view.selectedModelId === "string" ? view.selectedModelId.trim() : "";
        if (providerId && model) return { providerId, model };
        if ("selectedProviderId" in view || "selectedModelId" in view) {
          // Router explicitly reports no effective model right now.
          return null;
        }
      }
    }
    const selection = await this.settings.modelSelection().catch(() => null);
    const fallback = selection?.router ?? selection?.worker;
    if (!fallback?.providerId || !fallback.model) return null;
    return { providerId: fallback.providerId, model: fallback.model };
  }

  private async waitForSupervisor(): Promise<{ available: boolean; message: string | null }> {
    const deadline = Date.now() + this.supervisorWaitMs;
    for (;;) {
      this.throwIfCancelled();
      if (this.stopped) throw new BootstrapCancelled("stopped");
      const status = await this.supervisorProbe();
      if (status.available || Date.now() >= deadline) return status;
      await delay(Math.min(this.pollIntervalMs, Math.max(10, deadline - Date.now())));
    }
  }

  private async supervisorProbe(): Promise<{ available: boolean; message: string | null }> {
    if (typeof this.vms.supervisorAvailability === "function") {
      return this.vms.supervisorAvailability();
    }
    try {
      const listed = await this.vms.list();
      return listed.supervisor;
    } catch (error) {
      return {
        available: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async supervisorHostReport() {
    if (typeof this.vms.supervisorHostInspection !== "function") return null;
    return this.vms.supervisorHostInspection().catch(() => null);
  }

  private provisioningAvailability(): { available: boolean; message: string | null } {
    if (typeof this.vms.provisioningAvailability !== "function") {
      return { available: true, message: null };
    }
    return this.vms.provisioningAvailability(DESKTOP_PROFILE);
  }

  /** Finds a saved default VM that still exists; clears dangling references. */
  private async resolveDefaultVm(): Promise<VmInstanceView | null> {
    const savedId = (await this.state()).resources.vmId;
    if (!savedId) return null;
    const vm = await this.vms.get(savedId).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (!vm || vm.vm.osFamily !== "linux" || vm.vm.edition === "server") {
      await this.resources({ vmId: null, bindingId: null });
      return null;
    }
    return vm;
  }

  private async provisionWithRecovery(vmId: string): Promise<void> {
    let current = await this.vms.get(vmId);
    if (current.vm.provisioning.state === "failed" || isStaleInstalling(current.vm.provisioning)) {
      current = await this.retryProvisioning(vmId);
    }

    for (let attempt = 0; ; attempt += 1) {
      current = await this.vms.get(vmId);
      if (current.vm.provisioning.state === "ready") return;
      if (current.vm.provisioning.state === "none") {
        throw new BootstrapFailure(
          "provisioning_disabled",
          "默认虚拟机未启用自动初始化，请确认镜像配置后重试",
          false,
        );
      }
      const power = current.runtime?.powerState ?? current.vm.powerState;
      if (power !== "running") {
        await this.vms.start(vmId);
      }
      await this.transition(
        "provisioning_guest",
        attempt === 0
          ? "正在安装系统组件与 Agent（下载与安装进度取决于网络）"
          : "上次初始化未完成，正在自动重新初始化",
      );
      try {
        await this.waitForGuest(vmId);
        return;
      } catch (error) {
        if (isBootstrapCancelled(error) || this.cancelRequested || this.stopped) throw error;
        if (
          attempt === 0 &&
          error instanceof BootstrapFailure &&
          error.code === "provisioning_failed"
        ) {
          await this.retryProvisioning(vmId);
          continue;
        }
        throw error;
      }
    }
  }

  private async retryProvisioning(vmId: string): Promise<VmInstanceView> {
    if (typeof this.vms.retryProvisioning !== "function") {
      throw new BootstrapFailure("provisioning_retry_unsupported", "初始化重试接口不可用", true);
    }
    return this.vms.retryProvisioning(vmId);
  }

  private async downloadImage(imageId: string): Promise<ImageRecord> {
    let polling = true;
    const progress = (async () => {
      while (polling && !this.stopped) {
        const current = await this.images.get(imageId).catch(() => null);
        if (current) {
          const message =
            current.status === "verifying" ? "正在校验系统镜像完整性" : "正在下载 Ubuntu 系统镜像";
          await this.writeProgress({
            downloadedBytes: current.downloadedBytes,
            totalBytes: current.sizeBytes,
            message,
          }).catch(() => undefined);
        }
        await delay(this.pollIntervalMs);
      }
    })();
    try {
      return await this.images.download(imageId);
    } finally {
      polling = false;
      await progress;
    }
  }

  private async writeProgress(progress: BootstrapState["progress"]): Promise<void> {
    if (this.stopped) return;
    await this.db
      .updateTable("bootstrap_states")
      .set({ progress_json: JSON.stringify(progress), updated_at: nowIso() })
      .where("id", "=", BOOTSTRAP_ID)
      .execute();
  }

  private async waitForGuest(vmId: string): Promise<void> {
    const deadline = Date.now() + this.provisioningTimeoutMs;
    let lastProgressMessage: string | null = null;
    while (Date.now() <= deadline) {
      this.throwIfCancelled();
      if (this.stopped) throw new BootstrapCancelled("stopped");
      const vm = await this.vms.get(vmId);
      if (vm.vm.provisioning.state === "ready") return;
      if (vm.vm.provisioning.state === "failed") {
        throw new BootstrapFailure(
          "provisioning_failed",
          `虚拟机自动初始化失败：${vm.vm.provisioning.message || "未返回具体原因"}`,
          true,
        );
      }
      const message = vm.vm.provisioning.message;
      if (message && message !== lastProgressMessage) {
        lastProgressMessage = message;
        await this.writeProgress({ message }).catch(() => undefined);
      }
      await delay(Math.min(this.pollIntervalMs, Math.max(10, deadline - Date.now())));
    }
    if (!this.stopped && !this.cancelRequested) {
      throw new BootstrapFailure(
        "provisioning_failed",
        "虚拟机自动初始化等待超时，可从此步骤重新初始化",
        true,
      );
    }
  }

  private async verifyExecutionWithRetry(vmId: string): Promise<void> {
    const deadline = Date.now() + this.verificationTimeoutMs;
    let lastError: unknown = null;
    let lastMessage = "";
    for (;;) {
      this.throwIfCancelled();
      if (this.stopped) throw new BootstrapCancelled("stopped");
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      try {
        const budgetMs = Math.max(500, Math.min(15_000, remainingMs));
        if (this.options.executionVerifier) {
          await this.options.executionVerifier({ vmId, timeoutMs: budgetMs });
        } else {
          const view = await this.vms.get(vmId);
          await verifyVmExecutionCapability(view, this.options.executionCheck, budgetMs);
        }
        return;
      } catch (error) {
        if (isBootstrapCancelled(error)) throw error;
        lastError = error;
        lastMessage = error instanceof Error ? error.message : String(error);
        if (error instanceof ExecutionCheckError && !error.retryable) {
          throw new BootstrapFailure(error.code, `执行环境自检未通过：${lastMessage}`, false);
        }
        if (error instanceof BootstrapFailure && !error.retryable) throw error;
        const message = `Agent 自检尚未通过，正在重试：${lastMessage}`;
        await this.writeProgress({ message }).catch(() => undefined);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await delay(Math.min(this.pollIntervalMs, remaining));
      }
    }
    throw new BootstrapFailure(
      lastError instanceof ExecutionCheckError ? lastError.code : "execution_verification_failed",
      `执行环境自检未通过，已保持在待重试状态：${lastMessage || "未能完成 Worker RPC 握手自检"}`,
      true,
    );
  }

  private async ensureDefaultProject(vmId: string) {
    const saved = (await this.state()).resources.projectId;
    if (saved) {
      const project = await this.projects.get(saved).catch((error: unknown) => {
        if (isNotFound(error)) return null;
        throw error;
      });
      if (project && !project.project.archivedAt) {
        if (project.bindings.some((binding) => binding.binding.vmId === vmId)) {
          return project;
        }
        try {
          const bound = await this.projects.bind(project.project.id, {
            vmId,
            guestWorkspacePath: DEFAULT_GUEST_WORKSPACE,
            isPrimary: true,
          });
          await this.resources({
            projectId: bound.project.id,
            bindingId: bindingIdFor(bound, vmId),
          });
          return bound;
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      }
    }
    const existing = (await this.projects.list()).find(
      (candidate) =>
        candidate.project.name === DEFAULT_PROJECT_NAME &&
        !candidate.project.archivedAt &&
        candidate.bindings.some((binding) => binding.binding.vmId === vmId),
    );
    const project =
      existing ??
      (await this.projects.create({
        name: DEFAULT_PROJECT_NAME,
        description: "首次启动时自动创建的默认工作区",
        workspaceConfig: { defaultGuestWorkspacePath: DEFAULT_GUEST_WORKSPACE },
      }));
    await this.resources({ projectId: project.project.id });
    if (!project.bindings.some((binding) => binding.binding.vmId === vmId)) {
      const bound = await this.projects.bind(project.project.id, {
        vmId,
        guestWorkspacePath: DEFAULT_GUEST_WORKSPACE,
        isPrimary: true,
      });
      await this.resources({ bindingId: bindingIdFor(bound, vmId) });
      return bound;
    }
    await this.resources({ bindingId: bindingIdFor(project, vmId) });
    return project;
  }

  private async transition(stage: BootstrapStage, message?: string) {
    this.throwIfCancelled();
    if (this.stopped) throw new BootstrapCancelled("stopped");
    await this.update({
      status: "running",
      stage,
      required_action: null,
      error_code: null,
      error_message: null,
      ...(message !== undefined ? { progress_json: JSON.stringify({ message }) } : {}),
    });
  }

  private throwIfCancelled(): void {
    if (this.cancelRequested) throw new BootstrapCancelled("cancelled");
  }

  private async waitForUser(
    action: NonNullable<BootstrapState["requiredAction"]>,
    code: string,
    message: string,
  ): Promise<void> {
    await this.update({
      status: "waiting_user_action",
      required_action: action,
      error_code: code,
      error_message: message,
      completed_at: null,
      progress_json: JSON.stringify({ message }),
    });
  }

  private async resources(patch: BootstrapResources): Promise<void> {
    const current = (await this.state()).resources;
    await this.db
      .updateTable("bootstrap_states")
      .set({
        resource_ids_json: JSON.stringify({
          imageId: patch.imageId !== undefined ? patch.imageId : current.imageId,
          vmId: patch.vmId !== undefined ? patch.vmId : current.vmId,
          projectId: patch.projectId !== undefined ? patch.projectId : current.projectId,
          bindingId: patch.bindingId !== undefined ? patch.bindingId : current.bindingId,
        } satisfies BootstrapResources),
        updated_at: nowIso(),
      })
      .where("id", "=", BOOTSTRAP_ID)
      .execute();
  }

  private async update(patch: {
    status?: BootstrapStatus;
    stage?: BootstrapStage;
    conversation_ready?: number;
    required_action?: string | null;
    error_code?: string | null;
    error_message?: string | null;
    progress_json?: string;
    completed_at?: string | null;
  }): Promise<void> {
    await this.db
      .updateTable("bootstrap_states")
      .set({ ...patch, updated_at: nowIso() })
      .where("id", "=", BOOTSTRAP_ID)
      .execute();
  }

  private async row(): Promise<BootstrapRow | undefined> {
    return this.db
      .selectFrom("bootstrap_states")
      .selectAll()
      .where("id", "=", BOOTSTRAP_ID)
      .executeTakeFirst();
  }
}

function hostResourceIssues(inspection: HostInspectionReport): string[] {
  const issues: string[] = [];
  if (!inspection.ready) {
    const failed = inspection.checks
      .filter((check) => check.status === "error")
      .map((check) => check.message);
    issues.push(
      ...(failed.length > 0
        ? failed
        : ["这台电脑尚未满足虚拟机运行的基础条件，请按环境检查提示处理"]),
    );
  }
  if (inspection.freeDiskBytes > 0 && inspection.freeDiskBytes < MIN_VM_PREP_FREE_DISK_BYTES) {
    issues.push(
      `存储目录可用空间 ${formatGiB(inspection.freeDiskBytes)} 低于准备虚拟机所需的最低 ${formatGiB(
        MIN_VM_PREP_FREE_DISK_BYTES,
      )}（需容纳系统镜像与运行文件），请清理磁盘或在「存储」设置中更换目录`,
    );
  }
  if (
    inspection.totalMemoryBytes > 0 &&
    inspection.totalMemoryBytes < MIN_DESKTOP_HOST_MEMORY_BYTES
  ) {
    issues.push(
      `电脑物理内存 ${formatGiB(inspection.totalMemoryBytes)} 低于运行桌面虚拟机所需最低 ${formatGiB(
        MIN_DESKTOP_HOST_MEMORY_BYTES,
      )}（含宿主系统预留）；建议改用服务器版环境或远程 SSH 主机`,
    );
  }
  return [...new Set(issues)];
}

function evaluateSupervisorHost(
  report: Awaited<ReturnType<VmService["supervisorHostInspection"]>>,
): {
  action: NonNullable<BootstrapState["requiredAction"]>;
  code: string;
  message: string;
} | null {
  if (!report || !Array.isArray(report.checks)) return null;
  const checks = report.checks;
  const qemuMissing = checks.some(
    (check) => check.id === "qemu_binary" && check.status === "error",
  );
  if (qemuMissing) {
    return {
      action: "install_runtime",
      code: "qemu_unavailable",
      message: "运行服务已启动但未找到可用的 QEMU 程序，请先完成运行组件安装",
    };
  }
  const accelFailed = checks.some((check) =>
    check.id === "hardware_acceleration" ||
    check.id === "qemu_accelerator" ||
    check.id === "cpu_virtualization"
      ? check.status === "error" || check.status === "unknown"
      : false,
  );
  if (accelFailed) {
    return {
      action: "enable_virtualization",
      code: "hypervisor_not_ready",
      message:
        "电脑处理器支持虚拟化，但系统虚拟机加速（WHPX / KVM）或加速能力尚未就绪。请按系统引导启用虚拟机平台/硬件虚拟化并重启后，点击重新检查",
    };
  }
  return null;
}

function isStaleInstalling(provisioning: { state: string; startedAt: string | null }): boolean {
  if (provisioning.state !== "installing" || !provisioning.startedAt) return false;
  const started = Date.parse(provisioning.startedAt);
  return Number.isFinite(started) && Date.now() - started > 30 * 60_000;
}

function bindingIdFor(
  project: {
    project: { defaultVmBindingId: string | null };
    bindings: ReadonlyArray<{ binding: { id: string; vmId: string } }>;
  },
  vmId: string,
): string | null {
  const matched = project.bindings.find((item) => item.binding.vmId === vmId);
  return matched?.binding.id ?? project.project.defaultVmBindingId ?? null;
}

function isNotFound(error: unknown): boolean {
  return (
    (error instanceof PersistenceError && error.code === "not_found") ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "not_found")
  );
}

function emptyState(): BootstrapState {
  const now = nowIso();
  return {
    status: "not_started",
    stage: "not_started",
    conversationReady: false,
    executionReady: false,
    requiredAction: null,
    progress: {},
    resources: { imageId: null, vmId: null, projectId: null, bindingId: null },
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

function parseRecord(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function normalizeStatus(value: string): BootstrapStatus {
  const values: BootstrapStatus[] = [
    "not_started",
    "running",
    "waiting_user_action",
    "retryable_failed",
    "blocked",
    "cancelled",
    "execution_ready",
  ];
  return values.includes(value as BootstrapStatus) ? (value as BootstrapStatus) : "blocked";
}

function normalizeStage(value: string): BootstrapStage {
  const values: BootstrapStage[] = [
    "not_started",
    "preferences_saved",
    "validating_model",
    "checking_host",
    "preparing_runtime",
    "preparing_image",
    "creating_default_vm",
    "provisioning_guest",
    "creating_default_workspace",
    "verifying_execution",
    "execution_ready",
  ];
  return values.includes(value as BootstrapStage)
    ? (value as BootstrapStage)
    : "verifying_execution";
}

function hostArchitecture(): "amd64" | "arm64" {
  return process.arch === "arm64" ? "arm64" : "amd64";
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

function failureCode(error: unknown): string {
  if (error instanceof BootstrapFailure) return error.code;
  if (error instanceof ExecutionCheckError) return error.code;
  if (typeof error === "object" && error !== null) {
    if ("details" in error) {
      const details = (error as { details?: unknown }).details;
      if (details && typeof details === "object") {
        const verificationCode = (details as { verificationCode?: unknown }).verificationCode;
        if (typeof verificationCode === "string" && verificationCode) return verificationCode;
      }
    }
    if ("code" in error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === "string" && code) return code;
    }
  }
  return "bootstrap_failed";
}

function failureRetryable(error: unknown, code: string): boolean {
  if (error instanceof BootstrapFailure) return error.retryable;
  if (error instanceof ExecutionCheckError) return error.retryable;
  if (typeof error === "object" && error !== null && "retryable" in error) {
    const flag = (error as { retryable?: unknown }).retryable;
    if (typeof flag === "boolean") return flag;
  }
  return [
    "unavailable",
    "provider_connection_error",
    "provider_timeout",
    "download_failed",
    "network_error",
    "interrupted",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
  ].includes(code);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
