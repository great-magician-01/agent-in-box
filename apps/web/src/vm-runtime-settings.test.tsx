// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, VmRuntimeStatus } from "@agent-in-box/protocol";

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("./ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui")>();
  return {
    ...actual,
    useToast: () => ({
      show: vi.fn(),
      success: toastMocks.success,
      error: toastMocks.error,
      info: vi.fn(),
      dismiss: vi.fn(),
    }),
  };
});

import { VmRuntimeSettings } from "./VmRuntimeSettings";

function status(state: VmRuntimeStatus["state"], qemuState = "managed"): VmRuntimeStatus {
  return {
    state,
    pid: state === "running" ? 123 : null,
    message: state === "running" ? "在线" : "QEMU 尚未安装或路径无效；请先安装/选择 QEMU",
    lastError: null,
    qemu: {
      state: qemuState as VmRuntimeStatus["qemu"]["state"],
      path: null,
      version: null,
      message: null,
      managedRoot: null,
    },
  };
}

function bridgeWith(platform: string, vmOverrides: Record<string, unknown> = {}): DesktopBridge {
  return {
    platform,
    vm: {
      status: vi.fn(async () => status("running")),
      installQemu: vi.fn(async () => status("running")),
      setQemuPath: vi.fn(async () => status("running")),
      restartSupervisor: vi.fn(async () => status("running")),
      ...vmOverrides,
    },
  } as unknown as DesktopBridge;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("VmRuntimeSettings truthful runtime feedback", () => {
  it("does not toast success when restartSupervisor returns non-running status", async () => {
    const bridge = bridgeWith("win32", {
      restartSupervisor: vi.fn(async () => status("unavailable", "missing")),
    });
    render(<VmRuntimeSettings bridge={bridge} host={null} />);

    const restartButton = await screen.findByRole("button", { name: "重启" });
    fireEvent.click(restartButton);

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledTimes(1));
    expect(toastMocks.success).not.toHaveBeenCalled();
    expect(await screen.findByText(/QEMU 尚未安装或路径无效/)).toBeTruthy();
  });

  it("toasts success only when supervisor actually reaches running state", async () => {
    const bridge = bridgeWith("win32", {
      restartSupervisor: vi.fn(async () => status("running")),
    });
    render(<VmRuntimeSettings bridge={bridge} host={null} />);

    fireEvent.click(await screen.findByRole("button", { name: "重启" }));
    await waitFor(() => expect(toastMocks.success).toHaveBeenCalledTimes(1));
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("labels basic host check honestly and gives Linux-specific QEMU hints on Linux", async () => {
    const host = {
      ready: true,
      checks: [],
      totalMemoryBytes: 16 * 1024 ** 3,
      freeMemoryBytes: 8 * 1024 ** 3,
    } as never;
    const linuxBridge = bridgeWith("linux");
    vi.mocked(linuxBridge.vm.status).mockResolvedValue(status("running", "system"));
    render(<VmRuntimeSettings bridge={linuxBridge} host={host} />);
    await screen.findByText("电脑基础运行条件检查通过");
    expect(screen.getByText(/系统包管理器安装 QEMU/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "尝试自动下载并安装" })).toBeTruthy();
  });
});
