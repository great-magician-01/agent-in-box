// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConversationRecord,
  CuaApprovalRecord,
  ProjectBindingView,
  ProjectDetail,
  RouterView,
  SshTerminalSession,
  TaskDetail,
  TaskTraceView,
  VmInstanceRecord,
  VmInstanceView,
} from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => ({
  vms: vi.fn(),
  openVmConsole: vi.fn(),
  openSshTerminal: vi.fn(),
  releaseVmLease: vi.fn(async () => ({ released: true })),
  startVm: vi.fn(),
  router: vi.fn(async (): Promise<RouterView | null> => null),
  worker: vi.fn(async () => null),
}));

vi.mock("./api", () => ({
  api: {
    vms: mocks.vms,
    openVmConsole: mocks.openVmConsole,
    openSshTerminal: mocks.openSshTerminal,
    releaseVmLease: mocks.releaseVmLease,
    startVm: mocks.startVm,
    router: mocks.router,
    routerTools: vi.fn(async () => []),
    routerToolCalls: vi.fn(async () => []),
    worker: mocks.worker,
  },
  ApiRequestError: class ApiRequestError extends Error {},
  subscribeTaskEvents: () => () => undefined,
}));

vi.mock("./WorkerPanel", () => ({
  WorkerPanel: () => <div data-testid="worker-panel-stub" />,
}));

vi.mock("./SshTerminal", () => ({
  SshTerminal: ({ session }: { session: SshTerminalSession }) => (
    <div data-testid="mock-ssh-terminal">{session.webSocketUrl}</div>
  ),
}));

import { executionTargetStatusLabel, executionTargetTypeLabel } from "./format";
import { SessionsPanel } from "./project-manager/SessionsPanel";
import { TraceTab } from "./task-board/TraceTab";
import { OverviewTab } from "./task-board/OverviewTab";
import { ObserverSidebar } from "./ObserverSidebar";

function vmRecord(overrides: Partial<VmInstanceRecord> = {}): VmInstanceRecord {
  return {
    id: "vm-local",
    name: "本地机",
    targetKind: "vm",
    imageId: "img-1",
    osFamily: "linux",
    cpuCount: 2,
    memoryBytes: 4 * 1024 ** 3,
    diskBytes: 40 * 1024 ** 3,
    storageRoot: "C:\\vms",
    powerState: "running",
    guestHealth: "healthy",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastStartedAt: null,
    provisioning: { state: "none", message: null, startedAt: null },
    ...overrides,
  };
}

function binding(vm: VmInstanceRecord, isPrimary: boolean): ProjectBindingView {
  return {
    binding: {
      id: "bind-" + vm.id,
      projectId: "p1",
      vmId: vm.id,
      guestWorkspacePath: "/workspace",
      isPrimary,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    vm,
    sharedProjects: [],
    sharedActiveTaskCount: 0,
    activeWorkers: [],
    queueDepth: 0,
  } as unknown as ProjectBindingView;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.router.mockResolvedValue(null);
  mocks.worker.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
});

describe("SSH labels and session target picker", () => {
  it("maps SSH power states to connection labels and type labels", () => {
    expect(executionTargetStatusLabel(vmRecord({ targetKind: "ssh", powerState: "running" }))).toBe(
      "已连接",
    );
    expect(
      executionTargetStatusLabel(vmRecord({ targetKind: "ssh", powerState: "starting" })),
    ).toBe("连接中");
    expect(executionTargetStatusLabel(vmRecord({ targetKind: "ssh", powerState: "stopped" }))).toBe(
      "未连接",
    );
    expect(executionTargetStatusLabel(vmRecord({ targetKind: "ssh", powerState: "error" }))).toBe(
      "连接异常",
    );
    expect(executionTargetTypeLabel(vmRecord({ targetKind: "ssh" }))).toBe("SSH 远程主机");
    expect(executionTargetTypeLabel(vmRecord({ targetKind: "vm", osFamily: "windows" }))).toBe(
      "Windows 虚拟机",
    );
  });

  it("lets each unstarted conversation choose an SSH binding and auto-connect on start", async () => {
    const local = vmRecord({
      id: "vm-local",
      name: "本地机",
      targetKind: "vm",
      powerState: "running",
    });
    const ssh = vmRecord({ id: "ssh-9", name: "远端机", targetKind: "ssh", powerState: "stopped" });
    const detail = {
      bindings: [binding(local, true), binding(ssh, false)],
      conversations: [],
    } as unknown as ProjectDetail;
    const conversation = {
      id: "conv-1",
      kind: "worker",
      projectId: "p1",
      title: "会话甲",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastMessageAt: null,
    } as unknown as ConversationRecord;
    detail.conversations = [conversation];

    const startConversationWorker = vi.fn(async () => undefined);
    render(
      <SessionsPanel
        detail={detail}
        archived={false}
        busy={false}
        sessionCount={1}
        sessionActionError={null}
        conversationBusy={false}
        startingConversationId={null}
        openConversationDialog={() => undefined}
        openConversation={() => undefined}
        startConversationWorker={startConversationWorker}
        conversationHasWorker={() => false}
        primaryBinding={detail.bindings[0] ?? null}
        primaryVmRunning={true}
        workers={[]}
        workersProjectId="p1"
        loadingWorkers={false}
        workersError={null}
        setWorkers={() => undefined}
        reloadWorkers={() => undefined}
        revision={0}
        onWorkerFocusApplied={() => undefined}
        focusRequest={null}
        handleFocusConversationApplied={() => undefined}
        onChanged={async () => undefined}
      />,
    );

    // Default is primary local VM: normal 启动 Worker, enabled.
    const defaultStart = screen.getByRole("button", { name: "启动 Worker" }) as HTMLButtonElement;
    expect(defaultStart.disabled).toBe(false);

    // Switch this conversation's target to the stopped SSH host.
    fireEvent.click(screen.getByLabelText("会话甲 执行目标"));
    const options = screen.getAllByRole("option");
    const sshOption = options.find((option) => option.textContent?.includes("远端机"));
    expect(sshOption).toBeTruthy();
    fireEvent.click(sshOption!);

    const sshStart = screen.getByRole("button", { name: "连接并启动 Worker" }) as HTMLButtonElement;
    expect(sshStart.disabled).toBe(false);
    expect(screen.getByText("SSH 主机 · 未连接（启动时自动连接）")).toBeTruthy();
    fireEvent.click(sshStart);
    expect(startConversationWorker).toHaveBeenCalledWith(conversation, "ssh-9");
  });
});

describe("workspace trace and approvals", () => {
  it("renders bash action command/result without screenshot dependencies", () => {
    const trace = {
      taskId: "t1",
      execution: null,
      screenshots: [],
      actions: [
        {
          id: "act-1",
          taskId: "t1",
          workerId: "w1",
          vmId: "ssh-9",
          leaseId: "l1",
          type: "bash",
          action: { kind: "workspace", tool: "bash", command: "uname -a", cwd: "/srv" },
          beforeScreenshotId: null,
          afterScreenshotId: null,
          sourceScreenshotId: null,
          display: { width: 0, height: 0, dpi: null, scaleFactor: null },
          executionAttempt: 1,
          status: "executed",
          result: {
            exitCode: 0,
            durationMs: 15,
            stdoutPreview: "Linux remote\n",
            stderrPreview: "",
          },
          errorCode: null,
          errorMessage: null,
          approvalId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          executedAt: "2026-01-01T00:00:00.020Z",
          durationMs: 20,
        },
      ],
      approvals: [],
      humanVerifications: [],
      nextOffset: null,
    } as unknown as TaskTraceView;

    const { container } = render(
      <TraceTab
        trace={trace}
        traceLoading={false}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => undefined}
      />,
    );
    expect(screen.getByText("远程命令")).toBeTruthy();
    expect(screen.getByText("uname -a")).toBeTruthy();
    expect(screen.getByText("Linux remote")).toBeTruthy();
    expect(screen.getByText(/退出码：/)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders write approval details and keeps approve action working", () => {
    const approval = {
      id: "ap-1",
      taskId: "t1",
      workerId: "w1",
      actionId: "act-1",
      executionAttempt: 1,
      actionType: "write",
      action: {
        kind: "workspace",
        tool: "write",
        path: "/srv/app.conf",
        sizeBytes: 12,
        preview: "hello remote",
      },
      contextSummary: "写入配置文件",
      status: "pending",
      requestedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:05:00.000Z",
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
    } as CuaApprovalRecord;
    const onApprove = vi.fn();
    render(
      <OverviewTab
        detail={
          {
            task: {
              id: "t1",
              status: "waiting_approval",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              attemptCount: 1,
              queuePosition: null,
              objective: "测试",
              projectId: "p1",
              result: null,
              errorMessage: null,
              latestSummary: null,
            },
            dependencies: [],
          } as unknown as TaskDetail
        }
        trace={null}
        traceLoading={false}
        projectName="项目"
        vmName="远端机"
        workerName="Worker"
        hasWorker={false}
        busy={false}
        pendingApproval={approval}
        pendingVerification={null}
        onProject={() => undefined}
        onOpenVmConsole={() => undefined}
        onOpenWorker={() => undefined}
        onOpenConversation={() => undefined}
        onSelectTask={() => undefined}
        onApprove={onApprove}
        onReject={() => undefined}
        onResolveHuman={() => undefined}
        onShowScreenshots={() => undefined}
        onAction={async (fn) => fn()}
      />,
    );
    expect(screen.getByText("写入远程文件")).toBeTruthy();
    expect(screen.getByText("/srv/app.conf")).toBeTruthy();
    expect(screen.getByText("hello remote")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看截图" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "批准操作" }));
    expect(onApprove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认批准" }));
    expect(onApprove).toHaveBeenCalledWith("ap-1");
  });
});

function sshObserverView(): VmInstanceView {
  return {
    vm: vmRecord({ id: "ssh-obs", name: "远端观察", targetKind: "ssh", powerState: "stopped" }),
    runtime: null,
    ssh: {
      targetId: "ssh-obs",
      profileId: "sp1",
      profileName: "观察档案",
      host: "10.1.2.3",
      port: 22,
      username: "ops",
      defaultWorkspacePath: "/home/ops",
      remoteRuntimeRoot: null,
      additionalAllowedRoots: [],
      maxToolCalls: 100,
      maxDurationMs: 60000,
      maxTransferBytes: 1024,
      desiredState: "disconnected",
      connectionPhase: "disconnected",
      progressMessage: null,
      lastError: null,
      workerRpcHealthy: false,
      remoteArch: "x86_64",
      libc: "glibc",
      shellPath: "/bin/bash",
      installedBundleSha256: null,
      lastConnectedAt: null,
      capabilities: {
        shellWorkspace: true,
        interactiveTerminal: true,
        computerUse: false,
        snapshots: false,
        suspend: false,
        powerOff: false,
        projectBackup: false,
      },
    },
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

function sshTerminalSession(): SshTerminalSession {
  return {
    vmId: "ssh-obs",
    webSocketUrl: "/api/v1/ssh/term/ticket-1",
    lease: { id: "lease-ssh", vmId: "ssh-obs" },
    viewOnly: false,
    ticketExpiresAt: "2026-01-01T00:01:00.000Z",
    protocol: "ssh",
  } as SshTerminalSession;
}

describe("ObserverSidebar SSH host", () => {
  it("never auto-opens VNC for SSH targets and opens terminal only after explicit confirm", async () => {
    const sshView = sshObserverView();

    mocks.vms.mockResolvedValue({
      items: [sshView],
      supervisor: { available: true, message: null },
    });
    mocks.openSshTerminal.mockResolvedValue(sshTerminalSession());

    render(
      <ObserverSidebar
        open
        tab="vm"
        workerId={null}
        preferredVmId="ssh-obs"
        revision={0}
        modal={false}
        onTabChange={() => undefined}
        onClose={() => undefined}
      />,
    );

    const takeoverButton = await screen.findByRole("button", { name: "接管远程终端" });
    expect(mocks.openVmConsole).not.toHaveBeenCalled();
    expect(mocks.openSshTerminal).not.toHaveBeenCalled();
    expect(screen.getByText(/ops@10\.1\.2\.3/)).toBeTruthy();

    fireEvent.click(takeoverButton);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("独占控制");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认接管并打开终端" }));

    await screen.findByTestId("mock-ssh-terminal");
    expect(mocks.openSshTerminal).toHaveBeenCalledWith("ssh-obs", { cols: 100, rows: 30 });
    expect(mocks.openVmConsole).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "释放终端" }));
    await waitFor(() => expect(mocks.releaseVmLease).toHaveBeenCalledWith("ssh-obs", "lease-ssh"));
  });

  it("shows a friendly model line in activity details and hides it without router context", async () => {
    mocks.vms.mockResolvedValue({ items: [], supervisor: { available: true, message: null } });
    const props = {
      open: true,
      tab: "activity" as const,
      workerId: null,
      preferredVmId: null,
      revision: 0,
      modal: false,
      onTabChange: () => undefined,
      onClose: () => undefined,
    };

    const first = render(<ObserverSidebar {...props} />);
    await screen.findByText("最近工具调用");
    expect(screen.queryByText(/模型：/)).toBeNull();
    first.unmount();

    mocks.router.mockResolvedValue({
      status: "idle",
      providerId: "gateway-a",
      modelId: "model-a1",
    } as unknown as RouterView);
    const second = render(<ObserverSidebar {...props} />);
    expect(await screen.findByText("模型：gateway-a / model-a1")).toBeTruthy();
    second.unmount();

    mocks.router.mockResolvedValue({
      status: "idle",
      providerId: null,
      modelId: null,
    } as unknown as RouterView);
    render(<ObserverSidebar {...props} />);
    expect(await screen.findByText("模型：未选择模型")).toBeTruthy();
  });

  it("keeps the takeover confirmation when clicked before the target-selection effects flush", async () => {
    const sshView = sshObserverView();

    mocks.vms.mockResolvedValue({
      items: [sshView],
      supervisor: { available: true, message: null },
    });

    render(
      <ObserverSidebar
        open
        tab="vm"
        workerId={null}
        preferredVmId="ssh-obs"
        revision={0}
        modal={false}
        onTabChange={() => undefined}
        onClose={() => undefined}
      />,
    );

    // Regression: a click that lands before the effects of the commit which
    // rendered the button have flushed must not be undone by those effects.
    // Clicking from a MutationObserver reproduces that ordering deterministically.
    await new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        const button = screen.queryByRole("button", { name: "接管远程终端" });
        if (!button) return;
        observer.disconnect();
        fireEvent.click(button);
        resolve();
      });
      observer.observe(document.body, { subtree: true, childList: true });
    });

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("独占控制");
  });
});
