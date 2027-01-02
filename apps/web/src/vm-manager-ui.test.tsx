// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BootstrapState,
  ResourceReport,
  TaskStreamState,
  VmListResponse,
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
    images: vi.fn(),
    vms: vi.fn(),
    resources: vi.fn(),
    bootstrap: vi.fn(),
    startBootstrap: vi.fn(),
    subscribeImageEvents: vi.fn(() => () => undefined),
    subscribeTaskEvents: vi.fn(() => () => undefined),
  };
});

vi.mock("./api", () => ({
  ApiRequestError: mocks.ApiRequestError,
  api: {
    images: mocks.images,
    vms: mocks.vms,
    resources: mocks.resources,
    bootstrap: mocks.bootstrap,
    startBootstrap: mocks.startBootstrap,
  },
  subscribeImageEvents: mocks.subscribeImageEvents,
  subscribeTaskEvents: mocks.subscribeTaskEvents,
}));

import { VmManager } from "./VmManager";
import { CreateMenu } from "./vm-manager/CreateMenu";
import { QUICK_PREPARE_LABEL, type QuickStartState } from "./vm-manager/types";
import { VmListPane } from "./vm-manager/VmListPane";
import { VmPrimaryAction } from "./vm-manager/VmPrimaryAction";
import { VmQuickStartBanner, VmResourceBar } from "./vm-manager/VmStatusBanners";

const GIB = 1024 ** 3;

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

function resourcesReport(overrides: Partial<ResourceReport> = {}): ResourceReport {
  return {
    capturedAt: "2027-01-01T00:00:00.000Z",
    totalMemoryBytes: 30 * GIB,
    freeMemoryBytes: 8 * GIB,
    hostReserveBytes: 0,
    softMemoryBudgetBytes: 30 * GIB,
    effectiveBudgetBytes: 30 * GIB,
    allocatedMemoryBytes: 0,
    remainingBudgetBytes: 30 * GIB,
    pressure: "ok",
    runningVmCount: 0,
    suspendedVmCount: 0,
    totalVmCount: 0,
    waitingResourceTaskCount: 0,
    waitingVmTaskCount: 0,
    queuedTaskCount: 0,
    blockedAutoStarts: [],
    autoStartPolicy: "manual",
    idleSuspendEnabled: true,
    idleSuspendTimeoutMs: 10 * 60_000,
    allocations: [],
    ...overrides,
  } as ResourceReport;
}

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has no layout scroll; VmDetailBody resets its scroll position on mount.
  Element.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
});

describe("VmPrimaryAction recommended prepare", () => {
  const baseProps: ComponentProps<typeof VmPrimaryAction> = {
    selectedView: null,
    selectedPower: null,
    selectedBusy: undefined,
    supervisorAvailable: true,
    createBusy: false,
    openManualCreate: vi.fn(),
    showConsole: vi.fn(),
    resumeVm: vi.fn(),
    startVm: vi.fn(),
    stopVm: vi.fn(),
  };

  it("becomes 一键准备默认工作环境 when nothing is selected and there are no local VMs", () => {
    const triggerQuickPrepare = vi.fn();
    render(
      <VmPrimaryAction
        {...baseProps}
        preferQuickPrepare
        triggerQuickPrepare={triggerQuickPrepare}
      />,
    );
    const button = screen.getByRole("button", { name: QUICK_PREPARE_LABEL });
    expect(button.className).toContain("primary");
    expect(screen.queryByRole("button", { name: "新建虚拟机" })).toBeNull();
    fireEvent.click(button);
    expect(triggerQuickPrepare).toHaveBeenCalledTimes(1);
  });

  it("stays 新建虚拟机 otherwise", () => {
    const openManualCreate = vi.fn();
    render(<VmPrimaryAction {...baseProps} openManualCreate={openManualCreate} />);
    const button = screen.getByRole("button", { name: "新建虚拟机" });
    expect(screen.queryByRole("button", { name: QUICK_PREPARE_LABEL })).toBeNull();
    fireEvent.click(button);
    expect(openManualCreate).toHaveBeenCalledTimes(1);
  });

  it("explains why the recommended prepare is disabled", () => {
    render(
      <VmPrimaryAction
        {...baseProps}
        preferQuickPrepare
        quickPrepareDisabledReason="默认工作环境已就绪"
      />,
    );
    const button = screen.getByRole("button", {
      name: QUICK_PREPARE_LABEL,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("默认工作环境已就绪");
  });
});

describe("VmListPane empty state and copy", () => {
  function renderPane(overrides: Partial<ComponentProps<typeof VmListPane>> = {}) {
    const props: ComponentProps<typeof VmListPane> = {
      items: [],
      vms: { items: [], supervisor: { available: true, message: null } } as VmListResponse,
      vmsLoading: false,
      vmsError: null,
      supervisorAvailable: true,
      taskStreamState: "live" as TaskStreamState,
      autoRefresh: false,
      selectedVmId: "",
      retryVms: vi.fn(async () => undefined),
      openManualCreate: vi.fn(),
      triggerQuickPrepare: vi.fn(),
      quickPrepareDisabledReason: null,
      quickPrepareBusy: false,
      selectVm: vi.fn(),
      onAddSsh: vi.fn(),
      ...overrides,
    };
    return { props, ...render(<VmListPane {...props} />) };
  }

  it("offers 一键准备默认工作环境 plus 自定义创建 and 添加 SSH 远程主机", () => {
    const { props } = renderPane();
    const quick = screen.getByRole("button", { name: QUICK_PREPARE_LABEL });
    expect(quick.className).toContain("primary");
    expect(screen.queryByRole("button", { name: "一键创建" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建虚拟机" })).toBeNull();

    const manual = screen.getByRole("button", { name: "自定义创建" });
    expect(manual.className).toContain("secondary");
    const ssh = screen.getByRole("button", { name: "添加 SSH 远程主机" });
    expect(ssh.className).toContain("secondary");

    fireEvent.click(quick);
    fireEvent.click(manual);
    fireEvent.click(ssh);
    expect(props.triggerQuickPrepare).toHaveBeenCalledTimes(1);
    expect(props.openManualCreate).toHaveBeenCalledTimes(1);
    expect(props.onAddSsh).toHaveBeenCalledTimes(1);
  });

  it("matches the create dialog default instead of claiming a stopped VM", () => {
    renderPane();
    expect(screen.getByText("创建后可随时启动；「创建并启动」会立即开始初始化。")).toBeTruthy();
    expect(screen.queryByText(/创建后不会自动启动/)).toBeNull();
  });

  it("disables the recommended prepare with a visible reason", () => {
    renderPane({ quickPrepareDisabledReason: "默认工作环境正在准备中，请在上方查看进度" });
    const quick = screen.getByRole("button", { name: QUICK_PREPARE_LABEL }) as HTMLButtonElement;
    expect(quick.disabled).toBe(true);
    expect(quick.title).toBe("默认工作环境正在准备中，请在上方查看进度");
  });
});

describe("VmResourceBar copy and link", () => {
  it("renders zero memory as 0 and links the policy hint to 运行环境", () => {
    render(
      <VmResourceBar
        resources={resourcesReport({ allocatedMemoryBytes: 0, freeMemoryBytes: 0 })}
        resourcesError={null}
        retryResources={vi.fn(async () => undefined)}
      />,
    );
    const bar = screen.getByRole("status", { name: "资源调度摘要" });
    expect(bar.textContent).toContain("内存预算 0 / 30 GiB");
    expect(bar.textContent).toContain("宿主可用 0");
    expect(bar.textContent).not.toContain("0 B");
    expect(bar.textContent).not.toContain("资源策略");

    const link = screen.getByRole("link", { name: "设置 → 运行环境" });
    expect(link.getAttribute("href")).toBe("#/settings/runtime");
  });
});

describe("VmQuickStartBanner cancel", () => {
  function renderBanner(quickStart: QuickStartState, overrides: Record<string, unknown> = {}) {
    const props = {
      quickStart,
      quickVm: null,
      quickConsoleAllowed: false,
      supervisorAvailable: true,
      retryQuickStart: vi.fn(),
      cancelQuickStart: vi.fn(),
      quickCancelBusy: false,
      showConsole: vi.fn(),
      ...overrides,
    };
    return { props, ...render(<VmQuickStartBanner {...props} />) };
  }

  it("offers 取消准备 while a stage is running", () => {
    const { props } = renderBanner({
      stage: "image",
      message: "正在下载并校验 Ubuntu 官方系统镜像…",
      vmId: null,
      edition: "server",
    });
    fireEvent.click(screen.getByRole("button", { name: "取消准备" }));
    expect(props.cancelQuickStart).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "重试创建" })).toBeNull();
  });

  it("keeps 重试初始化 for a failure that already has a VM", () => {
    const { props } = renderBanner({
      stage: "failed",
      message: "已取消等待初始化；虚拟机已保留，可点击「重试初始化」继续完成初始化。",
      vmId: "srv-1",
      edition: "server",
    });
    expect(screen.queryByRole("button", { name: "取消准备" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试初始化" }));
    expect(props.retryQuickStart).toHaveBeenCalledTimes(1);
  });
});

describe("CreateMenu disabled reason", () => {
  it("shows the reason in place of the description while disabled", () => {
    render(
      <CreateMenu
        items={[
          {
            id: "quick",
            label: QUICK_PREPARE_LABEL,
            description: "自动下载镜像、创建、启动并初始化默认工作环境",
            disabled: true,
            disabledReason: "默认工作环境正在准备中，请在上方查看进度",
            onSelect: vi.fn(),
          },
          {
            id: "manual",
            label: "自定义创建",
            description: "选择版本、名称与资源分配",
            onSelect: vi.fn(),
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /创建虚拟机/ }));
    const quick = screen.getByRole("menuitem", { name: /一键准备默认工作环境/ });
    expect((quick as HTMLButtonElement).disabled).toBe(true);
    expect(quick.textContent).toContain("默认工作环境正在准备中，请在上方查看进度");
    expect(quick.textContent).not.toContain("自动下载镜像");
    const manual = screen.getByRole("menuitem", { name: /自定义创建/ });
    expect((manual as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("VmManager recommended prepare integration", () => {
  it("keeps one primary prepare action in the empty state and starts the bootstrap", async () => {
    mocks.images.mockResolvedValue({ source: "test", allowedHosts: [], items: [] });
    mocks.vms.mockResolvedValue({
      items: [],
      supervisor: { available: true, message: null },
    });
    mocks.resources.mockResolvedValue(resourcesReport());
    mocks.bootstrap.mockResolvedValue(bootstrapState());
    mocks.startBootstrap.mockResolvedValue(
      bootstrapState({ status: "running", stage: "checking_host" }),
    );

    render(<VmManager host={null} hostReserveBytes={0} />);

    await screen.findByText("还没有虚拟机");
    const primaries = screen.getAllByRole("button", { name: QUICK_PREPARE_LABEL });
    expect(primaries.length).toBe(1);
    expect(screen.queryByRole("button", { name: "新建虚拟机" })).toBeNull();
    expect(screen.getByRole("button", { name: "自定义创建" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "添加 SSH 远程主机" })).toBeTruthy();

    fireEvent.click(primaries[0]!);
    await waitFor(() => expect(mocks.startBootstrap).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const buttons = screen.getAllByRole("button", { name: QUICK_PREPARE_LABEL });
      expect(buttons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: /创建虚拟机/ }));
    const quickItem = await screen.findByRole("menuitem", { name: /一键准备默认工作环境/ });
    expect((quickItem as HTMLButtonElement).disabled).toBe(true);
    expect(quickItem.textContent).toContain("默认工作环境正在准备中，请在上方查看进度");
    expect(screen.getByRole("menuitem", { name: /从镜像创建/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /一键准备 Linux 服务器版/ })).toBeTruthy();
  });
});
