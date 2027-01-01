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
    updateVmMemoryReserve: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    createVm: mocks.createVm,
    updateVmMemoryReserve: mocks.updateVmMemoryReserve,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { useMemo, useRef } from "react";
import { useVmCreateForm } from "./useVmCreateForm";
import { VmCreateForm } from "./VmCreateForm";
import { VmOverview } from "./vm-manager/VmOverview";

const GIB = 1024 ** 3;

function availableImage(): ImageRecord {
  return {
    id: "linux-v1",
    name: "Linux test",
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
    fileName: "linux.qcow2",
    downloadedBytes: GIB,
    errorCode: null,
    errorMessage: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    seedLocalPath: null,
    provisioningProfile: "linux-server-worker",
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
  };
}

function CreateDialog({ onCreated }: { onCreated(created: VmInstanceView): void }) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const images = useMemo(() => [availableImage()], []);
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
});

afterEach(() => {
  cleanup();
});

describe("VM create dialog edition", () => {
  it("offers the server edition and sends it when creating", async () => {
    const onCreated = vi.fn();
    render(<CreateDialog onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "server-1" } });

    // The edition selector defaults to the desktop edition.
    const trigger = document.getElementById("vm-edition") as HTMLButtonElement;
    expect(trigger.textContent).toContain("桌面版");
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole("listbox")).toBeTruthy());
    fireEvent.click(screen.getByRole("option", { name: "服务器版（无桌面）" }));
    await waitFor(() => expect(trigger.textContent).toContain("服务器版（无桌面）"));
    expect(screen.getByText(/Computer Use 不可用/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "创建虚拟机" }));
    await waitFor(() => expect(mocks.createVm).toHaveBeenCalledTimes(1));
    expect(mocks.createVm.mock.calls[0]?.[0]).toMatchObject({
      name: "server-1",
      imageId: "linux-v1",
      edition: "server",
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it("keeps the desktop edition as the default request", async () => {
    mocks.createVm.mockResolvedValue(vmView("desktop"));
    render(<CreateDialog onCreated={() => undefined} />);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "desktop-1" } });
    fireEvent.click(screen.getByRole("button", { name: "创建虚拟机" }));
    await waitFor(() => expect(mocks.createVm).toHaveBeenCalledTimes(1));
    expect(mocks.createVm.mock.calls[0]?.[0]).not.toHaveProperty("edition");
  });
});

describe("VM detail edition", () => {
  it("shows the server edition label", async () => {
    render(<VmOverview view={vmView("server")} supervisorAvailable={true} resources={null} />);
    expect(await screen.findByText("服务器版（无桌面）")).toBeTruthy();
  });

  it("shows the desktop edition label", async () => {
    render(<VmOverview view={vmView("desktop")} supervisorAvailable={true} resources={null} />);
    expect(await screen.findByText("桌面版")).toBeTruthy();
  });
});
