// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import type {
  ConversationRecord,
  ProjectBindingView,
  ProjectDetail,
  SshProfileView,
  SshProfileTestResult,
  SshTargetInfo,
  VmInstanceRecord,
  VmInstanceView,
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
  const fnNames = [
    "listSshProfiles",
    "listSshHostKeys",
    "vms",
    "createSshProfile",
    "updateSshProfile",
    "deleteSshProfile",
    "testSshProfile",
    "confirmSshHostKey",
    "deleteSshHostKey",
    "createSshTarget",
    "ensureSshTarget",
    "openSshTerminal",
    "connectSshTarget",
    "getSshTarget",
    "disconnectSshTarget",
    "checkSshTargetWorkspace",
    "rebindSshTarget",
    "updateSshTarget",
    "vm",
    "startVm",
    "stopVm",
    "projects",
    "project",
    "bindProjectVm",
    "createWorker",
    "workers",
    "createProjectConversation",
  ] as const;
  const api: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const name of fnNames) api[name] = vi.fn();
  return {
    ApiRequestError: MockApiRequestError,
    api,
    toastInfo: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: mocks.api,
  ApiRequestError: mocks.ApiRequestError,
  isApiTimeoutError: (err: unknown) =>
    mocks.api["testSshProfile"] !== null && (err as { code?: string } | null)?.code === "timeout",
}));

vi.mock("./WorkerPanel", () => ({
  WorkerPanel: () => <div data-testid="worker-panel-stub" />,
}));

vi.mock("./SshTerminalModal", () => ({
  SshTerminalModal: () => <div data-testid="ssh-terminal-stub" />,
}));

import { SshProfileFormFields } from "./SshProfileFormFields";
import { SshTargetDialog } from "./SshTargetDialog";
import { SshSettings } from "./SshSettings";
import { useSshHostKeyTrust } from "./SshTofuDialog";
import { SessionsPanel } from "./project-manager/SessionsPanel";
import { useProjectWorkers } from "./project-manager/useProjectWorkers";
import { emptySshProfileDraft, type SshProfileDraft } from "./sshProfileDraft";
import { useToast } from "./ui";

function profile(overrides: Partial<SshProfileView> = {}): SshProfileView {
  return {
    id: "p-1",
    name: "开发机",
    host: "192.168.1.10",
    port: 22,
    username: "ubuntu",
    authType: "password",
    hasPassword: true,
    hasPrivateKey: false,
    hasPassphrase: false,
    defaultWorkspacePath: null,
    commandApproval: "non_readonly",
    readOnly: false,
    connectTimeoutMs: 15000,
    execTimeoutMs: 120000,
    rootWarning: false,
    linkedTargetId: null,
    hostKeyPinned: false,
    lastTestAt: null,
    lastTestStatus: null,
    lastTestMessage: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function sshTargetInfo(overrides: Partial<SshTargetInfo> = {}): SshTargetInfo {
  return {
    targetId: "t-1",
    name: "ssh-target-1",
    profileId: null,
    profileName: null,
    host: "192.168.1.10",
    port: 22,
    username: "ubuntu",
    defaultWorkspacePath: "/srv/old",
    remoteRuntimeRoot: null,
    additionalAllowedRoots: [],
    maxToolCalls: 800,
    maxDurationMs: 1_800_000,
    maxTransferBytes: 256 * 1024 * 1024,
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
    ...overrides,
  };
}

function vmRecord(overrides: Partial<VmInstanceRecord> = {}): VmInstanceRecord {
  return {
    id: "vm-1",
    name: "VM",
    targetKind: "ssh",
    imageId: null,
    osFamily: "linux",
    cpuCount: 0,
    memoryBytes: 0,
    diskBytes: 0,
    storageRoot: "/tmp/vm",
    powerState: "stopped",
    guestHealth: "unknown",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastStartedAt: null,
    provisioning: { state: "none", message: null, startedAt: null },
    ...overrides,
  };
}

function vmView(overrides: Partial<VmInstanceView> = {}): VmInstanceView {
  return {
    vm: vmRecord(),
    runtime: null,
    ssh: sshTargetInfo(),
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
    ...overrides,
  } as unknown as VmInstanceView;
}

function testResult(overrides: Partial<SshProfileTestResult> = {}): SshProfileTestResult {
  return {
    profileId: "p-1",
    ok: true,
    os: "Linux",
    arch: "x86_64",
    libc: "glibc",
    shell: "/bin/bash",
    homeDir: "/home/ubuntu",
    latencyMs: 20,
    hostKeyType: "ssh-ed25519",
    hostKeyFingerprint: "SHA256:fingerprint",
    supported: true,
    warning: null,
    ...overrides,
  };
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(mocks.api)) {
    fn.mockReset();
  }
  mocks.api["listSshProfiles"]!.mockResolvedValue([]);
  mocks.api["listSshHostKeys"]!.mockResolvedValue([]);
  mocks.api["vms"]!.mockResolvedValue({
    items: [],
    supervisor: { available: true, message: null },
  });
  mocks.api["projects"]!.mockResolvedValue([]);
  mocks.api["workers"]!.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe("useSshHostKeyTrust promise lifecycle", () => {
  function Harness({
    action,
    onOutcome,
  }: {
    action: () => Promise<string>;
    onOutcome: (v: string | undefined) => void;
  }) {
    const trust = useSshHostKeyTrust();
    const [busy, setBusy] = useState(false);
    return (
      <div>
        <button
          type="button"
          disabled={busy}
          data-testid="run-btn"
          onClick={() => {
            setBusy(true);
            void trust
              .runProtected(action, {
                onSuccess: (value) => {
                  onOutcome(value);
                },
                onError: () => {
                  onOutcome(undefined);
                },
                onCancel: () => {
                  onOutcome("cancelled");
                },
              })
              .then((value) => {
                onOutcome(value);
                setBusy(false);
              });
          }}
        >
          {busy ? "busy" : "run"}
        </button>
        {trust.dialogs}
      </div>
    );
  }

  it("keeps caller busy until user decision, resolves undefined on cancel without retrying, and retries on confirm", async () => {
    const untrusted = new mocks.ApiRequestError("conflict", "untrusted", 409, {
      reason: "ssh_host_key_untrusted",
      challengeId: "ch-1",
      host: "10.0.0.1",
      port: 22,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:fp1",
    });
    const action = vi.fn().mockRejectedValueOnce(untrusted).mockResolvedValueOnce("connected-ok");
    mocks.api["confirmSshHostKey"]!.mockResolvedValue({ id: "hk1" });
    const outcomes: Array<string | undefined> = [];

    // Cancel path first.
    const firstAction = vi.fn().mockRejectedValue(untrusted);
    const { unmount } = render(
      <Harness action={firstAction} onOutcome={(v) => outcomes.push(v)} />,
    );
    fireEvent.click(screen.getByTestId("run-btn"));
    const cancelDialog = await screen.findByRole("dialog");
    // Outer button still busy while TOFU prompt is open.
    expect((screen.getByTestId("run-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(outcomes).toEqual([]);

    fireEvent.click(within(cancelDialog).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect((screen.getByTestId("run-btn") as HTMLButtonElement).disabled).toBe(false),
    );
    expect(outcomes).toContain("cancelled");
    expect(outcomes).not.toContain("connected-ok");
    expect(firstAction).toHaveBeenCalledTimes(1); // cancelled -> never retried
    unmount();

    // Confirm path on a fresh harness.
    outcomes.length = 0;
    render(<Harness action={action} onOutcome={(v) => outcomes.push(v)} />);
    fireEvent.click(screen.getByTestId("run-btn"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByTestId("ssh-tofu-fingerprint").textContent).toBe("SHA256:fp1");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认并信任此指纹" }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(outcomes).toContain("connected-ok"));
    await waitFor(() =>
      expect((screen.getByTestId("run-btn") as HTMLButtonElement).disabled).toBe(false),
    );
  });

  it("settles pending runProtected promise on unmount instead of leaving an infinite await", async () => {
    const untrusted = new mocks.ApiRequestError("conflict", "untrusted", 409, {
      reason: "ssh_host_key_untrusted",
      challengeId: "ch-unmount",
      host: "10.0.0.1",
      port: 22,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:fp",
    });
    let settled = false;
    function UnmountHarness() {
      const trust = useSshHostKeyTrust();
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void trust
                .runProtected(() => Promise.reject(untrusted))
                .then(() => {
                  settled = true;
                });
            }}
          >
            go
          </button>
          {trust.dialogs}
        </div>
      );
    }
    const view = render(<UnmountHarness />);
    fireEvent.click(screen.getByRole("button", { name: "go" }));
    await screen.findByRole("dialog");
    view.unmount();
    await waitFor(() => expect(settled).toBe(true));
  });
});

describe("SshProfileFormFields private key picker", () => {
  function KeyPickerHarness() {
    const [draft, setDraft] = useState<SshProfileDraft>({
      ...emptySshProfileDraft(),
      authType: "private_key",
    });
    return (
      <div>
        <SshProfileFormFields
          draft={draft}
          onChange={(patch) => setDraft((c) => ({ ...c, ...patch }))}
        />
        <output data-testid="key-len">{draft.privateKey.length}</output>
      </div>
    );
  }

  it("accepts extensionless private key files without restrictive accept, rejects .pub and catches read errors", async () => {
    render(<KeyPickerHarness />);
    const input = screen.getByLabelText("选择私钥文件") as HTMLInputElement;
    expect(input.getAttribute("accept")).toBeNull();

    const pem =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nprivatebytes\n-----END OPENSSH PRIVATE KEY-----\n";
    const keyFile = new File([pem], "id_ed25519");
    fireEvent.change(input, { target: { files: [keyFile] } });
    await waitFor(() =>
      expect((screen.getByLabelText("SSH 私钥") as HTMLTextAreaElement).value).toBe(pem),
    );

    const pubFile = new File(
      ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePublicKeyMaterial1234567890"],
      "id_ed25519.pub",
    );
    fireEvent.change(input, { target: { files: [pubFile] } });
    expect(await screen.findByText(/选择的是公钥文件/)).toBeTruthy();
    expect((screen.getByLabelText("SSH 私钥") as HTMLTextAreaElement).value).toBe(pem); // unchanged

    const failing = new File(["x"], "id_rsa");
    Object.defineProperty(failing, "text", {
      value: () => Promise.reject(new Error("Permission denied")),
    });
    fireEvent.change(input, { target: { files: [failing] } });
    expect(await screen.findByText(/读取私钥文件失败/)).toBeTruthy();
  });
});

describe("SshTargetDialog one-click connect + TOFU cancel/retry", () => {
  it("disables already-linked profiles and keeps dialog retryable without duplicating profile after TOFU cancel", async () => {
    mocks.api["listSshProfiles"]!.mockResolvedValue([
      profile({ id: "p-linked", name: "已关联档案", linkedTargetId: "t-existing" }),
    ]);
    const created = profile({ id: "p-new", name: "my-box" });
    mocks.api["createSshProfile"]!.mockResolvedValue(created);
    mocks.api["updateSshProfile"]!.mockImplementation(async (_id: string, body: unknown) => ({
      ...created,
      ...(body as object),
    }));
    const untrusted = new mocks.ApiRequestError("conflict", "untrusted", 409, {
      reason: "ssh_host_key_untrusted",
      challengeId: "ch-target",
      host: "10.20.30.40",
      port: 2222,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:dialogfp",
    });
    mocks.api["testSshProfile"]!.mockRejectedValueOnce(untrusted).mockResolvedValue(
      testResult({ profileId: "p-new" }),
    );
    mocks.api["ensureSshTarget"]!.mockResolvedValue({ targetId: "t-new", created: true });
    mocks.api["connectSshTarget"]!.mockResolvedValue(
      sshTargetInfo({
        targetId: "t-new",
        connectionPhase: "connecting",
        progressPercent: 20,
        progressMessage: "正在部署运行时",
      }),
    );
    mocks.api["getSshTarget"]!.mockResolvedValue(
      sshTargetInfo({
        targetId: "t-new",
        profileId: "p-new",
        connectionPhase: "connected",
        workerRpcHealthy: true,
      }),
    );
    mocks.api["checkSshTargetWorkspace"]!.mockResolvedValue({
      targetId: "t-new",
      path: "/home/ubuntu",
      created: false,
      writable: true,
      noexec: false,
    });
    const connectedView = vmView({ vm: vmRecord({ id: "t-new", powerState: "running" }) });
    mocks.api["vm"]!.mockResolvedValue(connectedView);

    const onClose = vi.fn();
    const onCreated = vi.fn();
    render(<SshTargetDialog onClose={onClose} onCreated={onCreated} />);

    // Linked profile is marked disabled and initial mode switches to new (all profiles linked).
    expect(await screen.findByText("连接远程电脑")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "选择已有档案" })).toHaveProperty("disabled", true),
    );

    // Fill new connection fields (mode already auto-switched to "new").
    fireEvent.change(screen.getByLabelText("档案名称"), { target: { value: "my-box" } });
    fireEvent.change(screen.getByLabelText("主机地址"), { target: { value: "10.20.30.40" } });
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "ubuntu" } });
    fireEvent.change(screen.getByLabelText("登录密码"), { target: { value: "s3cret-password" } });

    fireEvent.click(screen.getByRole("button", { name: "连接并准备" }));
    expect(await screen.findByText("确认 SSH 主机指纹")).toBeTruthy();
    // While TOFU prompt is pending, outer form's busy state must still be true.
    const outerForm = screen.getByRole("dialog", { name: "连接远程电脑" });
    expect(outerForm.getAttribute("aria-busy")).toBe("true");

    // Cancel TOFU -> do NOT call onCreated or onClose as normal completion.
    const tofuDialog = screen
      .getByText("确认 SSH 主机指纹")
      .closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(tofuDialog).getByRole("button", { name: "取消" }));
    expect(await screen.findByText(/已取消自动连接/)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const retryBtn = await screen.findByRole("button", { name: "重试连接并准备" });
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retryBtn);

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(connectedView));
    expect(onClose).toHaveBeenCalled();
    expect(mocks.api["createSshProfile"]).toHaveBeenCalledTimes(1); // reused saved profile!
    expect(mocks.api["connectSshTarget"]).toHaveBeenCalledWith("t-new", { background: true });
  });

  it("keeps 取消 enabled while connecting, aborts the in-flight flow and never calls onCreated", async () => {
    mocks.api["listSshProfiles"]!.mockResolvedValue([profile({ id: "p-1" })]);
    mocks.api["testSshProfile"]!.mockResolvedValue(testResult());
    mocks.api["ensureSshTarget"]!.mockResolvedValue({ targetId: "t-1", created: false });
    const connectingInfo = sshTargetInfo({
      targetId: "t-1",
      connectionPhase: "connecting",
      progressPercent: 35,
      progressMessage: "正在部署运行时",
      additionalAllowedRoots: [],
    });
    mocks.api["connectSshTarget"]!.mockResolvedValue(connectingInfo);
    mocks.api["getSshTarget"]!.mockResolvedValue(connectingInfo);
    const onClose = vi.fn();
    const onCreated = vi.fn();
    render(<SshTargetDialog onClose={onClose} onCreated={onCreated} />);

    await screen.findByText("开发机");
    fireEvent.click(screen.getByRole("button", { name: "连接并准备" }));
    await waitFor(() => expect(mocks.api["getSshTarget"]).toHaveBeenCalled());

    const dialog = screen.getByRole("dialog", { name: "连接远程电脑" });
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    const cancel = within(dialog).getByRole("button", { name: "取消" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCreated).not.toHaveBeenCalled();
    const pollsAfterCancel = mocks.api["getSshTarget"]!.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Aborting stopped further polling and the late failure is ignored.
    expect(mocks.api["getSshTarget"]!.mock.calls.length).toBe(pollsAfterCancel);
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("SshSettings readOnly warning, dirty-only save and orphan target rebind", () => {
  it("hides contradictory no-approval warning for readOnly profiles and skips empty PATCH saves", async () => {
    mocks.api["listSshProfiles"]!.mockResolvedValue([
      profile({ id: "p-ro", name: "只读免审批档案", readOnly: true, commandApproval: "none" }),
    ]);
    render(<SshSettings />);
    await screen.findByText("只读免审批档案");
    expect(screen.queryByText(/免审批（高风险）：AI 无需人工逐条批准/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    await screen.findByLabelText("档案名称");
    fireEvent.click(screen.getByRole("button", { name: "保存档案" }));
    await waitFor(() => expect(mocks.api["updateSshProfile"]).not.toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("offers rebind UI for orphaned targets and calls rebindSshTarget + updateSshTarget", async () => {
    const orphanInfo = sshTargetInfo({
      targetId: "t-orphan",
      name: "遗留目标",
      profileId: null,
      profileName: null,
      defaultWorkspacePath: "/srv/old",
      additionalAllowedRoots: [],
    });
    mocks.api["listSshProfiles"]!.mockResolvedValue([
      profile({ id: "p-newprof", name: "新连接档案" }),
    ]);
    mocks.api["vms"]!.mockResolvedValue({
      items: [vmView({ vm: vmRecord({ id: "t-orphan", name: "遗留目标" }), ssh: orphanInfo })],
      supervisor: { available: true, message: null },
    });
    mocks.api["rebindSshTarget"]!.mockResolvedValue(vmView({ vm: vmRecord({ id: "t-orphan" }) }));
    mocks.api["updateSshTarget"]!.mockResolvedValue(vmView({ vm: vmRecord({ id: "t-orphan" }) }));

    render(<SshSettings />);
    const rebindBtn = await screen.findByRole("button", { name: "重绑档案" });
    fireEvent.click(rebindBtn);
    const dialog = await screen.findByRole("dialog", { name: "目标设置与档案重绑" });
    expect(dialog.textContent).toContain("未绑定");

    // Open rebind Select and choose the available profile.
    const selectBtn = document.getElementById("ssh-ts-profile")!;
    fireEvent.click(selectBtn);
    const options = await screen.findAllByRole("option");
    const opt = options.find((o) => o.textContent?.includes("新连接档案"))!;
    fireEvent.click(opt);

    fireEvent.change(within(dialog).getByLabelText("默认工作目录（目标级）"), {
      target: { value: "/srv/new-workspace" },
    });
    fireEvent.change(within(dialog).getByLabelText(/附加允许访问目录/), {
      target: { value: "/srv/data\n/mnt/share" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "保存目标设置" }));
    await waitFor(() =>
      expect(mocks.api["rebindSshTarget"]).toHaveBeenCalledWith("t-orphan", {
        profileId: "p-newprof",
      }),
    );
    expect(mocks.api["updateSshTarget"]).toHaveBeenCalledWith(
      "t-orphan",
      expect.objectContaining({
        defaultWorkspacePath: "/srv/new-workspace",
        additionalAllowedRoots: ["/srv/data", "/mnt/share"],
      }),
    );
  });
});

describe("SessionsPanel conflict prefilter and useProjectWorkers resilience", () => {
  function binding(vm: VmInstanceRecord, isPrimary: boolean): ProjectBindingView {
    return {
      binding: {
        id: "b-" + vm.id,
        projectId: "p1",
        vmId: vm.id,
        guestWorkspacePath: "/srv/project",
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

  it("disables conflicting SSH target options and blocks starting on them before deploying", () => {
    const sshA = vmRecord({ id: "ssh-A", name: "主机A", powerState: "running" });
    const sshB = vmRecord({ id: "ssh-B", name: "主机B", powerState: "stopped" });
    // Primary binding defaults selector to ssh-B, while conversation already runs a Worker on ssh-A.
    const detail = {
      bindings: [binding(sshB, true), binding(sshA, false)],
      conversations: [
        {
          id: "conv-1",
          title: "会话一",
          projectId: "p1",
        } as unknown as ConversationRecord,
      ],
    } as unknown as ProjectDetail;
    const workers = [
      {
        worker: {
          id: "w-on-A",
          conversationId: "conv-1",
          vmId: "ssh-A",
          archivedAt: null,
          status: "idle",
        },
        runtime: {},
      } as unknown as WorkerView,
    ];
    const startSpy = vi.fn(async () => undefined);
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
        startConversationWorker={startSpy}
        conversationHasWorker={() => false}
        primaryBinding={detail.bindings[0] ?? null}
        workers={workers}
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

    const button = screen.getByRole("button", { name: "连接并启动 Worker" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/单会话单主机/).textContent).toContain("主机A");

    fireEvent.click(screen.getByLabelText("会话一 执行目标"));
    const options = screen.getAllByRole("option");
    const bOption = options.find((o) => o.textContent?.includes("主机B"))!;
    expect(bOption.getAttribute("aria-disabled")).toBe("true");
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("useProjectWorkers reconciles timed-out createWorker against existing workers without duplicate create", async () => {
    const sshVm = vmRecord({ id: "ssh-vm", name: "远端SSH", powerState: "stopped" });
    const conversation = {
      id: "c-1",
      title: "测试会话",
      projectId: "p1",
    } as unknown as ConversationRecord;
    const detail = {
      project: { id: "p1", archivedAt: null },
      bindings: [binding(sshVm, true)],
      conversations: [conversation],
    } as unknown as ProjectDetail;

    const existingWorker = {
      worker: {
        id: "w-created-in-bg",
        projectId: "p1",
        vmId: "ssh-vm",
        conversationId: "c-1",
        archivedAt: null,
        status: "idle",
      },
      runtime: {},
    } as unknown as WorkerView;

    let createdInBackground = false;
    mocks.api["workers"]!.mockImplementation(async () =>
      createdInBackground ? [existingWorker] : [],
    );
    mocks.api["checkSshTargetWorkspace"]!.mockResolvedValue({
      targetId: "ssh-vm",
      path: "/srv/project",
      created: false,
      writable: true,
      noexec: false,
    });
    mocks.api["createWorker"]!.mockImplementation(async () => {
      createdInBackground = true;
      throw new mocks.ApiRequestError("timeout", "请求超时", 0);
    });
    mocks.api["getSshTarget"]!.mockResolvedValue(sshTargetInfo({ targetId: "ssh-vm" }));

    function HookHarness() {
      const hook = useProjectWorkers({
        detail,
        selectedTab: "sessions",
        revision: 0,
        busy: false,
        focusConversationId: null,
        onSelectTab: () => undefined,
        onConversationFocusApplied: undefined,
        onChanged: async () => undefined,
        toast: {
          show: () => "",
          success: mocks.toastSuccess,
          error: mocks.toastError,
          info: mocks.toastInfo,
          dismiss: () => undefined,
        },
      });
      return (
        <div>
          <span data-testid="worker-count">{hook.workers.length}</span>
          <span data-testid="action-error">{hook.sessionActionError ?? ""}</span>
          <button
            type="button"
            onClick={() => void hook.startConversationWorker(conversation, "ssh-vm")}
          >
            start
          </button>
        </div>
      );
    }

    render(<HookHarness />);
    fireEvent.click(screen.getByRole("button", { name: "start" }));
    await waitFor(() =>
      expect((screen.getByTestId("worker-count") as HTMLElement).textContent).toBe("1"),
    );
    expect(screen.getByTestId("action-error").textContent).toBe("");
    expect(mocks.api["createWorker"]).toHaveBeenCalledTimes(1);
    expect(mocks.toastInfo).toHaveBeenCalled();
  });

  it("useProjectWorkers checks SSH workspace before createWorker and never calls createWorker when directory check fails", async () => {
    const sshVm = vmRecord({ id: "ssh-vm2", name: "远端SSH2", powerState: "running" });
    const conversation = {
      id: "c-2",
      title: "目录预检会话",
      projectId: "p1",
    } as unknown as ConversationRecord;
    const detail = {
      project: { id: "p1", archivedAt: null },
      bindings: [binding(sshVm, true)],
      conversations: [conversation],
    } as unknown as ProjectDetail;

    mocks.api["checkSshTargetWorkspace"]!.mockRejectedValue(
      new Error("远端工作目录不可用（/srv/project）：目录不可写"),
    );

    function HookHarness2() {
      const hook = useProjectWorkers({
        detail,
        selectedTab: "sessions",
        revision: 0,
        busy: false,
        focusConversationId: null,
        onSelectTab: () => undefined,
        onConversationFocusApplied: undefined,
        onChanged: async () => undefined,
        toast: {
          show: () => "",
          success: mocks.toastSuccess,
          error: mocks.toastError,
          info: mocks.toastInfo,
          dismiss: () => undefined,
        },
      });
      return (
        <div>
          <span data-testid="precheck-error">{hook.sessionActionError ?? ""}</span>
          <button
            type="button"
            onClick={() => void hook.startConversationWorker(conversation, "ssh-vm2")}
          >
            start2
          </button>
        </div>
      );
    }

    render(<HookHarness2 />);
    fireEvent.click(screen.getByRole("button", { name: "start2" }));
    await waitFor(() =>
      expect(screen.getByTestId("precheck-error").textContent).toContain("远端工作目录预检未通过"),
    );
    expect(mocks.api["createWorker"]).not.toHaveBeenCalled();
  });

  // Touch unused import type guard for toast type compatibility.
  void useToast;
});
