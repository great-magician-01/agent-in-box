// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConversationRecord,
  ProjectBindingView,
  ProjectDetail,
  VmInstanceRecord,
  WorkerView,
} from "@agent-in-box/protocol";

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
    modelConfiguration: vi.fn(),
    workerMessages: vi.fn(),
    createWorker: vi.fn(),
    createProjectConversation: vi.fn(),
    workers: vi.fn(),
    startVm: vi.fn(),
    workerResume: vi.fn(),
    onChanged: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    modelConfiguration: mocks.modelConfiguration,
    workerMessages: mocks.workerMessages,
    createWorker: mocks.createWorker,
    createProjectConversation: mocks.createProjectConversation,
    workers: mocks.workers,
    startVm: mocks.startVm,
    workerResume: mocks.workerResume,
  },
  ApiRequestError: mocks.ApiRequestError,
  isApiTimeoutError: () => false,
}));

import { WorkerPanel } from "./WorkerPanel";
import { useProjectWorkers } from "./project-manager/useProjectWorkers";
import { SessionsPanel } from "./project-manager/SessionsPanel";
import { ConversationDialog } from "./project-manager/ProjectDialogs";
import { vmWorkerStartGate } from "./vm-provisioning-gate";

const GIB = 1024 ** 3;
const NOW = "2027-01-01T00:00:00.000Z";

function makeVm(overrides: Partial<VmInstanceRecord> = {}): VmInstanceRecord {
  return {
    id: "vm-1",
    name: "工作虚拟机",
    targetKind: "vm",
    imageId: "img-1",
    osFamily: "linux",
    edition: "desktop",
    cpuCount: 2,
    memoryBytes: 2 * GIB,
    diskBytes: 20 * GIB,
    storageRoot: "/vms/vm-1",
    powerState: "running",
    guestHealth: "healthy",
    createdAt: NOW,
    lastStartedAt: NOW,
    provisioning: { state: "ready", message: null, startedAt: NOW },
    memoryReserveBytes: 0,
    ...overrides,
  } as VmInstanceRecord;
}

function makeBinding(vm: VmInstanceRecord): ProjectBindingView {
  return {
    binding: {
      id: `b-${vm.id}`,
      projectId: "p1",
      vmId: vm.id,
      guestWorkspacePath: "/home/aib-worker/workspace",
      isPrimary: true,
      createdAt: NOW,
    },
    vm,
    sharedProjects: [],
    sharedActiveTaskCount: 0,
    activeWorkers: [],
    queueDepth: 0,
  } as unknown as ProjectBindingView;
}

const conversation: ConversationRecord = {
  id: "conv-1",
  projectId: "p1",
  kind: "project",
  title: "第一个会话",
  createdAt: NOW,
  lastMessageAt: NOW,
} as unknown as ConversationRecord;

function makeDetail(vm: VmInstanceRecord): ProjectDetail {
  return {
    project: {
      id: "p1",
      name: "测试项目",
      description: "",
      defaultVmBindingId: `b-${vm.id}`,
      workspaceConfig: { defaultGuestWorkspacePath: "/home/aib-worker/workspace" },
      agentConfig: { mcpEnabled: false },
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
    bindings: [makeBinding(vm)],
    conversations: [conversation],
    activities: [],
    artifacts: [],
    activeTaskCount: 0,
    activeWorkerCount: 0,
  } as unknown as ProjectDetail;
}

function workerPanelProps(detail: ProjectDetail, onChanged: () => void = mocks.onChanged) {
  return {
    project: detail,
    revision: 0,
    workers: [] as WorkerView[],
    workersProjectId: "p1" as string | null,
    loadingWorkers: false,
    workersError: null,
    setWorkers: vi.fn(),
    onReloadWorkers: vi.fn(),
    onChanged,
  };
}

function makeWorkerView(conversationId: string, vmId: string): WorkerView {
  return {
    worker: {
      id: "w-new",
      projectId: "p1",
      vmId,
      conversationId,
      status: "idle",
      archivedAt: null,
      providerId: null,
      modelId: null,
    },
    runtime: { connected: true },
  } as unknown as WorkerView;
}

const toastMock = {
  show: vi.fn(() => "t0"),
  success: vi.fn(() => "t1"),
  error: vi.fn(() => "t2"),
  info: vi.fn(() => "t3"),
  dismiss: vi.fn(),
};

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.modelConfiguration.mockResolvedValue({ providers: [], selection: {} });
  mocks.workerMessages.mockResolvedValue([]);
  mocks.workers.mockResolvedValue([]);
  mocks.createWorker.mockImplementation(async (body: { vmId: string }) =>
    makeWorkerView("conv-1", body.vmId),
  );
  mocks.createProjectConversation.mockResolvedValue({
    ...conversation,
    id: "conv-new",
  });
  mocks.startVm.mockImplementation(async (id: string) => makeVm({ id }));
  mocks.onChanged.mockResolvedValue(undefined);
  window.location.hash = "";
});

afterEach(() => {
  cleanup();
});

describe("vmWorkerStartGate pure rules", () => {
  it.each(["waiting", "installing"] as const)(
    "blocks local running VM with provisioning=%s and gives plain progress prompt",
    (state) => {
      const gate = vmWorkerStartGate(
        makeVm({ provisioning: { state, message: "正在安装 xfce4 软件包", startedAt: NOW } }),
      );
      expect(gate.blocked).toBe(true);
      expect(gate.kind).toBe("provisioning_in_progress");
      expect(gate.reason).toContain("正在自动安装系统与 Agent");
      expect(gate.reason).toContain("就绪");
      expect(gate.optionSuffix).toBe("（初始化中）");
    },
  );

  it("blocks failed provisioning with recovery action and collapses verbose multi-line logs", () => {
    const longLog = `安装 Pi 失败\n${"stack line ".repeat(60)}`;
    const gate = vmWorkerStartGate(
      makeVm({ provisioning: { state: "failed", message: longLog, startedAt: NOW } }),
    );
    expect(gate.blocked).toBe(true);
    expect(gate.kind).toBe("provisioning_failed");
    expect(gate.reason).toContain("重试初始化");
    expect(gate.reason).toContain("不会新建虚拟机");
    expect(gate.reason).not.toContain("\n");
    expect(gate.reason?.length).toBeLessThan(420);
  });

  it("keeps legacy machines, provisioning=none and ready guests startable", () => {
    const legacyMissing = makeVm() as unknown as Record<string, unknown>;
    delete legacyMissing.provisioning;

    for (const vm of [
      makeVm({ provisioning: { state: "none", message: null, startedAt: null } }),
      makeVm({ provisioning: { state: "ready", message: null, startedAt: NOW } }),
      legacyMissing,
    ]) {
      const gate = vmWorkerStartGate(vm as unknown as VmInstanceRecord);
      expect(gate.blocked).toBe(false);
      expect(gate.kind).toBe("ok");
      expect(gate.optionSuffix).toBe("");
    }
  });

  it("never applies local power/provisioning blocks to SSH targets", () => {
    for (const vm of [
      makeVm({
        targetKind: "ssh",
        powerState: "stopped",
        provisioning: { state: "installing", message: null, startedAt: null },
      }),
      makeVm({
        targetKind: "ssh",
        powerState: "running",
        provisioning: { state: "failed", message: "x", startedAt: NOW },
      }),
    ]) {
      expect(vmWorkerStartGate(vm).blocked).toBe(false);
    }
  });

  it("flags stopped local VMs as not_running without provisioning option suffix", () => {
    const gate = vmWorkerStartGate(
      makeVm({
        powerState: "stopped",
        provisioning: { state: "none", message: null, startedAt: null },
      }),
    );
    expect(gate.kind).toBe("not_running");
    expect(gate.blocked).toBe(true);
    expect(gate.optionSuffix).toBe("");
  });
});

describe("WorkerPanel local provisioning start interception", () => {
  it("disables start while local running VM is installing and refreshes status on demand", async () => {
    const onChanged = vi.fn(async () => undefined);
    const props = workerPanelProps(
      makeDetail(
        makeVm({
          provisioning: { state: "installing", message: "正在安装桌面", startedAt: NOW },
        }),
      ),
      onChanged,
    );
    render(<WorkerPanel {...props} />);

    await waitFor(() => expect(props.onReloadWorkers).toBeDefined());
    const buttons = screen.getAllByRole("button", { name: "启动 Worker" }) as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(mocks.createWorker).not.toHaveBeenCalled();
    expect(screen.getAllByText(/正在自动安装系统与 Agent/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(props.onReloadWorkers).toHaveBeenCalled();
  });

  it("blocks failed provisioning with plain recovery button, never calls createWorker on retry, and enables start after ready", async () => {
    const failedDetail = makeDetail(
      makeVm({
        provisioning: {
          state: "failed",
          message: "安装 Worker Runtime 失败：npm registry timeout",
          startedAt: NOW,
        },
      }),
    );
    const onChanged = vi.fn(async () => undefined);
    const { rerender } = render(<WorkerPanel {...workerPanelProps(failedDetail, onChanged)} />);

    const startButtons = screen.getAllByRole("button", {
      name: "启动 Worker",
    }) as HTMLButtonElement[];
    for (const button of startButtons) expect(button.disabled).toBe(true);
    expect(screen.getAllByText(/系统初始化失败，暂时不能启动 Worker/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/npm registry timeout/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "重试初始化" }));
    await waitFor(() => expect(mocks.startVm).toHaveBeenCalledWith("vm-1", { timeoutMs: 60_000 }));
    await waitFor(() => expect(screen.getByText(/已在这台虚拟机上重新开始初始化/)).toBeTruthy());
    expect(onChanged).toHaveBeenCalled();
    expect(mocks.createWorker).not.toHaveBeenCalled();

    // Once parent refresh reports ready, normal start works again without touching model params.
    rerender(
      <WorkerPanel
        {...workerPanelProps(
          makeDetail(makeVm({ provisioning: { state: "ready", message: null, startedAt: NOW } })),
          onChanged,
        )}
      />,
    );
    const enabledStart = screen
      .getAllByRole("button", { name: "启动 Worker" })
      .find((button) => !(button as HTMLButtonElement).disabled) as HTMLButtonElement;
    expect(enabledStart).toBeTruthy();
    fireEvent.click(enabledStart);
    await waitFor(() => expect(mocks.createWorker).toHaveBeenCalledTimes(1));
    const body = mocks.createWorker.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({ projectId: "p1", vmId: "vm-1" });
    expect(body).not.toHaveProperty("providerId");
    expect(body).not.toHaveProperty("model");
  });

  it("intercepts the missing-conversation callout start path too", async () => {
    render(
      <WorkerPanel
        {...workerPanelProps(
          makeDetail(
            makeVm({
              provisioning: {
                state: "waiting",
                message: "等待虚拟机连接初始化服务",
                startedAt: NOW,
              },
            }),
          ),
        )}
        focusConversationId="conv-1"
      />,
    );
    await screen.findByText("会话「第一个会话」还没有 Worker");
    const startButtons = screen.getAllByRole("button", {
      name: "启动 Worker",
    }) as HTMLButtonElement[];
    expect(startButtons.length).toBeGreaterThanOrEqual(2);
    for (const button of startButtons) expect(button.disabled).toBe(true);
    fireEvent.click(startButtons[0]!);
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("keeps legacy (missing provisioning) and provisioning=none local VMs startable", async () => {
    const plainVm = makeVm({
      provisioning: { state: "none", message: null, startedAt: null },
    });
    const { rerender } = render(<WorkerPanel {...workerPanelProps(makeDetail(plainVm))} />);
    fireEvent.click(await screen.findByRole("button", { name: "启动 Worker" }));
    await waitFor(() => expect(mocks.createWorker).toHaveBeenCalledTimes(1));

    mocks.createWorker.mockClear();
    const legacyRecord = makeVm() as unknown as Record<string, unknown>;
    delete legacyRecord.provisioning;
    rerender(
      <WorkerPanel
        {...workerPanelProps(makeDetail(legacyRecord as unknown as VmInstanceRecord))}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "启动 Worker" }));
    await waitFor(() => expect(mocks.createWorker).toHaveBeenCalledTimes(1));
  });

  it("keeps SSH auto-connect start behavior untouched even with non-ready provisioning", async () => {
    const sshVm = makeVm({
      id: "ssh-1",
      name: "远程机",
      targetKind: "ssh",
      powerState: "stopped",
      provisioning: { state: "installing", message: null, startedAt: NOW },
    });
    mocks.createWorker.mockResolvedValueOnce(makeWorkerView("conv-1", "ssh-1"));
    render(<WorkerPanel {...workerPanelProps(makeDetail(sshVm))} />);

    const startButton = await screen.findByRole("button", { name: "连接并启动 Worker" });
    expect((startButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(startButton);
    await waitFor(() =>
      expect(mocks.createWorker).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "p1", vmId: "ssh-1" }),
      ),
    );
  });
});

describe("useProjectWorkers provisioning gate and recovery", () => {
  function hookInput(detail: ProjectDetail) {
    return {
      detail,
      selectedTab: "sessions" as const,
      revision: 0,
      busy: false,
      focusConversationId: null,
      onSelectTab: vi.fn(),
      onConversationFocusApplied: undefined,
      onChanged: mocks.onChanged,
      toast: toastMock,
    };
  }

  it.each(["waiting", "installing", "failed"] as const)(
    "startConversationWorker blocks running local VM with provisioning=%s without calling createWorker",
    async (state) => {
      const detail = makeDetail(
        makeVm({
          provisioning: {
            state,
            message: state === "failed" ? "apt 安装失败" : "正在安装 Agent",
            startedAt: NOW,
          },
        }),
      );
      const { result } = renderHook(() => useProjectWorkers(hookInput(detail)));

      await act(async () => {
        await result.current.startConversationWorker(conversation, "vm-1");
      });

      expect(mocks.createWorker).not.toHaveBeenCalled();
      expect(result.current.sessionActionError).toContain("虚拟机");
      expect(result.current.sessionActionError).not.toBe("");

      if (state === "failed") {
        await act(async () => {
          await result.current.retryVmProvisioning("vm-1");
        });
        expect(mocks.startVm).toHaveBeenCalledWith("vm-1", { timeoutMs: 60_000 });
        expect(mocks.onChanged).toHaveBeenCalled();
        expect(toastMock.info).toHaveBeenCalledWith(
          "已重新开始系统初始化",
          expect.objectContaining({ description: expect.stringContaining("不会新建虚拟机") }),
        );
      }
    },
  );

  it("createConversation skips Worker auto-start on failed provisioning and explains recovery instead of error toast", async () => {
    const detail = makeDetail(
      makeVm({
        provisioning: { state: "failed", message: "sha256 mismatch", startedAt: NOW },
      }),
    );
    const { result } = renderHook(() => useProjectWorkers(hookInput(detail)));

    await act(async () => {
      await result.current.createConversation({
        preventDefault: () => undefined,
      } as unknown as React.FormEvent);
    });

    expect(mocks.createProjectConversation).toHaveBeenCalledTimes(1);
    expect(mocks.createWorker).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock.info).toHaveBeenCalledWith(
      expect.stringContaining("会话已创建"),
      expect.objectContaining({ description: expect.stringContaining("重试初始化") }),
    );
    expect(result.current.sessionActionError).toContain("重试初始化");
    expect(result.current.conversationDialogOpen).toBe(false);
  });

  it("createConversation still auto-starts Worker on legacy provisioning=none / missing provisioning VMs", async () => {
    const legacy = makeVm({
      provisioning: { state: "none", message: null, startedAt: null },
    });
    mocks.workers.mockResolvedValue([]);
    mocks.createWorker.mockResolvedValueOnce(makeWorkerView("conv-new", "vm-1"));
    const { result } = renderHook(() => useProjectWorkers(hookInput(makeDetail(legacy))));

    await act(async () => {
      await result.current.createConversation({
        preventDefault: () => undefined,
      } as unknown as React.FormEvent);
    });

    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(toastMock.success).toHaveBeenCalledWith("会话已创建，Worker 已启动", expect.anything());
  });

  it("startConversationWorker keeps SSH auto-connect behavior even when VM power is stopped", async () => {
    const sshVm = makeVm({
      id: "ssh-vm-2",
      name: "SSH 机",
      targetKind: "ssh",
      powerState: "stopped",
      provisioning: { state: "installing", message: null, startedAt: NOW },
    });
    const detail = makeDetail(sshVm);
    const { result } = renderHook(() => useProjectWorkers(hookInput(detail)));

    await act(async () => {
      await result.current.startConversationWorker(conversation, "ssh-vm-2");
    });
    expect(mocks.createWorker).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: "ssh-vm-2", conversationId: "conv-1" }),
    );
  });
});

describe("SessionsPanel rows and ConversationDialog entry hints", () => {
  function sessionsPanelProps(detail: ProjectDetail) {
    return {
      detail,
      archived: false,
      busy: false,
      sessionCount: detail.conversations.length,
      sessionActionError: null,
      conversationBusy: false,
      startingConversationId: null,
      openConversationDialog: vi.fn(),
      openConversation: vi.fn(),
      startConversationWorker: vi.fn(async () => undefined),
      conversationHasWorker: () => false,
      primaryBinding: detail.bindings[0] ?? null,
      workers: [] as WorkerView[],
      workersProjectId: "p1",
      loadingWorkers: false,
      workersError: null,
      setWorkers: vi.fn(),
      reloadWorkers: vi.fn(),
      revision: 0,
      onWorkerFocusApplied: vi.fn(),
      focusRequest: null,
      handleFocusConversationApplied: vi.fn(),
      onChanged: vi.fn(async () => undefined),
    };
  }

  it("disables session row start for installing local VM with plain hint and refresh button", () => {
    const detail = makeDetail(
      makeVm({ provisioning: { state: "installing", message: "装包中", startedAt: NOW } }),
    );
    const props = sessionsPanelProps(detail);
    render(<SessionsPanel {...props} />);

    const row = document.getElementById("conversation-conv-1")!;
    const startButton = within(row).getByRole("button", {
      name: "启动 Worker",
    }) as HTMLButtonElement;
    expect(startButton.disabled).toBe(true);
    expect(within(row).getByText(/初始化中，就绪后再启动/).textContent).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "刷新状态" }));
    expect(props.onChanged).toHaveBeenCalled();
    expect(props.startConversationWorker).not.toHaveBeenCalled();
  });

  it("session row failed state offers 重试初始化 on that VM and never calls startConversationWorker", () => {
    const detail = makeDetail(
      makeVm({ provisioning: { state: "failed", message: "apt 失败", startedAt: NOW } }),
    );
    const props = sessionsPanelProps(detail);
    const retrySpy = vi.fn(async () => true);
    render(<SessionsPanel {...props} onRetryVmProvisioning={retrySpy} />);

    const row = document.getElementById("conversation-conv-1")!;
    expect(
      (within(row).getByRole("button", { name: "启动 Worker" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(within(row).getByRole("button", { name: "重试初始化" }));
    expect(retrySpy).toHaveBeenCalledWith("vm-1");
    expect(props.startConversationWorker).not.toHaveBeenCalled();
  });

  it("session row stays compatible with legacy VMs without provisioning and SSH stopped hosts", () => {
    const legacyRecord = makeVm({ targetKind: "vm" }) as unknown as Record<string, unknown>;
    delete legacyRecord.provisioning;
    const detail = makeDetail(legacyRecord as unknown as VmInstanceRecord);
    const props = sessionsPanelProps(detail);
    const { unmount } = render(<SessionsPanel {...props} />);

    const legacyRow = document.getElementById("conversation-conv-1")!;
    fireEvent.click(within(legacyRow).getByRole("button", { name: "启动 Worker" }));
    expect(props.startConversationWorker).toHaveBeenCalledWith(conversation, "vm-1");
    unmount();

    const sshDetail = makeDetail(
      makeVm({ id: "ssh-row", targetKind: "ssh", powerState: "stopped" }),
    );
    const sshProps = sessionsPanelProps(sshDetail);
    render(<SessionsPanel {...sshProps} />);
    const sshRow = document.getElementById("conversation-conv-1")!;
    fireEvent.click(
      within(sshRow).getByRole("button", { name: "连接并启动 Worker" }) as HTMLButtonElement,
    );
    expect(sshProps.startConversationWorker).toHaveBeenCalledWith(conversation, "ssh-row");
  });

  it("ConversationDialog explains that conversations are created without auto Worker start when provisioning incomplete", async () => {
    const dialogRef = { current: null };
    const { rerender } = render(
      <ConversationDialog
        detail={makeDetail(
          makeVm({ provisioning: { state: "failed", message: "x", startedAt: NOW } }),
        )}
        conversationDialogRef={dialogRef}
        conversationDialogError={null}
        newConversationTitle=""
        setNewConversationTitle={() => undefined}
        newConversationVmId="vm-1"
        setNewConversationVmId={() => undefined}
        conversationBusy={false}
        closeConversationDialog={() => undefined}
        createConversation={async () => undefined}
      />,
    );
    expect(screen.getByText(/本次只创建会话，不会自动启动 Worker/)).toBeTruthy();
    const trigger = document.getElementById("new-conversation-vm") as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    fireEvent.click(trigger);
    expect(screen.getAllByRole("option").some((o) => o.textContent?.includes("初始化失败"))).toBe(
      true,
    );
    fireEvent.keyDown(document, { key: "Escape" });

    rerender(
      <ConversationDialog
        detail={makeDetail(
          makeVm({ provisioning: { state: "none", message: null, startedAt: null } }),
        )}
        conversationDialogRef={dialogRef}
        conversationDialogError={null}
        newConversationTitle=""
        setNewConversationTitle={() => undefined}
        newConversationVmId="vm-1"
        setNewConversationVmId={() => undefined}
        conversationBusy={false}
        closeConversationDialog={() => undefined}
        createConversation={async () => undefined}
      />,
    );
    expect(screen.queryByText(/本次只创建会话/)).toBeNull();
  });
});
