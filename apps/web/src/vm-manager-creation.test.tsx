// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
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
    vm: vi.fn(),
    downloadImage: vi.fn(),
    images: vi.fn(),
  };
});

vi.mock("./api", () => ({
  ApiRequestError: mocks.ApiRequestError,
  api: {
    createVm: mocks.createVm,
    startVm: mocks.startVm,
    vm: mocks.vm,
    downloadImage: mocks.downloadImage,
    images: mocks.images,
  },
}));

vi.mock("./vm-manager/vmManagerUtils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vm-manager/vmManagerUtils")>();
  return { ...actual, sleep: async () => undefined };
});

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
): VmInstanceView {
  return {
    vm: {
      id,
      name: id,
      targetKind: "vm",
      edition: "desktop",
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

const host = {
  totalMemoryBytes: 8 * GIB,
  freeMemoryBytes: 4 * GIB,
} as HostInspectionReport;

function setup(catalog: ImageCatalog) {
  const noop = vi.fn();
  return renderHook(() =>
    useVmManagerCreation({
      host,
      hostReserveBytes: 4 * GIB,
      supervisorAvailable: true,
      catalog,
      setCatalog: noop,
      setVms: noop,
      replaceVm: vi.fn(),
      load: vi.fn(async () => undefined),
      setConsoles: noop,
      setSelectedVmId: noop,
      setDetailTab: noop,
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("useVmManagerCreation quick prepare", () => {
  it("picks desktop profile image (not server) and host-aware resources instead of hardcoded 8 GiB", async () => {
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    // Server image listed first on purpose: profile match must not grab it.
    const serverImg = image("server-img", "linux-server-worker", true);
    setup({
      source: "test",
      allowedHosts: [],
      items: [serverImg, desktopImg],
    });
    mocks.createVm.mockResolvedValue(vm("vm-new", "waiting"));
    mocks.startVm.mockResolvedValue(vm("vm-new", "waiting"));
    mocks.vm.mockResolvedValue(vm("vm-new", "ready"));

    const { result } = renderHook(() =>
      useVmManagerCreation({
        host,
        hostReserveBytes: 4 * GIB,
        supervisorAvailable: true,
        catalog: { source: "test", allowedHosts: [], items: [serverImg, desktopImg] },
        setCatalog: vi.fn(),
        setVms: vi.fn(),
        replaceVm: vi.fn(),
        load: vi.fn(async () => undefined),
        setConsoles: vi.fn(),
        setSelectedVmId: vi.fn(),
        setDetailTab: vi.fn(),
      }),
    );

    await result.current.quickCreateLinuxVm();
    await waitFor(() =>
      expect(result.current.quickStart?.stage, JSON.stringify(result.current.quickStart)).toBe(
        "ready",
      ),
    );
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    expect(mocks.createVm.mock.calls[0]?.[0]).toMatchObject({
      imageId: "desktop-img",
      memoryGb: 2,
      diskGb: 40,
      provisioning: "auto",
    });
    expect(mocks.createVm.mock.calls[0]?.[0]).not.toHaveProperty("edition");
    expect(mocks.downloadImage).not.toHaveBeenCalled();
  });

  it("supports server edition profile download and passes edition=server", async () => {
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    const serverImg = image("server-img", "linux-server-worker", false);
    const serverReady = {
      ...serverImg,
      status: "available" as const,
      localPath: "/img/server.qcow2",
    };
    const catalog: ImageCatalog = {
      source: "test",
      allowedHosts: [],
      items: [desktopImg, serverImg],
    };
    const { result } = setup(catalog);
    void result;

    const hook = renderHook(() =>
      useVmManagerCreation({
        host,
        hostReserveBytes: 4 * GIB,
        supervisorAvailable: true,
        catalog,
        setCatalog: vi.fn(),
        setVms: vi.fn(),
        replaceVm: vi.fn(),
        load: vi.fn(async () => undefined),
        setConsoles: vi.fn(),
        setSelectedVmId: vi.fn(),
        setDetailTab: vi.fn(),
      }),
    );

    mocks.downloadImage.mockResolvedValue(serverReady);
    mocks.images.mockResolvedValue({ ...catalog, items: [desktopImg, serverReady] });
    mocks.createVm.mockResolvedValue({
      ...vm("srv-1", "waiting"),
      vm: { ...vm("srv-1", "waiting").vm, edition: "server" },
    });
    mocks.startVm.mockResolvedValue(vm("srv-1", "waiting"));
    mocks.vm.mockResolvedValue(vm("srv-1", "ready"));

    hook.result.current.triggerQuickCreate("server");
    await waitFor(() => expect(hook.result.current.quickStart?.stage).toBe("ready"));
    expect(mocks.downloadImage).toHaveBeenCalledWith("server-img");
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    expect(mocks.createVm.mock.calls[0]?.[0]).toMatchObject({
      imageId: "server-img",
      edition: "server",
    });
  });

  it("reuses already-created VM on retry instead of creating a duplicate", async () => {
    const desktopImg = image("desktop-img", "linux-desktop-worker", true);
    const catalog: ImageCatalog = { source: "test", allowedHosts: [], items: [desktopImg] };
    const hook = renderHook(() =>
      useVmManagerCreation({
        host,
        hostReserveBytes: 4 * GIB,
        supervisorAvailable: true,
        catalog,
        setCatalog: vi.fn(),
        setVms: vi.fn(),
        replaceVm: vi.fn(),
        load: vi.fn(async () => undefined),
        setConsoles: vi.fn(),
        setSelectedVmId: vi.fn(),
        setDetailTab: vi.fn(),
      }),
    );

    mocks.createVm.mockResolvedValue(vm("vm-existing", "waiting"));
    mocks.startVm.mockResolvedValue(vm("vm-existing", "waiting"));
    // Always fail provisioning so both auto-retry and manual retry exercise recovery.
    mocks.vm.mockResolvedValue(vm("vm-existing", "failed", "apt mirror timeout"));

    await hook.result.current.quickCreateLinuxVm();
    await waitFor(() => expect(hook.result.current.quickStart?.stage).toBe("failed"));
    expect(hook.result.current.quickStart?.vmId).toBe("vm-existing");
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    // Auto-retried once inside the run: startVm called twice (initial + auto retry).
    expect(mocks.startVm.mock.calls.length).toBeGreaterThanOrEqual(2);
    const startsBeforeManualRetry = mocks.startVm.mock.calls.length;

    // Manual retry from banner reuses vm-existing via api.vm(vmId) check + api.startVm, NO createVm.
    mocks.vm.mockImplementation(async (id: string) => vm(id, "ready"));
    await hook.result.current.quickCreateLinuxVm();
    await waitFor(() => expect(hook.result.current.quickStart?.stage).toBe("ready"));
    expect(mocks.createVm).toHaveBeenCalledTimes(1);
    expect(mocks.startVm.mock.calls.length).toBeGreaterThan(startsBeforeManualRetry);
  });
});
