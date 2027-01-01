import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  BootstrapState,
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  ModelValidationResult,
  ProjectDetail,
  ProjectView,
  VmInstanceView,
  VmListResponse,
} from "@agent-in-box/protocol";
import type { HostInspectionService } from "../host/host-inspection.service";
import type { ImageService } from "../images/image.service";
import type { ModelValidationService } from "../models/model-validation.service";
import { AppDatabase } from "../persistence/database";
import { PersistenceError } from "../persistence/errors";
import type { ProjectService } from "../projects/project.service";
import type { RouterRuntimeService } from "../router/router-runtime.service";
import type { SettingsService } from "../settings/settings.service";
import type { SupervisorHostInspection } from "../vms/supervisor.client";
import type { VmService } from "../vms/vm.service";
import { BootstrapService, type BootstrapOptions } from "./bootstrap.service";

const NOW = "2026-01-01T00:00:00.000Z";
const WORKSPACE = "/home/aib-worker/workspace";
const GIB = 1024 ** 3;

interface Fakes {
  settings: { modelSelection: Mock };
  validation: { validate: Mock };
  host: { inspect: Mock };
  images: { list: Mock; get: Mock; download: Mock; cancel: Mock };
  vms: {
    list: Mock;
    get: Mock;
    create: Mock;
    start: Mock;
    retryProvisioning: Mock;
    supervisorAvailability: Mock;
    supervisorHostInspection: Mock;
    provisioningAvailability: Mock;
  };
  projects: { get: Mock; list: Mock; create: Mock; bind: Mock };
  rpcHandshake: Mock;
  workerRpcFactory: Mock;
  guestVersion: Mock;
  guestScreenshot: Mock;
}

function imageRecord(overrides: Partial<ImageRecord> = {}): ImageRecord {
  return {
    id: "image-1",
    name: "Linux desktop worker",
    osFamily: "linux",
    osVersion: "24.04",
    architecture: process.arch === "arm64" ? "arm64" : "amd64",
    version: "1.0.0",
    status: "available",
    sizeBytes: 1024,
    checksum: "checksum",
    localPath: "/images/linux.qcow2",
    createdAt: NOW,
    verifiedAt: NOW,
    sourceUrl: "https://example.invalid/linux.qcow2",
    fileName: "linux.qcow2",
    downloadedBytes: 1024,
    errorCode: null,
    errorMessage: null,
    updatedAt: NOW,
    seedLocalPath: null,
    provisioningProfile: "linux-desktop-worker",
    ...overrides,
  };
}

function imageCatalog(...items: ImageRecord[]): ImageCatalog {
  return { source: "test-manifest", allowedHosts: [], items };
}

function validationResult(overrides: Partial<ModelValidationResult> = {}): ModelValidationResult {
  return {
    ok: true,
    providerId: "anthropic",
    model: "claude-sonnet",
    supportsImage: true,
    checkedAt: NOW,
    latencyMs: 5,
    upstreamStatus: 200,
    error: null,
    ...overrides,
  };
}

function supervisorRuntime(powerState: "stopped" | "running" = "running") {
  return {
    id: "vm-1",
    powerState,
    pid: powerState === "running" ? 4242 : 0,
    qmpPort: 14444,
    sshHostPort: 10022,
    guestHostPort: 17611,
    workerHostPort: 17612,
    consoleUrl: "vnc://127.0.0.1:5900",
    diskPath: "/vms/vm-1/disk.qcow2",
    guestHealth: powerState === "running" ? "healthy" : "unknown",
    lastError: "",
    updatedAt: NOW,
  };
}

function vmView(
  provisioning: "waiting" | "ready" | "failed" = "ready",
  powerState: "stopped" | "running" = "running",
  overrides: Partial<VmInstanceView["vm"]> = {},
): VmInstanceView {
  return {
    vm: {
      id: "vm-1",
      name: "默认工作环境",
      imageId: "image-1",
      osFamily: "linux",
      cpuCount: 2,
      memoryBytes: 2 * GIB,
      diskBytes: 40 * GIB,
      storageRoot: "/vms/vm-1",
      edition: "desktop",
      targetKind: "vm",
      powerState,
      guestHealth: provisioning === "ready" ? "healthy" : "starting",
      createdAt: NOW,
      lastStartedAt: null,
      provisioning: { state: provisioning, message: null, startedAt: NOW },
      ...overrides,
    } as VmInstanceView["vm"],
    runtime: supervisorRuntime(powerState),
    diskUsageBytes: 0,
    boundProjects: [],
    currentTask: null,
    queue: [],
    activeWorkers: [],
    sharing: {} as never,
    scheduling: {} as never,
  } as unknown as VmInstanceView;
}

function goodHandshake(overrides: Record<string, unknown> = {}) {
  return {
    protocolVersion: "0.2.0",
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    sessionVersion: "1",
    compatible: true,
    ...overrides,
  };
}

function projectDetail(options: { id?: string; vmId?: string | null } = {}): ProjectDetail {
  const id = options.id ?? "project-1";
  const vmId = options.vmId ?? null;
  return {
    project: {
      id,
      name: "我的工作区",
      description: "首次启动时自动创建的默认工作区",
      defaultVmBindingId: vmId ? "binding-1" : null,
      workspaceConfig: { defaultGuestWorkspacePath: WORKSPACE },
      agentConfig: { mcpEnabled: false },
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
    bindings: vmId
      ? [
          {
            binding: {
              id: "binding-1",
              projectId: id,
              vmId,
              guestWorkspacePath: WORKSPACE,
              isPrimary: true,
              createdAt: NOW,
            },
            vm: vmView().vm,
            sharedProjects: [],
            sharedActiveTaskCount: 0,
            activeWorkers: [],
            queueDepth: 0,
          },
        ]
      : [],
    conversationCount: 0,
    activeTaskCount: 0,
    activeWorkerCount: 0,
    conversations: [],
    activities: [],
    artifacts: [],
  } as unknown as ProjectDetail;
}

async function waitForState(
  service: BootstrapService,
  predicate: (state: BootstrapState) => boolean,
): Promise<BootstrapState> {
  const deadline = Date.now() + 5_000;
  let state = await service.state();
  while (!predicate(state)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for bootstrap state: ${JSON.stringify(state)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    state = await service.state();
  }
  return state;
}

async function seedBootstrapRow(
  app: AppDatabase,
  values: {
    status: string;
    stage: string;
    conversationReady?: number;
    resources?: Record<string, string | null>;
  },
): Promise<void> {
  await app.db
    .insertInto("bootstrap_states")
    .values({
      id: "default",
      status: values.status,
      stage: values.stage,
      conversation_ready: values.conversationReady ?? 0,
      progress_json: "{}",
      resource_ids_json: JSON.stringify(values.resources ?? {}),
      required_action: null,
      error_code: null,
      error_message: null,
      created_at: NOW,
      updated_at: NOW,
      completed_at: null,
    })
    .execute();
}

describe("BootstrapService", () => {
  let dir: string;
  let app: AppDatabase;
  let service: BootstrapService;
  let fakes: Fakes;
  let instances: BootstrapService[];

  function buildService(
    options: Partial<BootstrapOptions> = {},
    router?: RouterRuntimeService | undefined,
  ): BootstrapService {
    const instance = new BootstrapService(
      app.db,
      fakes.settings as unknown as SettingsService,
      fakes.validation as unknown as ModelValidationService,
      fakes.host as unknown as HostInspectionService,
      fakes.images as unknown as ImageService,
      fakes.vms as unknown as VmService,
      fakes.projects as unknown as ProjectService,
      {
        autoResume: false,
        pollIntervalMs: 20,
        provisioningTimeoutMs: 1_500,
        verificationTimeoutMs: 300,
        supervisorWaitMs: 100,
        autoModelValidation: false,
        executionCheck: {
          workerRpcFactory: fakes.workerRpcFactory,
          guestClient: {
            version: fakes.guestVersion,
            screenshot: fakes.guestScreenshot,
          },
        },
        ...options,
      },
      router,
    );
    instances.push(instance);
    return instance;
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "aib-bootstrap-"));
    app = AppDatabase.open({ filename: path.join(dir, "test.sqlite") });
    await app.migrate();
    instances = [];

    fakes = {
      settings: {
        modelSelection: vi.fn(async () => ({
          worker: { providerId: "anthropic", model: "claude-sonnet" },
          router: null,
        })),
      },
      validation: { validate: vi.fn(async () => validationResult()) },
      host: {
        inspect: vi.fn(
          async () =>
            ({
              ready: true,
              totalMemoryBytes: 16 * GIB,
              freeMemoryBytes: 8 * GIB,
              freeDiskBytes: 100 * GIB,
              checks: [],
            }) as unknown as HostInspectionReport,
        ),
      },
      images: {
        list: vi.fn(async () => imageCatalog(imageRecord())),
        get: vi.fn(async () => imageRecord()),
        download: vi.fn(async () => imageRecord()),
        cancel: vi.fn(async () => imageRecord({ status: "cancelled" })),
      },
      vms: {
        list: vi.fn(async (): Promise<VmListResponse> => ({
          items: [],
          supervisor: { available: true, message: null },
        })),
        get: vi.fn(async () => vmView()),
        create: vi.fn(async () => vmView()),
        start: vi.fn(async () => vmView()),
        retryProvisioning: vi.fn(async () => vmView("waiting", "running")),
        supervisorAvailability: vi.fn(async () => ({ available: true, message: null })),
        supervisorHostInspection: vi.fn(async () => null),
        provisioningAvailability: vi.fn(() => ({ available: true, message: null })),
      },
      projects: {
        get: vi.fn(async () => projectDetail({ vmId: "vm-1" })),
        list: vi.fn(async (): Promise<ProjectView[]> => []),
        create: vi.fn(async () => projectDetail()),
        bind: vi.fn(async () => projectDetail({ vmId: "vm-1" })),
      },
      rpcHandshake: vi.fn(async () => goodHandshake()),
      workerRpcFactory: vi.fn(() => ({ handshake: fakes.rpcHandshake })),
      guestVersion: vi.fn(async () => ({
        agentVersion: "1.0.0",
        protocolVersion: "1",
        minimumProtocolVersion: "1",
        maximumProtocolVersion: "1",
        compatible: true,
      })),
      guestScreenshot: vi.fn(async () => ({
        actionId: "a1",
        width: 1280,
        height: 800,
        capturedAt: NOW,
        dataBase64: "aGVsbG8=",
      })),
    };

    service = buildService();
  });

  afterEach(async () => {
    await Promise.all(
      instances.map((instance) => instance.onModuleDestroy().catch(() => undefined)),
    );
    if (app.sqlite.open) await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("prepares the whole VM environment without a model and without model validation", async () => {
    fakes.settings.modelSelection.mockResolvedValue({ worker: null, router: null });

    await service.start();
    const state = await waitForState(service, (current) => current.status === "execution_ready");

    expect(state).toMatchObject({
      status: "execution_ready",
      stage: "execution_ready",
      conversationReady: false,
      executionReady: true,
      requiredAction: null,
      error: null,
      completedAt: expect.any(String),
      resources: {
        imageId: "image-1",
        vmId: "vm-1",
        projectId: "project-1",
        bindingId: "binding-1",
      },
    });
    expect(fakes.validation.validate).not.toHaveBeenCalled();
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
    expect(fakes.rpcHandshake).toHaveBeenCalled();
    expect(fakes.guestScreenshot).toHaveBeenCalled();
  });

  it("validates the effective router.view() model (env lock) instead of worker when selection.router is null", async () => {
    fakes.settings.modelSelection.mockResolvedValue({
      worker: { providerId: "worker-p", model: "worker-m" },
      router: null,
    });
    fakes.validation.validate.mockImplementation(
      async (req: { providerId?: string; model?: string }) =>
        req.providerId === "env-p" && req.model === "env-m"
          ? validationResult({ providerId: "env-p", model: "env-m" })
          : validationResult({ ok: false }),
    );
    const routerMock = {
      view: vi.fn(async () => ({
        selectedProviderId: "env-p",
        selectedModelId: "env-m",
        selectionLockedByEnv: true,
      })),
      preflight: vi.fn(async () => ({ ok: true, message: null })),
    };
    const instance = buildService(
      { autoModelValidation: true },
      routerMock as unknown as RouterRuntimeService,
    );

    await instance.start();
    const state = await waitForState(
      instance,
      (current) => current.status === "execution_ready" && current.conversationReady,
    );

    expect(state.executionReady).toBe(true);
    expect(fakes.validation.validate).toHaveBeenCalledWith({
      providerId: "env-p",
      model: "env-m",
    });
    expect(fakes.validation.validate).not.toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "worker-p" }),
    );
    expect(routerMock.preflight).toHaveBeenCalled();
  });

  it("stays conversation-unready (but still execution_ready) when router.view() reports no effective model", async () => {
    const routerMock = {
      view: vi.fn(async () => ({ selectedProviderId: null, selectedModelId: null })),
      preflight: vi.fn(async () => ({ ok: true, message: null })),
    };
    const instance = buildService(
      { autoModelValidation: true },
      routerMock as unknown as RouterRuntimeService,
    );

    await instance.start();
    const ready = await waitForState(instance, (current) => current.status === "execution_ready");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ready.executionReady).toBe(true);
    expect((await instance.state()).conversationReady).toBe(false);
    expect(fakes.validation.validate).not.toHaveBeenCalled();
  });

  it.each(["missing view method", "view() rejects"] as const)(
    "falls back to settings model selection for legacy router mocks (%s)",
    async (scenario) => {
      fakes.settings.modelSelection.mockResolvedValue({
        router: { providerId: "router-p", model: "router-m" },
        worker: { providerId: "worker-p", model: "worker-m" },
      });
      const routerMock =
        scenario === "missing view method"
          ? { preflight: vi.fn(async () => ({ ok: true, message: null })) }
          : {
              view: vi.fn(async () => {
                throw new Error("legacy partial view stub");
              }),
              preflight: vi.fn(async () => ({ ok: true, message: null })),
            };
      const instance = buildService(
        { autoModelValidation: true },
        routerMock as unknown as RouterRuntimeService,
      );
      await instance.start();
      await waitForState(
        instance,
        (current) => current.status === "execution_ready" && current.conversationReady,
      );
      expect(fakes.validation.validate).toHaveBeenCalledWith({
        providerId: "router-p",
        model: "router-m",
      });
      expect(fakes.validation.validate).not.toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "worker-p" }),
      );
    },
  );

  it.each([
    {
      label: "provider authentication failure",
      result: validationResult({
        ok: false,
        upstreamStatus: 401,
        error: {
          code: "provider_authentication_failed",
          category: "validation_failed",
          message: "模型服务鉴权失败",
        },
      }),
    },
    {
      label: "unavailable provider",
      result: validationResult({
        ok: false,
        upstreamStatus: null,
        error: {
          code: "provider_unreachable",
          category: "unavailable",
          message: "无法连接模型服务",
        },
      }),
    },
  ])(
    "does not let model validation failure stop environment preparation: $label",
    async ({ result }) => {
      fakes.validation.validate.mockResolvedValue(result);
      const decoupled = buildService({ autoModelValidation: true });

      await decoupled.start();
      const state = await waitForState(
        decoupled,
        (current) => current.status === "execution_ready",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(state.executionReady).toBe(true);
      expect(state.error).toBeNull();
      expect(fakes.validation.validate).toHaveBeenCalled();
      expect((await decoupled.state()).conversationReady).toBe(false);
      expect(fakes.vms.create).toHaveBeenCalledTimes(1);
    },
  );

  it("prepares the desktop environment for a text-only model and still marks conversation ready", async () => {
    fakes.validation.validate.mockResolvedValue(validationResult({ supportsImage: false }));
    const decoupled = buildService({ autoModelValidation: true });

    await decoupled.start();
    const ready = await waitForState(
      decoupled,
      (current) => current.status === "execution_ready" && current.conversationReady,
    );

    expect(ready.executionReady).toBe(true);
    expect(ready.requiredAction).toBeNull();
    expect(ready.error).toBeNull();
    expect(fakes.host.inspect).toHaveBeenCalledWith(undefined, { fresh: true });
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
  });

  it("detects Supervisor unavailability on a fresh install and never downloads an image first", async () => {
    fakes.vms.supervisorAvailability.mockResolvedValue({
      available: false,
      message: "VM Supervisor 不可用：fetch failed",
    });

    await service.start();
    const state = await waitForState(
      service,
      (current) => current.status === "waiting_user_action",
    );

    expect(state).toMatchObject({
      status: "waiting_user_action",
      stage: "preparing_runtime",
      executionReady: false,
      requiredAction: "install_runtime",
      error: { code: "runtime_unavailable" },
    });
    expect(fakes.vms.supervisorAvailability).toHaveBeenCalled();
    expect(fakes.images.list).not.toHaveBeenCalled();
    expect(fakes.vms.create).not.toHaveBeenCalled();
  });

  it("catches missing WHPX/KVM or QEMU from Supervisor host checks before downloading image", async () => {
    fakes.vms.supervisorHostInspection.mockResolvedValue({
      ready: false,
      checks: [
        { id: "hardware_acceleration", status: "error", message: "no hypervisor" },
        { id: "qemu_binary", status: "ok", message: "qemu" },
      ],
    } as unknown as SupervisorHostInspection);

    await service.start();
    const state = await waitForState(
      service,
      (current) => current.status === "waiting_user_action",
    );
    expect(state).toMatchObject({
      stage: "preparing_runtime",
      requiredAction: "enable_virtualization",
      error: { code: "hypervisor_not_ready" },
    });
    expect(fakes.images.list).not.toHaveBeenCalled();
    expect(fakes.vms.create).not.toHaveBeenCalled();
  });

  it("reports missing QEMU binary via install_runtime before image download", async () => {
    fakes.vms.supervisorHostInspection.mockResolvedValue({
      ready: false,
      checks: [{ id: "qemu_binary", status: "error", message: "missing" }],
    } as unknown as SupervisorHostInspection);

    await service.start();
    const state = await waitForState(
      service,
      (current) => current.status === "waiting_user_action",
    );
    expect(state).toMatchObject({
      stage: "preparing_runtime",
      requiredAction: "install_runtime",
      error: { code: "qemu_unavailable" },
    });
    expect(fakes.images.list).not.toHaveBeenCalled();
  });

  it("prechecks Guest Runtime provisioning assets before downloading 621MB image", async () => {
    fakes.vms.provisioningAvailability.mockReturnValue({
      available: false,
      message: "Guest Runtime 资产目录不可用",
    });

    await service.start();
    const state = await waitForState(
      service,
      (current) => current.status === "waiting_user_action",
    );
    expect(state).toMatchObject({
      stage: "preparing_runtime",
      requiredAction: "install_runtime",
      error: { code: "guest_runtime_unavailable" },
    });
    expect(fakes.images.list).not.toHaveBeenCalled();
    expect(fakes.vms.create).not.toHaveBeenCalled();
  });

  it("enforces realistic disk and memory prechecks beyond the basic host report", async () => {
    fakes.host.inspect.mockResolvedValue({
      ready: true,
      totalMemoryBytes: 16 * GIB,
      freeMemoryBytes: 8 * GIB,
      freeDiskBytes: 8 * GIB,
      checks: [],
    } as unknown as HostInspectionReport);

    await service.start();
    const diskState = await waitForState(
      service,
      (current) => current.status === "waiting_user_action",
    );
    expect(diskState.error?.code).toBe("host_not_ready");
    expect(diskState.error?.message).toContain("存储目录可用空间");
    expect(fakes.images.list).not.toHaveBeenCalled();

    const second = buildService();
    fakes.host.inspect.mockResolvedValue({
      ready: true,
      totalMemoryBytes: 4 * GIB,
      freeMemoryBytes: 2 * GIB,
      freeDiskBytes: 100 * GIB,
      checks: [],
    } as unknown as HostInspectionReport);
    await second.start();
    const memState = await waitForState(
      second,
      (current) => current.error?.message.includes("物理内存") ?? false,
    );
    expect(memState.executionReady).toBe(false);
    expect(fakes.images.list).not.toHaveBeenCalled();
  });

  it("sizes the default VM from host capacity rather than fixed 8 GiB assumptions", async () => {
    fakes.host.inspect.mockResolvedValue({
      ready: true,
      totalMemoryBytes: 8 * GIB,
      freeMemoryBytes: 4 * GIB,
      freeDiskBytes: 60 * GIB,
      checks: [],
    } as unknown as HostInspectionReport);
    fakes.vms.create.mockImplementation(async () => vmView("waiting", "stopped"));
    fakes.vms.start.mockImplementation(async () => vmView("waiting", "running"));
    let polls = 0;
    fakes.vms.get.mockImplementation(async () => {
      polls += 1;
      return polls >= 3 ? vmView("ready", "running") : vmView("waiting", "running");
    });

    await service.start();
    await waitForState(service, (current) => current.status === "execution_ready");
    expect(fakes.vms.create).toHaveBeenCalledWith(
      expect.objectContaining({
        imageId: "image-1",
        memoryGb: 2,
        cpuCount: expect.any(Number),
        diskGb: 40,
        edition: "desktop",
        provisioning: "auto",
      }),
    );
  });

  it("downloads the image, creates the VM, verifies real handshake + desktop and binds project", async () => {
    let guestReady = false;
    fakes.images.list.mockResolvedValue(
      imageCatalog(imageRecord({ status: "downloading", localPath: null, verifiedAt: null })),
    );
    fakes.images.download.mockResolvedValue(imageRecord());
    fakes.vms.create.mockResolvedValue(vmView("waiting", "stopped"));
    fakes.vms.start.mockImplementation(async () => {
      guestReady = true;
      return vmView("waiting", "running");
    });
    fakes.vms.get.mockImplementation(async () =>
      guestReady ? vmView("ready", "running") : vmView("waiting", "stopped"),
    );
    fakes.projects.list.mockResolvedValue([]);
    fakes.projects.create.mockResolvedValue(projectDetail());
    fakes.projects.bind.mockResolvedValue(projectDetail({ vmId: "vm-1" }));

    await service.start();
    const state = await waitForState(service, (current) => current.status === "execution_ready");

    expect(state).toMatchObject({
      status: "execution_ready",
      stage: "execution_ready",
      executionReady: true,
      requiredAction: null,
      error: null,
      completedAt: expect.any(String),
    });
    expect(fakes.images.download).toHaveBeenCalledWith("image-1");
    expect(fakes.vms.start).toHaveBeenCalledWith("vm-1");
    expect(fakes.projects.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "我的工作区" }),
    );
    expect(fakes.projects.bind).toHaveBeenCalledWith("project-1", {
      vmId: "vm-1",
      guestWorkspacePath: WORKSPACE,
      isPrimary: true,
    });
    expect(fakes.rpcHandshake).toHaveBeenCalled();
    expect(fakes.guestVersion).toHaveBeenCalled();
    expect(fakes.guestScreenshot).toHaveBeenCalled();
    expect(fakes.workerRpcFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "http://127.0.0.2:17612",
        tokenFile: expect.stringContaining("worker-rpc.token"),
      }),
    );
  });

  it("never marks execution_ready when real Worker RPC handshake keeps failing", async () => {
    fakes.rpcHandshake.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.2:17612"));
    const verifierService = buildService({ verificationTimeoutMs: 180 });

    await verifierService.start();
    const state = await waitForState(
      verifierService,
      (current) => current.status === "retryable_failed",
    );

    expect(state.executionReady).toBe(false);
    expect(state.completedAt).toBeNull();
    expect(state.requiredAction).toBe("retry");
    expect(state.error?.message).toContain("握手未通过");
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
    // Still retryable from the same stage, never creates another VM on retry.
    fakes.rpcHandshake.mockResolvedValue(goodHandshake());
    await verifierService.start();
    const recovered = await waitForState(
      verifierService,
      (current) => current.status === "execution_ready",
    );
    expect(recovered.executionReady).toBe(true);
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
  });

  it("fails fast without spinning when handshake reports incompatible version", async () => {
    fakes.rpcHandshake.mockResolvedValue(
      goodHandshake({ compatible: false, compatibilityError: "protocol 0.2 != 0.1" }),
    );

    await service.start();
    const state = await waitForState(service, (current) => current.status === "blocked");

    expect(state.executionReady).toBe(false);
    expect(state.error?.code).toBe("worker_version_incompatible");
    expect(state.completedAt).toBeNull();
    expect(fakes.rpcHandshake).toHaveBeenCalledTimes(1);
  });

  it("rejects Pi engine/session version mismatch at execution verification", async () => {
    fakes.rpcHandshake.mockResolvedValue(goodHandshake({ engineVersion: "9.9.9" }));

    await service.start();
    const state = await waitForState(service, (current) => current.status === "blocked");
    expect(state.executionReady).toBe(false);
    expect(state.error?.code).toBe("worker_version_incompatible");
  });

  it("never marks execution_ready when desktop screenshot self-check fails after handshake", async () => {
    fakes.guestScreenshot.mockRejectedValue(new Error("no X11 screen"));
    const verifierService = buildService({ verificationTimeoutMs: 150 });

    await verifierService.start();
    const state = await waitForState(
      verifierService,
      (current) => current.status === "retryable_failed",
    );
    expect(fakes.rpcHandshake).toHaveBeenCalled();
    expect(state.executionReady).toBe(false);
    expect(state.error?.code).toBe("desktop_capture_failed");
  });

  it("recovers from transient handshake connection refused during Agent startup", async () => {
    let attempts = 0;
    fakes.rpcHandshake.mockImplementation(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("connect ECONNREFUSED");
      return goodHandshake();
    });

    await service.start();
    const state = await waitForState(service, (current) => current.status === "execution_ready");
    expect(state.executionReady).toBe(true);
    expect(fakes.rpcHandshake.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("recovers a failed guest provisioning on retry without duplicating the VM", async () => {
    let provisioningState: "failed" | "ready" = "failed";
    fakes.vms.create.mockResolvedValue(vmView("waiting", "stopped"));
    fakes.vms.get.mockImplementation(async () =>
      vmView(provisioningState, "running", {
        provisioning: {
          state: provisioningState,
          message:
            provisioningState === "failed"
              ? "安装 Worker Runtime、Node 与 Pi 引擎 失败（退出码 7）：npm registry timeout"
              : null,
          startedAt: NOW,
        },
      }),
    );
    fakes.vms.retryProvisioning.mockImplementation(async () => vmView("waiting", "running"));

    await service.start();
    const failed = await waitForState(service, (current) => current.status === "retryable_failed");
    expect(failed.resources.vmId).toBe("vm-1");
    expect(failed.executionReady).toBe(false);
    expect(failed.error?.message).toContain("npm registry timeout");
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);

    // User clicks retry after the cause is fixed: reset + restart on the SAME VM.
    fakes.vms.retryProvisioning.mockImplementation(async () => {
      provisioningState = "ready";
      return vmView("ready", "running");
    });

    await service.start();
    const recovered = await waitForState(
      service,
      (current) => current.status === "execution_ready",
    );
    expect(recovered.resources.vmId).toBe("vm-1");
    expect(recovered.executionReady).toBe(true);
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
  });

  it("retries once automatically on guest provisioning failure within one run", async () => {
    const sequence: Array<"failed" | "waiting" | "ready"> = ["failed", "waiting", "ready"];
    fakes.vms.create.mockResolvedValue(vmView("waiting", "stopped"));
    fakes.vms.get.mockImplementation(async () => {
      const next = sequence.length > 1 ? sequence.shift()! : sequence[0]!;
      return vmView(next, "running");
    });
    fakes.vms.retryProvisioning.mockImplementation(async () => vmView("waiting", "running"));

    await service.start();
    const state = await waitForState(service, (current) => current.status === "execution_ready");
    expect(state.executionReady).toBe(true);
    expect(fakes.vms.retryProvisioning).toHaveBeenCalledTimes(1);
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
  });

  it("surfaces detailed guest failure text when provisioning keeps failing", async () => {
    fakes.vms.get.mockResolvedValue(
      vmView("failed", "running", {
        provisioning: {
          state: "failed",
          message: "下载并校验初始化组件 失败：sha256 mismatch",
          startedAt: NOW,
        },
      }),
    );

    await service.start();
    const state = await waitForState(service, (current) => current.status === "retryable_failed");
    expect(state.error?.message).toContain("sha256 mismatch");
    expect(state.executionReady).toBe(false);
  });

  it("clears dangling vmId and projectId references from an older run instead of failing forever", async () => {
    await seedBootstrapRow(app, {
      status: "retryable_failed",
      stage: "creating_default_vm",
      resources: { imageId: "image-1", vmId: "vm-deleted", projectId: "project-deleted" },
    });
    fakes.vms.get.mockImplementation(async (id: string) => {
      if (id === "vm-deleted") throw new PersistenceError("not_found", "VM 不存在：vm-deleted");
      return vmView();
    });
    fakes.projects.get.mockRejectedValue(new PersistenceError("not_found", "项目不存在"));

    await service.start();
    const state = await waitForState(service, (current) => current.status === "execution_ready");
    expect(state.resources.vmId).toBe("vm-1");
    expect(state.resources.projectId).toBe("project-1");
    expect(fakes.vms.create).toHaveBeenCalledTimes(1);
    expect(fakes.projects.create).toHaveBeenCalledTimes(1);
  });

  it("resumes from persisted resources and stays idempotent once execution is ready", async () => {
    await seedBootstrapRow(app, {
      status: "running",
      stage: "checking_host",
      conversationReady: 1,
      resources: {
        imageId: "image-1",
        vmId: "vm-1",
        projectId: "project-1",
        bindingId: "binding-1",
      },
    });
    fakes.projects.get.mockResolvedValue(projectDetail({ vmId: "vm-1" }));

    await service.start();
    const state = await waitForState(service, (current) => current.status === "execution_ready");

    expect(state.resources).toEqual({
      imageId: "image-1",
      vmId: "vm-1",
      projectId: "project-1",
      bindingId: "binding-1",
    });
    expect(fakes.images.download).not.toHaveBeenCalled();
    expect(fakes.vms.create).not.toHaveBeenCalled();
    expect(fakes.vms.start).not.toHaveBeenCalled();
    expect(fakes.projects.create).not.toHaveBeenCalled();
    expect(fakes.projects.bind).not.toHaveBeenCalled();
    expect(fakes.host.inspect).toHaveBeenCalledTimes(1);

    const again = await service.start();
    expect(again.status).toBe("execution_ready");
    expect(fakes.host.inspect).toHaveBeenCalledTimes(1);
    expect(fakes.vms.list).toHaveBeenCalledTimes(0);
  });

  it("cancels a guest provisioning wait and stays cancelled after the run settles", async () => {
    fakes.images.get.mockResolvedValue(imageRecord({ status: "downloading", localPath: null }));
    fakes.vms.create.mockResolvedValue(vmView("waiting", "stopped"));
    fakes.vms.start.mockResolvedValue(vmView("waiting", "running"));
    fakes.vms.get.mockResolvedValue(vmView("waiting", "running"));

    await service.start();
    await waitForState(service, (current) => current.stage === "provisioning_guest");

    const cancelled = await service.cancel();
    expect(cancelled).toMatchObject({
      status: "cancelled",
      executionReady: false,
      requiredAction: null,
    });
    expect(fakes.images.cancel).toHaveBeenCalledWith("image-1");
    expect(fakes.projects.create).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await service.state()).status).toBe("cancelled");
  });
});
