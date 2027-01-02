// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BootstrapState,
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  VmEdition,
  VmInstanceView,
} from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => {
  class MockApiRequestError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
      this.name = "ApiRequestError";
    }
  }
  return {
    ApiRequestError: MockApiRequestError,
    createVm: vi.fn(),
    startVm: vi.fn(),
    stopVm: vi.fn(),
    vm: vi.fn(),
    downloadImage: vi.fn(),
    cancelImageDownload: vi.fn(),
    images: vi.fn(),
    bootstrap: vi.fn(),
    startBootstrap: vi.fn(),
  };
});

vi.mock("./api", () => ({
  ApiRequestError: mocks.ApiRequestError,
  api: {
    createVm: mocks.createVm,
    startVm: mocks.startVm,
    stopVm: mocks.stopVm,
    vm: mocks.vm,
    downloadImage: mocks.downloadImage,
    cancelImageDownload: mocks.cancelImageDownload,
    images: mocks.images,
    bootstrap: mocks.bootstrap,
    startBootstrap: mocks.startBootstrap,
  },
}));

vi.mock("./vm-manager/vmManagerUtils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vm-manager/vmManagerUtils")>();
  return { ...actual, sleep: async () => undefined };
});

import { getQuickStartState, resetQuickStartStore } from "./vm-manager/quickStartStore";
import { useVmManagerCreation } from "./vm-manager/useVmManagerCreation";

const GIB = 1024 ** 3;

function image(id: string, profile: string, available: boolean): ImageRecord {
  return {
    id,
    name: id,
    osFamily: "linux",
    osVersion: "24.04",
    architecture: "amd64",
    version: "v1",
    status: available ? "available" : "not_downloaded",
    sizeBytes: GIB,
    checksum: "a".repeat(64),
    localPath: available ? `/images/${id}.qcow2` : null,
    createdAt: "2027-01-01T00:00:00.000Z",
    verifiedAt: available ? "2027-01-01T00:00:00.000Z" : null,
    sourceUrl: "https://example.test/base.qcow2",
    fileName: `${id}.qcow2`,
    downloadedBytes: available ? GIB : 0,
    errorCode: null,
    errorMessage: null,
    updatedAt: "2027-01-01T00:00:00.000Z",
    seedLocalPath: null,
    provisioningProfile: profile,
  };
}

function vm(
  id: string,
  state: "waiting" | "ready" | "failed",
  message: string | null = null,
  edition: VmEdition = "desktop",
): VmInstanceView {
  return {
    vm: {
      id,
      name: id,
      targetKind: "vm",
      edition,
      imageId: "img",
      osFamily: "linux",
      cpuCount: 2,
      memoryBytes: 2 * GIB,
      diskBytes: 40 * GIB,
      storageRoot: `/vms/${id}`,
      powerState: "running",
      guestHealth: state === "ready" ? "healthy" : "starting",
      createdAt: "2027-01-01T00:00:00.000Z",
      lastStartedAt: null,
      provisioning: { state, message, startedAt: null },
    },
    runtime: null,
  } as unknown as VmInstanceView;
}

function bootstrapState(overrides: Partial<BootstrapState> = {}): BootstrapState {
  return {
    status: "not_started",
    stage: "not_started",
    conversationReady: true,
    executionReady: false,
    requiredAction: null,
    progress: {},
    resources: { imageId: null, vmId: null, projectId: null, bindingId: null },
    error: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function catalogWith(...items: ImageRecord[]): ImageCatalog {
  return { source: "test", allowedHosts: [], items };
}

const host = {
  totalMemoryBytes: 8 * GIB,
  freeMemoryBytes: 4 * GIB,
} as HostInspectionReport;

function setup(catalog: ImageCatalog, load = vi.fn(async () => undefined)) {
  const noop = vi.fn();
  const view = renderHook(() =>
    useVmManagerCreation({
      host,
      hostReserveBytes: 4 * GIB,
      supervisorAvailable: true,
      catalog,
      setVms: noop,
      replaceVm: vi.fn(),
      load,
      setConsoles: noop,
      setSelectedVmId: noop,
      setDetailTab: noop,
    }),
  );
  return { ...view, load };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetQuickStartStore();
  mocks.bootstrap.mockResolvedValue(bootstrapState());
  mocks.startBootstrap.mockResolvedValue(
    bootstrapState({ status: "running", stage: "checking_host" }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useVmManagerCreation recommended prepare (desktop)", () => {
  it("calls api.startBootstrap for the desktop quick path and never runs the client flow", async () => {
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    const { result } = setup(catalogWith(desktopImg));

    await act(async () => {
      result.current.triggerQuickCreate("desktop");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.startBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.downloadImage).not.toHaveBeenCalled();
    expect(mocks.createVm).not.toHaveBeenCalled();
    expect(mocks.startVm).not.toHaveBeenCalled();
    expect(getQuickStartState()).toBeNull();
    await waitFor(() =>
      expect(result.current.quickPrepareDisabledReason).toBe(
        "默认工作环境正在准备中，请在上方查看进度",
      ),
    );
  });

  it("disables the recommended prepare with a visible reason while running or ready", async () => {
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    const catalog = catalogWith(desktopImg);

    mocks.bootstrap.mockResolvedValue(
      bootstrapState({ status: "running", stage: "preparing_image" }),
    );
    const first = setup(catalog);
    await waitFor(() =>
      expect(first.result.current.quickPrepareDisabledReason).toBe(
        "默认工作环境正在准备中，请在上方查看进度",
      ),
    );
    await act(async () => {
      first.result.current.triggerQuickCreate("desktop");
      await Promise.resolve();
    });
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
    cleanup();

    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "execution_ready",
        stage: "execution_ready",
        executionReady: true,
      }),
    );
    const second = setup(catalog);
    await waitFor(() =>
      expect(second.result.current.quickPrepareDisabledReason).toBe("默认工作环境已就绪"),
    );
    await act(async () => {
      second.result.current.triggerQuickCreate("desktop");
      await Promise.resolve();
    });
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
  });

  it("polls the bootstrap while it runs so the VM list picks up the created VM", async () => {
    vi.useFakeTimers();
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    const load = vi.fn(async () => undefined);
    const { result } = setup(catalogWith(desktopImg), load);

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      result.current.triggerQuickCreate("desktop");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.startBootstrap).toHaveBeenCalledTimes(1);
    expect(result.current.quickPrepareDisabledReason).toBe(
      "默认工作环境正在准备中，请在上方查看进度",
    );
    load.mockClear();

    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "running",
        stage: "creating_default_vm",
        resources: { imageId: "desktop-img", vmId: "vm-default", projectId: null, bindingId: null },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(load).toHaveBeenCalledWith(true);

    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "execution_ready",
        stage: "execution_ready",
        executionReady: true,
        resources: { imageId: "desktop-img", vmId: "vm-default", projectId: "p1", bindingId: "b1" },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(result.current.quickPrepareDisabledReason).toBe("默认工作环境已就绪");
    vi.useRealTimers();
  });
});

describe("useVmManagerCreation server quick start", () => {
  it("downloads the server profile image and passes edition=server on the client path", async () => {
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    const serverImg = image("server-img", "linux-server-worker", false);
    const serverReady = {
      ...serverImg,
      status: "available" as const,
      localPath: "/img/server.qcow2",
    };
    const catalog = catalogWith(desktopImg, serverImg);
    const { result } = setup(catalog);

    mocks.downloadImage.mockResolvedValue(serverReady);
    mocks.images.mockResolvedValue({ ...catalog, items: [desktopImg, serverReady] });
    mocks.createVm.mockResolvedValue(vm("srv-1", "waiting", null, "server"));
    mocks.startVm.mockResolvedValue(vm("srv-1", "waiting", null, "server"));
    mocks.vm.mockResolvedValue(vm("srv-1", "ready", null, "server"));

    await act(async () => {
      result.current.triggerQuickCreate("server");
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("ready"));

    expect(mocks.startBootstrap).not.toHaveBeenCalled();
    expect(mocks.downloadImage).toHaveBeenCalledWith("server-img");
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    expect(mocks.createVm.mock.calls[0]?.[0]).toMatchObject({
      imageId: "server-img",
      edition: "server",
      provisioning: "auto",
    });
  });

  it("reuses the created VM on retry instead of creating a duplicate", async () => {
    const serverImg = image("server-img", "linux-server-worker", true);
    const { result } = setup(catalogWith(serverImg));

    mocks.createVm.mockResolvedValue(vm("srv-existing", "waiting", null, "server"));
    mocks.startVm.mockResolvedValue(vm("srv-existing", "waiting", null, "server"));
    // Always fail provisioning so both auto-retry and manual retry exercise recovery.
    mocks.vm.mockResolvedValue(vm("srv-existing", "failed", "apt mirror timeout", "server"));

    await act(async () => {
      result.current.triggerQuickCreate("server");
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("failed"));
    expect(result.current.quickStart?.vmId).toBe("srv-existing");
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    // Auto-retried once inside the run: startVm called twice (initial + auto retry).
    expect(mocks.startVm.mock.calls.length).toBeGreaterThanOrEqual(2);
    const startsBeforeManualRetry = mocks.startVm.mock.calls.length;

    mocks.vm.mockImplementation(async (id: string) => vm(id, "ready", null, "server"));
    await act(async () => {
      await result.current.quickCreateLinuxVm();
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("ready"));
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    expect(mocks.startVm.mock.calls.length).toBeGreaterThan(startsBeforeManualRetry);
  });

  it("keeps running after the VM page unmounts and shows the current stage on return", async () => {
    const serverImg = image("server-img", "linux-server-worker", true);
    const created = vm("srv-9", "waiting", null, "server");
    let resolveVm: ((view: VmInstanceView) => void) | null = null;
    mocks.createVm.mockResolvedValue(created);
    mocks.startVm.mockResolvedValue(created);
    mocks.vm.mockImplementation(
      () =>
        new Promise<VmInstanceView>((resolve) => {
          resolveVm = resolve;
        }),
    );

    const { result, unmount } = setup(catalogWith(serverImg));
    await act(async () => {
      result.current.triggerQuickCreate("server");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(getQuickStartState()?.stage).toBe("start"));
    expect(getQuickStartState()?.vmId).toBe("srv-9");

    unmount();
    await act(async () => {
      resolveVm?.(vm("srv-9", "ready", null, "server"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(getQuickStartState()?.stage).toBe("ready"));

    // Coming back to the page reads the live stage from the store.
    const back = setup(catalogWith(serverImg));
    expect(back.result.current.quickStart?.stage).toBe("ready");
    expect(back.result.current.quickStart?.vmId).toBe("srv-9");
  });

  it("cancels the image download when cancelled during the image stage", async () => {
    const serverImg = image("server-img", "linux-server-worker", false);
    let rejectDownload: ((reason: unknown) => void) | null = null;
    mocks.downloadImage.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDownload = reject;
        }),
    );
    mocks.cancelImageDownload.mockResolvedValue({ ...serverImg, status: "cancelled" });

    const { result } = setup(catalogWith(serverImg));
    await act(async () => {
      result.current.triggerQuickCreate("server");
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("image"));

    await act(async () => {
      await result.current.cancelQuickStart();
    });
    expect(mocks.cancelImageDownload).toHaveBeenCalledWith("server-img");

    await act(async () => {
      rejectDownload?.(new mocks.ApiRequestError("download_cancelled", "下载已取消", 409));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("failed"));
    expect(result.current.quickStart?.vmId).toBeNull();
    expect(result.current.quickStart?.message).toContain("已取消准备");
    expect(mocks.createVm).not.toHaveBeenCalled();
    expect(mocks.stopVm).not.toHaveBeenCalled();
  });

  it("stops the VM when cancelled after it was started and leaves it to 重试初始化", async () => {
    const serverImg = image("server-img", "linux-server-worker", true);
    const created = vm("srv-2", "waiting", null, "server");
    let resolveVm: ((view: VmInstanceView) => void) | null = null;
    mocks.createVm.mockResolvedValue(created);
    mocks.startVm.mockResolvedValue(created);
    mocks.vm.mockImplementation(
      () =>
        new Promise<VmInstanceView>((resolve) => {
          resolveVm = resolve;
        }),
    );

    const { result } = setup(catalogWith(serverImg));
    await act(async () => {
      result.current.triggerQuickCreate("server");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("start"));

    await act(async () => {
      await result.current.cancelQuickStart();
    });
    expect(mocks.cancelImageDownload).not.toHaveBeenCalled();
    expect(mocks.stopVm).toHaveBeenCalledWith("srv-2", "force", { timeoutMs: 60_000 });
    await act(async () => {
      resolveVm?.(created);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.quickStart?.stage).toBe("failed"));
    expect(result.current.quickStart?.vmId).toBe("srv-2");
    expect(result.current.quickStart?.message).toContain("重试初始化");
    expect(mocks.vm).toHaveBeenCalledTimes(1);
  });

  it("abandons an in-flight start as soon as cancel is requested", async () => {
    const serverImg = image("server-img", "linux-server-worker", true);
    const created = vm("srv-4", "waiting", null, "server");
    mocks.createVm.mockResolvedValue(created);
    mocks.startVm.mockImplementation(() => new Promise<VmInstanceView>(() => undefined));
    mocks.stopVm.mockResolvedValue(created);

    const { result } = setup(catalogWith(serverImg));
    await act(async () => {
      result.current.triggerQuickCreate("server");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("start"));

    await act(async () => {
      await result.current.cancelQuickStart();
    });
    expect(result.current.quickStart?.stage).toBe("failed");
    expect(result.current.quickStart?.message).toContain("已取消准备");
    expect(mocks.stopVm).toHaveBeenCalledWith("srv-4", "force", { timeoutMs: 60_000 });
    expect(mocks.vm).not.toHaveBeenCalled();
  });

  it("does not tell the user the wait survives leaving the page", async () => {
    const serverImg = image("server-img", "linux-server-worker", true);
    const created = vm("srv-3", "waiting", null, "server");
    let vmCalls = 0;
    mocks.createVm.mockResolvedValue(created);
    mocks.startVm.mockResolvedValue(created);
    mocks.vm.mockImplementation(() => {
      vmCalls += 1;
      if (vmCalls === 1) return Promise.resolve(created);
      return new Promise<VmInstanceView>(() => undefined);
    });

    const { result } = setup(catalogWith(serverImg));
    await act(async () => {
      result.current.triggerQuickCreate("server");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.quickStart?.stage).toBe("provision"));
    expect(result.current.quickStart?.message).toBe("正在等待虚拟机完成系统与 Agent 安装…");
    expect(result.current.quickStart?.message).not.toContain("无需停留在本页");
  });
});
