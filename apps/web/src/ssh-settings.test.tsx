// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshProfileView, SshProfileTestResult } from "@agent-in-box/protocol";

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
    listSshProfiles: vi.fn(),
    listSshHostKeys: vi.fn(),
    vms: vi.fn(),
    createSshProfile: vi.fn(),
    updateSshProfile: vi.fn(),
    deleteSshProfile: vi.fn(),
    testSshProfile: vi.fn(),
    confirmSshHostKey: vi.fn(),
    deleteSshHostKey: vi.fn(),
    createSshTarget: vi.fn(),
    ensureSshTarget: vi.fn(),
    openSshTerminal: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    listSshProfiles: mocks.listSshProfiles,
    listSshHostKeys: mocks.listSshHostKeys,
    vms: mocks.vms,
    createSshProfile: mocks.createSshProfile,
    updateSshProfile: mocks.updateSshProfile,
    deleteSshProfile: mocks.deleteSshProfile,
    testSshProfile: mocks.testSshProfile,
    confirmSshHostKey: mocks.confirmSshHostKey,
    deleteSshHostKey: mocks.deleteSshHostKey,
    createSshTarget: mocks.createSshTarget,
    ensureSshTarget: mocks.ensureSshTarget,
    openSshTerminal: mocks.openSshTerminal,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { ApiRequestError } from "./api";
import { SshSettings } from "./SshSettings";

function profile(overrides: Partial<SshProfileView> = {}): SshProfileView {
  return {
    id: "ssh-1",
    name: "开发机",
    host: "10.0.0.10",
    port: 22,
    username: "dev",
    authType: "password",
    hasPassword: true,
    hasPrivateKey: false,
    hasPassphrase: false,
    defaultWorkspacePath: "/home/dev/project",
    commandApproval: "non_readonly",
    readOnly: false,
    connectTimeoutMs: 15000,
    execTimeoutMs: 120000,
    rootWarning: false,
    linkedTargetId: null,
    hostKeyPinned: true,
    lastTestAt: null,
    lastTestStatus: null,
    lastTestMessage: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function testResult(overrides: Partial<SshProfileTestResult> = {}): SshProfileTestResult {
  return {
    profileId: "ssh-1",
    ok: true,
    os: "linux",
    arch: "x86_64",
    libc: "glibc",
    shell: "/bin/bash",
    homeDir: "/home/dev",
    latencyMs: 42,
    hostKeyType: "ssh-ed25519",
    hostKeyFingerprint: "SHA256:abc123",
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
  mocks.listSshProfiles.mockResolvedValue([profile()]);
  mocks.listSshHostKeys.mockResolvedValue([]);
  mocks.vms.mockResolvedValue({ items: [], supervisor: { available: true, message: null } });
});

afterEach(() => {
  cleanup();
});

describe("SshSettings", () => {
  it("never prefills secrets and shows saved-secret placeholders when editing", async () => {
    mocks.listSshProfiles.mockResolvedValue([
      profile({ id: "p1", name: "密码档案", hasPassword: true }),
      profile({
        id: "p2",
        name: "私钥档案",
        authType: "private_key",
        hasPassword: false,
        hasPrivateKey: true,
      }),
    ]);
    render(<SshSettings />);

    await screen.findByText("密码档案");
    const passwordCard = screen.getByText("密码档案").closest(".ssh-profile-card") as HTMLElement;
    fireEvent.click(within(passwordCard).getByRole("button", { name: /编辑/ }));
    const passwordInput = await screen.findByLabelText("登录密码");
    expect(passwordInput.getAttribute("placeholder")).toBe("已保存，留空保持不变");
    expect((passwordInput as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    const keyCard = screen.getByText("私钥档案").closest(".ssh-profile-card") as HTMLElement;
    fireEvent.click(within(keyCard).getByRole("button", { name: /编辑/ }));
    const keyInput = await screen.findByLabelText("SSH 私钥");
    expect(keyInput.getAttribute("placeholder")).toBe("已保存私钥，留空保持不变");
    expect((keyInput as HTMLTextAreaElement).value).toBe("");
  });

  it("validates password on create and submits profile once credentials are complete", async () => {
    mocks.createSshProfile.mockResolvedValue(profile({ id: "created", name: "新主机" }));
    render(<SshSettings />);
    await screen.findByText("开发机");
    fireEvent.click(screen.getByRole("button", { name: /添加 SSH 档案/ }));

    fireEvent.change(screen.getByLabelText("档案名称"), { target: { value: "新主机" } });
    fireEvent.change(screen.getByLabelText("主机地址"), { target: { value: "192.168.1.5" } });
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.click(screen.getByRole("button", { name: "创建档案" }));

    expect(await screen.findByText("密码认证必须填写登录密码")).toBeTruthy();
    expect(mocks.createSshProfile).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("登录密码"), { target: { value: "s3cret!" } });
    fireEvent.click(screen.getByRole("button", { name: "创建档案" }));

    await waitFor(() => expect(mocks.createSshProfile).toHaveBeenCalledTimes(1));
    expect(mocks.createSshProfile.mock.calls[0]?.[0]).toMatchObject({
      name: "新主机",
      host: "192.168.1.5",
      port: 22,
      username: "alice",
      authType: "password",
      password: "s3cret!",
      commandApproval: "non_readonly",
    });
  });

  it("opens TOFU dialog on untrusted host key, confirms challengeId and retries test", async () => {
    const untrusted = new ApiRequestError("conflict", "ssh_host_key_untrusted", 409, {
      reason: "ssh_host_key_untrusted",
      challengeId: "c1",
      host: "10.0.0.10",
      port: 22,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:fullfingerprintvalue",
    });
    mocks.testSshProfile.mockRejectedValueOnce(untrusted).mockResolvedValueOnce(testResult());
    mocks.confirmSshHostKey.mockResolvedValue({
      id: "hk1",
      host: "10.0.0.10",
      port: 22,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:fullfingerprintvalue",
      source: "tofu",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    render(<SshSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("SHA256:fullfingerprintvalue")).toBeTruthy();
    // Plain-language lead; the man-in-the-middle explanation stays collapsed.
    expect(dialog.textContent).toContain("这是第一次连接这台主机");
    const why = within(dialog).getByText("为什么要核对指纹？").closest("details") as HTMLElement;
    expect(why.hasAttribute("open")).toBe(false);
    expect(why.textContent).toContain("中间人攻击");
    // Safe default: initial focus lands on 取消; both actions stay reachable.
    const cancelButton = within(dialog).getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancelButton);
    expect((cancelButton as HTMLButtonElement).disabled).toBe(false);
    const trustButton = within(dialog).getByRole("button", { name: "确认并信任此指纹" });
    expect((trustButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(trustButton);
    await waitFor(() => expect(mocks.confirmSshHostKey).toHaveBeenCalledWith("c1"));
    await waitFor(() => expect(mocks.testSshProfile).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/glibc/)).toBeTruthy();
  });

  it("shows mismatch warning with both fingerprints and no one-click trust button", async () => {
    mocks.testSshProfile.mockRejectedValue(
      new ApiRequestError("conflict", "ssh_host_key_mismatch", 409, {
        reason: "ssh_host_key_mismatch",
        host: "10.0.0.10",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:actual-new",
        expectedFingerprint: "SHA256:expected-old",
      }),
    );

    render(<SshSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("SHA256:expected-old");
    expect(dialog.textContent).toContain("SHA256:actual-new");
    expect(dialog.textContent).toContain("中间人攻击");
    expect(within(dialog).queryByRole("button", { name: /信任|确认/ })).toBeNull();
    expect(mocks.confirmSshHostKey).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeTruthy();
  });

  it("shows root and no-approval warnings persistently", async () => {
    mocks.listSshProfiles.mockResolvedValue([
      profile({
        name: "root主机",
        username: "root",
        rootWarning: true,
        commandApproval: "none",
        readOnly: false,
      }),
    ]);
    render(<SshSettings />);
    await screen.findByText("root主机");
    expect(
      screen.getAllByText("将使用 root 身份登录并在远端执行命令，风险极高，请确认目标与审批策略")
        .length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/免审批（高风险）：AI 无需人工逐条批准/)).toBeTruthy();
  });

  it("requires confirmation before deleting a profile and keeps update dirty-only", async () => {
    const existing = profile({ id: "p-del", name: "待删档案", hasPassword: true });
    mocks.listSshProfiles.mockResolvedValue([existing]);
    mocks.deleteSshProfile.mockResolvedValue({ deleted: true, profileId: "p-del" });
    mocks.updateSshProfile.mockResolvedValue(existing);

    render(<SshSettings />);
    await screen.findByText("待删档案");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(mocks.deleteSshProfile).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("历史任务记录保留");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除档案" }));
    await waitFor(() => expect(mocks.deleteSshProfile).toHaveBeenCalledWith("p-del"));

    // Edit without touching secrets sends only dirty fields (no password field).
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    fireEvent.change(screen.getByLabelText("默认工作目录（可选）"), {
      target: { value: "/srv/work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存档案" }));
    await waitFor(() => expect(mocks.updateSshProfile).toHaveBeenCalledTimes(1));
    expect(mocks.updateSshProfile.mock.calls[0]?.[1]).toEqual({
      defaultWorkspacePath: "/srv/work",
    });
  });
});
