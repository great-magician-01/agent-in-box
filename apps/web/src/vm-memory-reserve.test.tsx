// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VmInstanceView } from "@agent-in-box/protocol";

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
    updateVmMemoryReserve: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    updateVmMemoryReserve: mocks.updateVmMemoryReserve,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { VmOverview } from "./vm-manager/VmOverview";

const GIB = 1024 ** 3;

function vmView(memoryReserveBytes = 2 * GIB): VmInstanceView {
  return {
    vm: {
      id: "vm-1",
      name: "Linux 工作机",
      targetKind: "vm",
      imageId: "img-1",
      osFamily: "linux",
      cpuCount: 4,
      memoryBytes: 8 * GIB,
      diskBytes: 64 * GIB,
      storageRoot: "/vms/vm-1",
      powerState: "stopped",
      guestHealth: "unknown",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastStartedAt: null,
      provisioning: { state: "none", message: null, startedAt: null },
      memoryReserveBytes,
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updateVmMemoryReserve.mockResolvedValue(vmView(1.5 * GIB));
});

afterEach(() => {
  cleanup();
});

describe("VM memory reserve", () => {
  it("renders the current GiB value and saves the converted bytes", async () => {
    const onSaved = vi.fn();
    render(
      <VmOverview
        view={vmView()}
        supervisorAvailable={true}
        resources={null}
        onMemoryReserveSaved={onSaved}
      />,
    );

    expect(
      await screen.findByText("启动 Worker 时为该目标保留的内存；准入按可用内存减去保留量判断。"),
    ).toBeTruthy();
    const input = screen.getByLabelText("保留内存（GiB）") as HTMLInputElement;
    expect(input.value).toBe("2");

    fireEvent.change(input, { target: { value: "1.5" } });
    fireEvent.click(screen.getByRole("button", { name: "保存保留量" }));

    await waitFor(() =>
      expect(mocks.updateVmMemoryReserve).toHaveBeenCalledWith("vm-1", 1.5 * GIB),
    );
    expect(mocks.updateVmMemoryReserve.mock.calls[0]?.[1]).toBe(1610612736);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0]?.[0].vm.memoryReserveBytes).toBe(1.5 * GIB);
  });

  it("rejects invalid input before calling the endpoint", async () => {
    render(<VmOverview view={vmView()} supervisorAvailable={true} resources={null} />);
    const input = await screen.findByLabelText("保留内存（GiB）");

    fireEvent.change(input, { target: { value: "2048" } });
    fireEvent.click(screen.getByRole("button", { name: "保存保留量" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("0～1024");
    expect(mocks.updateVmMemoryReserve).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "0.0000000001" } });
    fireEvent.click(screen.getByRole("button", { name: "保存保留量" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("整数字节"));
    expect(mocks.updateVmMemoryReserve).not.toHaveBeenCalled();
  });
});
