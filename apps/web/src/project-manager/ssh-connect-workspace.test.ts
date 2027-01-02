import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectBindingRequest,
  ProjectDetail,
  SshProfileTestResult,
  SshTargetInfo,
} from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => ({
  testSshProfile: vi.fn(),
  ensureSshTarget: vi.fn(),
  updateSshTarget: vi.fn(),
  connectSshTarget: vi.fn(),
  getSshTarget: vi.fn(),
  checkSshTargetWorkspace: vi.fn(),
  bindProjectVm: vi.fn(),
  project: vi.fn(),
  startVm: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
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
  };
});

import { runSshConnectAndPrepare, type SshConnectAndPrepareHooks } from "../sshConnectFlow";

function targetInfo(overrides: Partial<SshTargetInfo> = {}): SshTargetInfo {
  return {
    targetId: "t-1",
    profileId: "prof-1",
    profileName: "远程开发机",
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
    lastConnectedAt: "2027-01-01T00:00:00.000Z",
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
    profileId: "prof-1",
    ok: true,
    os: "Linux",
    arch: "x86_64",
    libc: "glibc",
    shell: "/bin/bash",
    homeDir: "/home/ubuntu",
    latencyMs: 30,
    hostKeyType: "ssh-ed25519",
    hostKeyFingerprint: "SHA256:goodfp",
    supported: true,
    warning: null,
    ...overrides,
  };
}

function detailWithBinding(bindingId: string, guestWorkspacePath: string): ProjectDetail {
  return {
    bindings: [
      {
        binding: {
          id: bindingId,
          projectId: "proj-1",
          vmId: "t-1",
          guestWorkspacePath,
          isPrimary: true,
          createdAt: "2027-01-01T00:00:00.000Z",
        },
        vm: { id: "t-1", targetKind: "ssh", name: "远程开发机" },
      },
    ],
  } as unknown as ProjectDetail;
}

const trust: SshConnectAndPrepareHooks["trust"] = {
  runProtected: async (action) => action(),
};

const ISOLATED_SERVER_PATH = "/srv/work/projects/demo-proj-1";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("测试中禁止发起真实网络请求");
    }),
  );
  vi.clearAllMocks();
  mocks.testSshProfile.mockResolvedValue(testResult());
  mocks.ensureSshTarget.mockResolvedValue({ targetId: "t-1", created: true });
  mocks.connectSshTarget.mockResolvedValue(targetInfo({ connectionPhase: "connected" }));
  mocks.getSshTarget.mockResolvedValue(targetInfo({ connectionPhase: "connected" }));
  mocks.checkSshTargetWorkspace.mockImplementation(
    async (_targetId: string, body: { path: string }) => ({
      targetId: "t-1",
      path: body.path,
      created: false,
      writable: true,
    }),
  );
  mocks.project.mockResolvedValue({ bindings: [] } as unknown as ProjectDetail);
  mocks.bindProjectVm.mockResolvedValue(detailWithBinding("bind-iso-1", ISOLATED_SERVER_PATH));
});

describe("runSshConnectAndPrepare 项目绑定工作目录", () => {
  it("未显式指定项目路径时，连接并绑定项目不传 guestWorkspacePath，并使用服务端返回的实际绑定目录", async () => {
    const result = await runSshConnectAndPrepare(
      { profileId: "prof-1", projectId: "proj-1", isPrimary: true },
      { trust, pollIntervalMs: 1 },
    );

    expect(mocks.bindProjectVm).toHaveBeenCalledTimes(1);
    const [projectId, body] = mocks.bindProjectVm.mock.calls[0] as [string, ProjectBindingRequest];
    expect(projectId).toBe("proj-1");
    expect(body).toEqual({ vmId: "t-1", isPrimary: true });
    expect(body).not.toHaveProperty("guestWorkspacePath");

    expect(result.boundToProject).toBe(true);
    expect(result.bindingId).toBe("bind-iso-1");
    expect(result.workspacePath).toBe(ISOLATED_SERVER_PATH);
    expect(result.workspacePath).not.toBe("/srv/work");

    const workspaceStep = result.steps.find((step) => step.id === "workspace");
    expect(workspaceStep?.detail).toBe(ISOLATED_SERVER_PATH);
    expect(result.steps.at(-1)).toEqual({
      id: "project",
      label: "已加入当前项目",
      detail: null,
    });
  });

  it("workspacePath 为纯空白字符串时也视为未显式指定，不传 guestWorkspacePath", async () => {
    const result = await runSshConnectAndPrepare(
      { profileId: "prof-1", projectId: "proj-1", workspacePath: "   " },
      { trust, pollIntervalMs: 1 },
    );

    const body = mocks.bindProjectVm.mock.calls[0]?.[1] as ProjectBindingRequest;
    expect(body).not.toHaveProperty("guestWorkspacePath");
    expect(result.workspacePath).toBe(ISOLATED_SERVER_PATH);
  });

  it("显式指定项目路径时先检查该路径，并将检查后的 guestWorkspacePath 传给绑定接口", async () => {
    mocks.checkSshTargetWorkspace.mockResolvedValueOnce({
      targetId: "t-1",
      path: "/srv/custom/project-dir",
      created: true,
      writable: true,
    });
    mocks.bindProjectVm.mockResolvedValueOnce(
      detailWithBinding("bind-custom-1", "/srv/custom/project-dir"),
    );

    const result = await runSshConnectAndPrepare(
      {
        profileId: "prof-1",
        projectId: "proj-1",
        workspacePath: "  /srv/custom/project-dir  ",
      },
      { trust, pollIntervalMs: 1 },
    );

    expect(mocks.checkSshTargetWorkspace).toHaveBeenCalledWith("t-1", {
      path: "/srv/custom/project-dir",
      create: true,
    });
    const body = mocks.bindProjectVm.mock.calls[0]?.[1] as ProjectBindingRequest;
    expect(body).toEqual({
      vmId: "t-1",
      guestWorkspacePath: "/srv/custom/project-dir",
    });
    expect(body).not.toHaveProperty("isPrimary");
    expect(result.workspacePath).toBe("/srv/custom/project-dir");
  });

  it("项目已绑定该目标时复用已有绑定，不重复调用 bindProjectVm", async () => {
    mocks.project.mockResolvedValueOnce(
      detailWithBinding("bind-existing", "/srv/work/projects/existing"),
    );

    const result = await runSshConnectAndPrepare(
      { profileId: "prof-1", projectId: "proj-1" },
      { trust, pollIntervalMs: 1 },
    );

    expect(mocks.bindProjectVm).not.toHaveBeenCalled();
    expect(result.boundToProject).toBe(true);
    expect(result.bindingId).toBe("bind-existing");
    expect(result.workspacePath).toBe("/srv/work/projects/existing");
    expect(result.steps.find((step) => step.id === "workspace")?.detail).toBe(
      "/srv/work/projects/existing",
    );
  });

  it("绑定遇到「已绑定」并发冲突时按已绑定处理，并通过 api.project 查回 bindingId", async () => {
    mocks.project
      .mockResolvedValueOnce({ bindings: [] } as unknown as ProjectDetail)
      .mockResolvedValueOnce(detailWithBinding("bind-race", "/srv/work/projects/race-proj-1"));
    mocks.bindProjectVm.mockRejectedValueOnce(new Error("该目标已绑定到此项目"));

    const result = await runSshConnectAndPrepare(
      { profileId: "prof-1", projectId: "proj-1" },
      { trust, pollIntervalMs: 1 },
    );

    expect(mocks.bindProjectVm).toHaveBeenCalledTimes(1);
    expect(mocks.project).toHaveBeenCalledTimes(2);
    expect(result.boundToProject).toBe(true);
    expect(result.bindingId).toBe("bind-race");
    expect(result.workspacePath).toBe("/srv/work/projects/race-proj-1");
  });
});
