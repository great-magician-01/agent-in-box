import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDetail, SshProfileTestResult, SshTargetInfo } from "@agent-in-box/protocol";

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
    testSshProfile: vi.fn(),
    ensureSshTarget: vi.fn(),
    updateSshTarget: vi.fn(),
    connectSshTarget: vi.fn(),
    getSshTarget: vi.fn(),
    checkSshTargetWorkspace: vi.fn(),
    bindProjectVm: vi.fn(),
    project: vi.fn(),
    startVm: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    testSshProfile: mocks.testSshProfile,
    ensureSshTarget: mocks.ensureSshTarget,
    updateSshTarget: mocks.updateSshTarget,
    connectSshTarget: mocks.connectSshTarget,
    getSshTarget: mocks.getSshTarget,
    checkSshTargetWorkspace: mocks.checkSshTargetWorkspace,
    bindProjectVm: mocks.bindProjectVm,
    project: mocks.project,
    startVm: mocks.startVm,
  },
  ApiRequestError: mocks.ApiRequestError,
  isApiTimeoutError: (err: unknown) => (err as { code?: string } | null)?.code === "timeout",
}));

import {
  buildSshCreateRequest,
  buildSshDraftPatchFromCommand,
  emptySshProfileDraft,
  parseSshConnectionCommand,
  validatePrivateKeyText,
  validateSshProfileDraft,
  type SshProfileDraft,
} from "./sshProfileDraft";
import {
  connectSshTargetWithProgress,
  runSshConnectAndPrepare,
  SshPrecheckFailedError,
  type SshConnectAndPrepareHooks,
} from "./sshConnectFlow";
import { extractSshHostKeyDetails } from "./SshTofuDialog";

function validPasswordDraft(patch: Partial<SshProfileDraft> = {}): SshProfileDraft {
  return {
    ...emptySshProfileDraft(),
    name: "box",
    host: "192.168.1.10",
    username: "ubuntu",
    authType: "password",
    password: "pw123456",
    ...patch,
  };
}

function targetInfo(overrides: Partial<SshTargetInfo> = {}): SshTargetInfo {
  return {
    targetId: "t-1",
    profileId: "p-1",
    profileName: "box",
    host: "192.168.1.10",
    port: 22,
    username: "ubuntu",
    defaultWorkspacePath: "/srv/work",
    remoteRuntimeRoot: null,
    additionalAllowedRoots: [],
    maxToolCalls: 800,
    maxDurationMs: 1_800_000,
    maxTransferBytes: 1024,
    desiredState: "connected",
    connectionPhase: "connected",
    progressMessage: null,
    lastError: null,
    workerRpcHealthy: true,
    remoteArch: "x86_64",
    libc: "glibc",
    shellPath: "/bin/bash",
    installedBundleSha256: "a".repeat(64),
    lastConnectedAt: "2026-01-01T00:00:00.000Z",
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

function testResult(overrides: Partial<SshProfileTestResult> = {}): SshProfileTestResult {
  return {
    profileId: "p-1",
    ok: true,
    os: "Linux",
    arch: "x86_64",
    libc: "glibc",
    shell: "/bin/bash",
    homeDir: "/home/ubuntu",
    latencyMs: 35,
    hostKeyType: "ssh-ed25519",
    hostKeyFingerprint: "SHA256:goodfp",
    supported: true,
    warning: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SSH command paste parsing and draft validation", () => {
  it("parses standard ssh commands with ports, flags, -o options and URLs without leaking passwords", () => {
    expect(parseSshConnectionCommand("ssh -p 2222 ubuntu@192.168.1.10")).toEqual({
      host: "192.168.1.10",
      port: 2222,
      username: "ubuntu",
    });
    expect(
      parseSshConnectionCommand(
        'ssh -i ~/.ssh/id_ed25519 -o User=deploy -p2200 "my host" 2>/dev/null',
      ),
    ).toBeNull();
    expect(
      parseSshConnectionCommand("ssh -i ~/.ssh/id_ed25519 -o Port=2201 user@example.com"),
    ).toMatchObject({
      host: "example.com",
      port: 2201,
      username: "user",
      identityHint: "~/.ssh/id_ed25519",
    });
    // Options after destination are common in pasted terminal commands.
    expect(parseSshConnectionCommand("ssh root@10.0.0.4 -p 2202 -v")).toEqual({
      host: "10.0.0.4",
      port: 2202,
      username: "root",
    });
    expect(parseSshConnectionCommand("ssh -p 2222 root@[2001:db8::1]")).toEqual({
      host: "2001:db8::1",
      port: 2222,
      username: "root",
    });
    expect(parseSshConnectionCommand("ssh [2001:db8::2]:2022")).toEqual({
      host: "2001:db8::2",
      port: 2022,
    });
    const urlParsed = parseSshConnectionCommand("ssh://alice:supersecretpw@example.org:2203");
    expect(urlParsed).toEqual({ host: "example.org", port: 2203, username: "alice" });
    expect(JSON.stringify(urlParsed)).not.toContain("supersecretpw");

    expect(parseSshConnectionCommand("ubuntu@10.1.2.3:2204")).toEqual({
      host: "10.1.2.3",
      port: 2204,
      username: "ubuntu",
    });
    expect(parseSshConnectionCommand("ssh")).toBeNull();
    expect(parseSshConnectionCommand("ls -la /tmp")).toBeNull();

    const patch = buildSshDraftPatchFromCommand("ssh -p 2022 dev@192.168.0.8", "");
    expect(patch?.patch).toMatchObject({
      host: "192.168.0.8",
      port: "2022",
      username: "dev",
      name: "dev@192.168.0.8",
    });
  });

  it("aligns timeout bounds with server (3000-60000 / 5000-600000) and supports agent auth without secrets", () => {
    expect(validateSshProfileDraft(validPasswordDraft())).toBeNull();
    expect(validateSshProfileDraft(validPasswordDraft({ connectTimeoutMs: "2999" }))).toMatch(
      /3000/,
    );
    expect(validateSshProfileDraft(validPasswordDraft({ connectTimeoutMs: "60001" }))).toMatch(
      /3000.*60000/,
    );
    expect(
      validateSshProfileDraft(
        validPasswordDraft({ connectTimeoutMs: "60000", execTimeoutMs: "600000" }),
      ),
    ).toBeNull();
    expect(validateSshProfileDraft(validPasswordDraft({ execTimeoutMs: "4999" }))).toMatch(
      /5000.*600000/,
    );
    expect(
      validateSshProfileDraft(validPasswordDraft({ defaultWorkspacePath: "/srv/../etc" })),
    ).toBeTruthy();

    const agentDraft = validPasswordDraft({ authType: "agent", password: "" });
    expect(validateSshProfileDraft(agentDraft)).toBeNull();
    expect(buildSshCreateRequest(agentDraft).password).toBeUndefined();
  });

  it("detects .pub files but accepts extensionless OpenSSH / PEM private key contents", () => {
    expect(
      validatePrivateKeyText("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyMaterialPublicOnly"),
    ).toMatch(/公钥/);
    expect(validatePrivateKeyText("random text without key")).toMatch(/私钥/);
    expect(
      validatePrivateKeyText(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
      ),
    ).toBeNull();
    expect(
      validateSshProfileDraft(
        validPasswordDraft({
          authType: "private_key",
          password: "",
          privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
        }),
      ),
    ).toBeNull();
  });
});

describe("SSH background connect progress and one-click connect-and-prepare flow", () => {
  it("polls background deployment progress and never holds one long HTTP connect request", async () => {
    mocks.connectSshTarget.mockResolvedValue(
      targetInfo({
        connectionPhase: "connecting",
        progressPercent: 10,
        progressMessage: "准备上传",
      }),
    );
    mocks.getSshTarget
      .mockResolvedValueOnce(
        targetInfo({
          connectionPhase: "connecting",
          progressPercent: 55,
          progressMessage: "上传 50%",
        }),
      )
      .mockResolvedValueOnce(targetInfo({ connectionPhase: "connected", progressPercent: 100 }));
    const seen: number[] = [];
    const result = await connectSshTargetWithProgress("t-1", {
      intervalMs: 1,
      onProgress: (info) => seen.push(info.progressPercent ?? -1),
    });
    expect(result.connectionPhase).toBe("connected");
    expect(seen).toEqual([10, 55, 100]);
    expect(mocks.connectSshTarget).toHaveBeenCalledWith("t-1", { background: true });
  });

  it("throws TOFU-shaped error when background polling reports hostKeyChallenge so runProtected can handle it", async () => {
    mocks.connectSshTarget.mockResolvedValue(
      targetInfo({ connectionPhase: "connecting", progressPercent: 5 }),
    );
    mocks.getSshTarget.mockResolvedValueOnce(
      targetInfo({
        connectionPhase: "error",
        lastError: "首次连接该 SSH 主机",
        hostKeyChallenge: {
          reason: "ssh_host_key_untrusted",
          challengeId: "bg-ch-9",
          host: "192.168.1.10",
          port: 22,
          keyType: "ssh-ed25519",
          fingerprint: "SHA256:bgfp",
        },
      }),
    );
    const err = await connectSshTargetWithProgress("t-1", { intervalMs: 1 }).catch(
      (e: unknown) => e,
    );
    expect(extractSshHostKeyDetails(err)).toMatchObject({
      reason: "ssh_host_key_untrusted",
      challengeId: "bg-ch-9",
    });
  });

  it("runs full pipeline producing 7 parent checklist steps and binding project once", async () => {
    mocks.testSshProfile.mockResolvedValue(testResult());
    mocks.ensureSshTarget.mockResolvedValue({ targetId: "t-1", created: true });
    mocks.connectSshTarget.mockResolvedValue(
      targetInfo({
        connectionPhase: "connecting",
        progressPercent: 15,
        progressMessage: "正在部署",
      }),
    );
    mocks.getSshTarget.mockResolvedValue(targetInfo({ connectionPhase: "connected" }));
    mocks.checkSshTargetWorkspace.mockResolvedValue({
      targetId: "t-1",
      path: "/srv/work",
      created: true,
      writable: true,
      noexec: false,
    });
    mocks.project.mockResolvedValue({ bindings: [] } as unknown as ProjectDetail);
    mocks.bindProjectVm.mockResolvedValue({
      bindings: [{ binding: { id: "bind-1" }, vm: { id: "t-1" } }],
    } as unknown as ProjectDetail);

    // Trust stub simply runs action (TOFU tested separately in component tests).
    const trust: SshConnectAndPrepareHooks["trust"] = {
      runProtected: async (action) => action(),
    };
    const result = await runSshConnectAndPrepare(
      { profileId: "p-1", projectId: "proj-1", isPrimary: true },
      { trust, pollIntervalMs: 1 },
    );
    expect(result.boundToProject).toBe(true);
    expect(result.bindingId).toBe("bind-1");
    expect(result.workspacePath).toBe("/srv/work");
    expect(result.steps.map((s) => s.label)).toEqual([
      "服务器身份已确认",
      "登录成功",
      "系统环境兼容",
      "工作目录可用",
      "远程运行组件已部署",
      "Agent 已连接",
      "已加入当前项目",
    ]);
    expect(mocks.bindProjectVm).toHaveBeenCalledTimes(1);
  });

  it("stops before creating target or uploading runtime when test precheck unsupported", async () => {
    mocks.testSshProfile.mockResolvedValue(
      testResult({
        supported: false,
        warning: "运行时目录位于 noexec 分区",
        checks: [{ id: "runtime_root", label: "运行时目录与磁盘", ok: false, detail: "noexec" }],
      }),
    );
    const trust: SshConnectAndPrepareHooks["trust"] = {
      runProtected: async (action) => action(),
    };
    await expect(
      runSshConnectAndPrepare({ profileId: "p-1" }, { trust, pollIntervalMs: 1 }),
    ).rejects.toBeInstanceOf(SshPrecheckFailedError);
    expect(mocks.ensureSshTarget).not.toHaveBeenCalled();
    expect(mocks.connectSshTarget).not.toHaveBeenCalled();
  });
});
