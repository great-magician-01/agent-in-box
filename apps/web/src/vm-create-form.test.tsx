// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostInspectionReport, ImageRecord, VmInstanceView } from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => {
  class MockApiRequestError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
      readonly details?: unknown,
    ) {
      super(message);
      this.name = "ApiRequestError";
    }
  }
  return {
    ApiRequestError: MockApiRequestError,
    createVm: vi.fn(),
    startVm: vi.fn(),
    updateVmMemoryReserve: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    createVm: mocks.createVm,
    startVm: mocks.startVm,
    updateVmMemoryReserve: mocks.updateVmMemoryReserve,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { useRef } from "react";
import { useVmCreateForm } from "./useVmCreateForm";
import { VmCreateForm } from "./VmCreateForm";
import { VmOverview } from "./vm-manager/VmOverview";

const GIB = 1024 ** 3;

function imageWithProfile(profile: "linux-desktop-worker" | "linux-server-worker"): ImageRecord {
  const server = profile === "linux-server-worker";
  return {
    id: server ? "linux-server" : "linux-desktop",
    name: server ? "Ubuntu Server" : "Ubuntu Desktop",
    osFamily: "linux",
    osVersion: "24.04",
    architecture: "amd64",
    version: "v1",
    status: "available",
    sizeBytes: GIB,
    checksum: "a".repeat(64),
    localPath: "/images/linux.qcow2",
    createdAt: "2026-01-01T00:00:00.000Z",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    sourceUrl: "https://images.example.test/linux.qcow2",
    fileName: server ? "server.qcow2" : "desktop.qcow2",
    downloadedBytes: GIB,
    errorCode: null,
    errorMessage: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    seedLocalPath: null,
    provisioningProfile: profile,
  };
}

const host = {
  totalMemoryBytes: 16 * GIB,
  freeMemoryBytes: 8 * GIB,
} as HostInspectionReport;

function vmView(edition: "desktop" | "server"): VmInstanceView {
  return {
    vm: {
      id: "vm-1",
      name: "Linux 主机",
      targetKind: "vm",
      edition,
      imageId: "linux-v1",
      osFamily: "linux",
      cpuCount: 2,
      memoryBytes: 4 * GIB,
      diskBytes: 20 * GIB,
      storageRoot: "/vms/vm-1",
      powerState: "stopped",
      guestHealth: "unknown",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastStartedAt: null,
      provisioning: { state: "none", message: null, startedAt: null },
      memoryReserveBytes: 0,
    },
    runtime: null,
    diskUsageBytes: 0,
    boundProjects: [],
    currentTask: null,
    queue: [],
    activeWorkers: [],
    sharing: { shared: false, projectCount: 0, projects: [], warning: null },
    scheduling: {
      autoStartPolicy: "manual",
      canAutoStart: false,
      blockedReason: null,
      idleSuspendEnabled: false,
      idleSuspendEligibleAt: null,
      idleSuspendBlockers: [],
      warnings: [],
    },
  } as unknown as VmInstanceView;
}

function CreateDialog({
  onCreated,
  images = [imageWithProfile("linux-desktop-worker"), imageWithProfile("linux-server-worker")],
}: {
  onCreated(created: VmInstanceView): void;
  images?: ImageRecord[];
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const form = useVmCreateForm({
    availableImages: images,
    host,
    hostReserveBytes: GIB,
    supervisorAvailable: true,
    onCreateStart: () => undefined,
    onCreated,
  });
  return (
    <VmCreateForm
      form={form}
      images={images}
      hostReserveBytes={GIB}
      dialogRef={dialogRef}
      onClose={() => undefined}
    />
  );
}

beforeAll(() => {
  // jsdom does not implement scrollIntoView, which the listbox uses.
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createVm.mockResolvedValue(vmView("server"));
  mocks.startVm.mockImplementation(async () => vmView("server"));
});

afterEach(() => {
  cleanup();
});

describe("VM create dialog edition and flow", () => {
  it("offers the server edition, filters images and creates + starts on the server profile", async () => {
    const onCreated = vi.fn();
    render(<CreateDialog onCreated={onCreated} />);

    const trigger = document.getElementById("vm-edition") as HTMLButtonElement;
    expect(trigger.textContent).toContain("桌面版");
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole("listbox")).toBeTruthy());
    fireEvent.click(screen.getByRole("option", { name: "服务器版（无桌面）" }));
    await waitFor(() => expect(trigger.textContent).toContain("服务器版（无桌面）"));
    expect(screen.getByText(/Computer Use 不可用/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "server-1" } });
    const imageTrigger = document.getElementById("vm-image") as HTMLButtonElement;
    expect(imageTrigger.textContent).toContain("Ubuntu Server");
    expect(imageTrigger.textContent).not.toContain("Ubuntu Desktop");

    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));
    await waitFor(() => expect(mocks.createVm).toHaveBeenCalledTimes(1));
    expect(mocks.createVm.mock.calls[0]?.[0]).toMatchObject({
      name: "server-1",
      imageId: "linux-server",
      edition: "server",
    });
    await waitFor(() => expect(mocks.startVm).toHaveBeenCalledWith("vm-1", { timeoutMs: 60_000 }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it("keeps the desktop edition as the default request and starts by default", async () => {
    mocks.createVm.mockResolvedValue(vmView("desktop"));
    mocks.startVm.mockResolvedValue(vmView("desktop"));
    render(
      <CreateDialog
        onCreated={() => undefined}
        images={[imageWithProfile("linux-desktop-worker")]}
      />,
    );
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "desktop-1" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));
    await waitFor(() => expect(mocks.createVm).toHaveBeenCalledTimes(1));
    expect(mocks.createVm.mock.calls[0]?.[0]).not.toHaveProperty("edition");
    await waitFor(() => expect(mocks.startVm).toHaveBeenCalledTimes(1));
  });

  it("supports create-only and explains disabled reasons without submitting", async () => {
    mocks.createVm.mockResolvedValue(vmView("desktop"));
    render(
      <CreateDialog
        onCreated={() => undefined}
        images={[imageWithProfile("linux-desktop-worker")]}
      />,
    );

    const name = screen.getByLabelText("名称");
    fireEvent.change(name, { target: { value: "" } });
    expect(screen.getByText("请填写 1～64 个字符的名称。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "创建并启动" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.change(name, { target: { value: "only-create" } });
    fireEvent.click(screen.getByRole("button", { name: "仅创建" }));
    await waitFor(() => expect(mocks.createVm).toHaveBeenCalledTimes(1));
    expect(mocks.startVm).not.toHaveBeenCalled();
  });
});

describe("VM detail edition and provisioning recovery", () => {
  it("shows the server edition label", async () => {
    render(<VmOverview view={vmView("server")} supervisorAvailable={true} resources={null} />);
    expect(await screen.findByText("服务器版（无桌面）")).toBeTruthy();
  });

  it("shows the desktop edition label", async () => {
    render(<VmOverview view={vmView("desktop")} supervisorAvailable={true} resources={null} />);
    expect(await screen.findByText("桌面版")).toBeTruthy();
  });

  it("offers retry-on-same-VM action for failed provisioning with real cause text", async () => {
    const failed = vmView("desktop");
    failed.vm.provisioning = {
      state: "failed",
      message: "安装 Worker Runtime 失败：npm registry timeout",
      startedAt: "2027-01-01T00:00:00.000Z",
    };
    const next = vmView("desktop");
    mocks.startVm.mockResolvedValue(next);
    const onUpdated = vi.fn();

    render(
      <VmOverview
        view={failed}
        supervisorAvailable={true}
        resources={null}
        onMemoryReserveSaved={onUpdated}
      />,
    );

    expect(await screen.findByText(/npm registry timeout/)).toBeTruthy();
    const button = await screen.findByRole("button", { name: "重试初始化并启动" });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.startVm).toHaveBeenCalledWith("vm-1", { timeoutMs: 60_000 }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(next));
  });
});
