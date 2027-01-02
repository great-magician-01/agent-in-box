// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapState, DesktopBridge } from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  startBootstrap: vi.fn(),
  retryBootstrap: vi.fn(),
  cancelBootstrap: vi.fn(),
  hostInspection: vi.fn(),
}));

vi.mock("./api", () => ({
  api: {
    bootstrap: mocks.bootstrap,
    startBootstrap: mocks.startBootstrap,
    retryBootstrap: mocks.retryBootstrap,
    cancelBootstrap: mocks.cancelBootstrap,
    hostInspection: mocks.hostInspection,
  },
}));

import { BootstrapMonitor } from "./BootstrapMonitor";
import { BOOTSTRAP_STATE_EVENT } from "./bootstrapEvents";

function bootstrapState(overrides: Partial<BootstrapState> = {}): BootstrapState {
  return {
    status: "not_started",
    stage: "not_started",
    conversationReady: false,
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

function bridgeWith(vmOverrides: Record<string, unknown> = {}): DesktopBridge {
  return {
    platform: "win32",
    vm: {
      status: vi.fn(async () => ({
        state: "unavailable",
        qemu: { state: "missing", path: null, version: null, message: null, managedRoot: null },
      })),
      installQemu: vi.fn(async () => ({ state: "running" })),
      restartSupervisor: vi.fn(async () => ({ state: "running" })),
      setQemuPath: vi.fn(),
      ...vmOverrides,
    },
  } as unknown as DesktopBridge;
}

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  mocks.bootstrap.mockResolvedValue(bootstrapState());
  mocks.startBootstrap.mockResolvedValue(
    bootstrapState({
      status: "running",
      stage: "checking_host",
      requiredAction: null,
      error: null,
    }),
  );
  mocks.retryBootstrap.mockResolvedValue(
    bootstrapState({ status: "running", stage: "checking_host" }),
  );
  mocks.hostInspection.mockResolvedValue({
    platform: "win32",
    checks: [],
  });
});

afterEach(() => {
  cleanup();
});

describe("BootstrapMonitor", () => {
  it("keeps environment steps visible without a model and offers independent prep from legacy model prompt", async () => {
    const initial = bootstrapState({
      status: "waiting_user_action",
      stage: "validating_model",
      requiredAction: "configure_model",
      error: { code: "model_not_configured", message: "尚未配置模型" },
    });
    mocks.bootstrap.mockResolvedValue(initial);

    render(<BootstrapMonitor bridge={null} />);
    await screen.findByRole("list", { name: "虚拟机自动准备进度" });

    expect(screen.queryByText("模型可用后才能初始化 Agent")).toBeNull();
    const prepButton = screen.getByRole("button", { name: "先准备执行环境" });
    fireEvent.click(prepButton);
    await waitFor(() => expect(mocks.startBootstrap).toHaveBeenCalledTimes(1));
  });

  it("does not claim model must finish before execution prep and never promises fixed times", async () => {
    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "running",
        stage: "provisioning_guest",
        conversationReady: false,
        progress: { message: "正在安装系统组件" },
      }),
    );
    render(<BootstrapMonitor bridge={null} />);
    await screen.findAllByText("正在安装系统组件");
    expect(screen.getByText(/对话模型尚未就绪，不影响这里的虚拟机准备/)).toBeTruthy();
    expect(screen.queryByText(/完成模型配置后即可开始对话/)).toBeNull();
    expect(document.body.textContent).not.toContain("5–20 分钟");
  });

  it("auto-installs QEMU only when missing and restarts supervisor when QEMU is already installed", async () => {
    const missingBridge = bridgeWith();
    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "waiting_user_action",
        stage: "preparing_runtime",
        requiredAction: "install_runtime",
        error: { code: "runtime_unavailable", message: "运行服务不可用" },
      }),
    );
    const first = render(<BootstrapMonitor bridge={missingBridge} />);
    await waitFor(() =>
      expect(missingBridge.vm.installQemu as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(mocks.retryBootstrap).toHaveBeenCalledTimes(1));
    expect(missingBridge.vm.restartSupervisor).not.toHaveBeenCalled();
    first.unmount();

    // Second scenario: QEMU present -> restart supervisor instead of re-downloading QEMU.
    cleanup();
    vi.clearAllMocks();
    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "waiting_user_action",
        stage: "preparing_runtime",
        requiredAction: "install_runtime",
        error: { code: "runtime_unavailable", message: "运行服务不可用" },
      }),
    );
    mocks.retryBootstrap.mockResolvedValue(
      bootstrapState({ status: "running", stage: "preparing_runtime" }),
    );
    const qemuPresent = bridgeWith({
      status: vi.fn(async () => ({ state: "stopped", qemu: { state: "managed" } })),
      restartSupervisor: vi.fn(async () => ({ state: "running" })),
    });
    render(<BootstrapMonitor bridge={qemuPresent} />);
    await waitFor(() =>
      expect(qemuPresent.vm.restartSupervisor as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(mocks.retryBootstrap).toHaveBeenCalledTimes(1));
    expect(qemuPresent.vm.installQemu).not.toHaveBeenCalled();
  });

  it("does not loop QEMU install when guest runtime assets are missing", async () => {
    const bridge = bridgeWith();
    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "waiting_user_action",
        stage: "preparing_runtime",
        requiredAction: "install_runtime",
        error: { code: "guest_runtime_unavailable", message: "初始化组件未打包" },
      }),
    );
    render(<BootstrapMonitor bridge={bridge} />);
    await screen.findAllByText("初始化组件未打包");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bridge.vm.installQemu).not.toHaveBeenCalled();
    expect(bridge.vm.restartSupervisor).not.toHaveBeenCalled();
  });

  it("appears when the VM page starts the bootstrap while the banner is mounted idle", async () => {
    render(<BootstrapMonitor bridge={null} showNotStarted={false} />);
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalled());
    expect(screen.queryByRole("list", { name: "虚拟机自动准备进度" })).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(BOOTSTRAP_STATE_EVENT, {
          detail: bootstrapState({
            status: "running",
            stage: "preparing_image",
            progress: { message: "正在下载系统镜像" },
          }),
        }),
      );
    });

    expect(await screen.findByRole("list", { name: "虚拟机自动准备进度" })).toBeTruthy();
    expect(screen.getAllByText("正在下载系统镜像").length).toBeGreaterThan(0);
  });

  it("shows real handshake self-check failure and retries from current step", async () => {
    mocks.bootstrap.mockResolvedValue(
      bootstrapState({
        status: "retryable_failed",
        stage: "verifying_execution",
        requiredAction: "retry",
        error: {
          code: "execution_verification_failed",
          message: "Worker RPC 握手未通过：connect ECONNREFUSED",
        },
      }),
    );
    render(<BootstrapMonitor bridge={null} />);
    await screen.findAllByText(/Worker RPC 握手未通过/);
    fireEvent.click(screen.getByRole("button", { name: "从此步骤继续" }));
    await waitFor(() => expect(mocks.startBootstrap).toHaveBeenCalledTimes(1));
  });
});
