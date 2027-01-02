import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GuestAgentCapabilities,
  GuestHeartbeat,
  GuestVersionHandshake,
  ImageRecord,
  ProjectDetail,
  SshProfileView,
  SshTargetInfo,
  VmInstanceRecord,
  VmInstanceView,
  VmPowerState,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { RouterModule } from "./router.module";
import {
  environmentToolSpecs,
  ROUTER_ENVIRONMENT_TOOL_DEPS,
  ROUTER_ENVIRONMENT_TOOL_NAMES,
  ROUTER_STATE_CHANGING_ENVIRONMENT_TOOLS,
  type RouterEnvironmentToolDeps,
} from "./router-environment-tools";
import { RouterToolService } from "./router-tool.service";
import { workerToolSpecs } from "./router-worker-tools";

const TOOL_CONTEXT = { conversationId: "conv-env-tools", turnId: "turn-1" };
const GIB = 1024 * 1024 * 1024;

interface MockDeps {
  deps: RouterEnvironmentToolDeps;
  vms: {
    list: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    getRecord: ReturnType<typeof vi.fn>;
  };
  guest: {
    version: ReturnType<typeof vi.fn>;
    heartbeat: ReturnType<typeof vi.fn>;
    capabilities: ReturnType<typeof vi.fn>;
  };
  projects: {
    get: ReturnType<typeof vi.fn>;
    bind: ReturnType<typeof vi.fn>;
    updateBinding: ReturnType<typeof vi.fn>;
  };
  sshProfiles: { list: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  sshTargets: {
    start: ReturnType<typeof vi.fn>;
    getInfo: ReturnType<typeof vi.fn>;
    ensureTargetForProfile: ReturnType<typeof vi.fn>;
    targetResources: ReturnType<typeof vi.fn>;
    exec: ReturnType<typeof vi.fn>;
  };
  knownHosts: { list: ReturnType<typeof vi.fn> };
  sshFiles: { contextForTarget: ReturnType<typeof vi.fn> };
  resources: { report: ReturnType<typeof vi.fn> };
  host: { inspect: ReturnType<typeof vi.fn> };
  images: { list: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  agentProfiles: { get: ReturnType<typeof vi.fn>; resolveModel: ReturnType<typeof vi.fn> };
}

function makeVmRecord(overrides: Partial<VmInstanceRecord> = {}): VmInstanceRecord {
  return {
    id: "vm-1",
    name: "测试 VM",
    targetKind: "vm",
    edition: "desktop",
    imageId: "img-1",
    osFamily: "linux",
    cpuCount: 4,
    memoryBytes: 8 * GIB,
    diskBytes: 40 * GIB,
    storageRoot: "/host/secret/storage/vms/vm-1",
    powerState: "running",
    guestHealth: "healthy",
    createdAt: "2027-01-01T00:00:00.000Z",
    lastStartedAt: "2027-01-01T00:00:00.000Z",
    provisioning: { state: "ready", message: null, startedAt: null },
    ...overrides,
  };
}

function makeSshInfo(overrides: Partial<SshTargetInfo> = {}): SshTargetInfo {
  return {
    targetId: "ssh-target-1",
    profileId: "ssh-profile-1",
    profileName: "云服务器",
    host: "192.168.56.20",
    port: 22,
    username: "worker",
    defaultWorkspacePath: "/home/worker/project",
    remoteRuntimeRoot: "/home/worker/.agent-in-box",
    additionalAllowedRoots: [],
    maxToolCalls: 800,
    maxDurationMs: 1_800_000,
    maxTransferBytes: 256 * 1024 * 1024,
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

function makeProfile(overrides: Partial<SshProfileView> = {}): SshProfileView {
  return {
    id: "ssh-profile-1",
    name: "云服务器",
    host: "192.168.56.20",
    port: 22,
    username: "worker",
    authType: "private_key",
    hasPassword: false,
    hasPrivateKey: true,
    hasPassphrase: false,
    defaultWorkspacePath: "/home/worker/project",
    commandApproval: "non_readonly",
    readOnly: false,
    connectTimeoutMs: 15_000,
    execTimeoutMs: 60_000,
    rootWarning: false,
    linkedTargetId: "ssh-target-1",
    hostKeyPinned: true,
    lastTestAt: null,
    lastTestStatus: "ok",
    lastTestMessage: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeProjectDetail(
  projectId = "project-1",
  bindings: Array<{ vmId: string; guestWorkspacePath: string; isPrimary?: boolean }> = [],
  archivedAt: string | null = null,
): ProjectDetail {
  return {
    project: {
      id: projectId,
      name: "项目",
      description: "",
      defaultVmBindingId: bindings[0]?.vmId ?? null,
      workspaceConfig: { defaultGuestWorkspacePath: "/home/aib-worker/workspace" },
      agentConfig: { mcpEnabled: false },
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
      archivedAt,
    },
    bindings: bindings.map((item, index) => ({
      binding: {
        id: `binding-${index + 1}`,
        projectId,
        vmId: item.vmId,
        guestWorkspacePath: item.guestWorkspacePath,
        isPrimary: item.isPrimary ?? index === 0,
        createdAt: "2027-01-01T00:00:00.000Z",
      },
      vm: makeVmRecord({ id: item.vmId }),
      sharedProjects: [],
      sharedActiveTaskCount: 0,
      activeWorkers: [],
      queueDepth: 0,
    })),
    conversationCount: 0,
    activeTaskCount: 0,
    activeWorkerCount: 0,
    conversations: [],
    activities: [],
    artifacts: [],
  };
}

function makeVmView(
  record: VmInstanceRecord,
  overrides: Partial<VmInstanceView> = {},
): VmInstanceView {
  return {
    vm: record,
    runtime: null,
    ssh: record.targetKind === "ssh" ? makeSshInfo({ targetId: record.id }) : null,
    diskUsageBytes: 1024,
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
  };
}

function makeImage(overrides: Partial<ImageRecord> = {}): ImageRecord {
  return {
    id: "img-1",
    name: "Ubuntu Worker",
    osFamily: "linux",
    osVersion: "24.04",
    architecture: process.arch === "arm64" ? "arm64" : "amd64",
    version: "1",
    status: "available",
    sizeBytes: GIB,
    checksum: "b".repeat(64),
    localPath: "C:/images/ubuntu.img",
    createdAt: "2027-01-01T00:00:00.000Z",
    verifiedAt: "2027-01-01T00:01:00.000Z",
    sourceUrl: "https://images.example/ubuntu.img",
    fileName: "ubuntu.img",
    downloadedBytes: GIB,
    errorCode: null,
    errorMessage: null,
    updatedAt: "2027-01-01T00:01:00.000Z",
    seedLocalPath: null,
    provisioningProfile: "linux-desktop-worker",
    ...overrides,
  } as ImageRecord;
}

function makeResourceReport(overrides: Record<string, unknown> = {}) {
  return {
    capturedAt: "2027-01-01T00:00:00.000Z",
    totalMemoryBytes: 64 * GIB,
    freeMemoryBytes: 32 * GIB,
    hostReserveBytes: 8 * GIB,
    softMemoryBudgetBytes: 32 * GIB,
    effectiveBudgetBytes: 32 * GIB,
    allocatedMemoryBytes: 8 * GIB,
    remainingBudgetBytes: 24 * GIB,
    pressure: "ok",
    runningVmCount: 1,
    suspendedVmCount: 0,
    totalVmCount: 1,
    waitingResourceTaskCount: 0,
    waitingVmTaskCount: 0,
    queuedTaskCount: 0,
    blockedAutoStarts: [],
    autoStartPolicy: "manual",
    idleSuspendEnabled: false,
    idleSuspendTimeoutMs: 600_000,
    allocations: [],
    ...overrides,
  };
}

function makeHandshake(overrides: Partial<GuestVersionHandshake> = {}): GuestVersionHandshake {
  return {
    agentVersion: "0.7.0",
    protocolVersion: "1",
    minimumProtocolVersion: "1",
    maximumProtocolVersion: "1",
    compatible: true,
    ...overrides,
  };
}

function makeHeartbeat(overrides: Partial<GuestHeartbeat> = {}): GuestHeartbeat {
  return {
    status: "ok",
    protocolVersion: "1",
    agentVersion: "0.7.0",
    now: "2027-01-01T00:00:00.000Z",
    uptimeSeconds: 10,
    compatible: true,
    desktopAvailable: true,
    memory: { totalBytes: 16 * GIB, availableBytes: 8 * GIB, source: "proc_meminfo" },
    ...overrides,
  };
}

function makeCaps(overrides: Partial<GuestAgentCapabilities> = {}): GuestAgentCapabilities {
  return {
    protocolVersion: "1",
    displayServer: "wayland",
    screenshot: true,
    input: true,
    unicodeInput: true,
    fileTransfer: true,
    ...overrides,
  };
}

function createMockDeps(): MockDeps {
  const record = makeVmRecord();
  const vms = {
    list: vi.fn(async () => ({
      items: [makeVmView(record)],
      supervisor: { available: true, message: null },
    })),
    get: vi.fn(async (id: string) => makeVmView(makeVmRecord({ id }))),
    create: vi.fn(async (input: { name: string }) =>
      makeVmView(makeVmRecord({ id: "vm-new", name: input.name, powerState: "stopped" })),
    ),
    start: vi.fn(async (id: string) => makeVmView(makeVmRecord({ id }))),
    getRecord: vi.fn(async (id: string) => makeVmRecord({ id })),
  };
  const guest = {
    version: vi.fn(async () => makeHandshake()),
    heartbeat: vi.fn(async () => makeHeartbeat()),
    capabilities: vi.fn(async () => makeCaps()),
  };
  const projects = {
    get: vi.fn(async (id: string) => makeProjectDetail(id)),
    bind: vi.fn(
      async (
        projectId: string,
        input: { vmId: string; guestWorkspacePath: string; isPrimary?: boolean },
      ) =>
        makeProjectDetail(projectId, [
          {
            vmId: input.vmId,
            guestWorkspacePath: input.guestWorkspacePath,
            isPrimary: input.isPrimary ?? true,
          },
        ]),
    ),
    updateBinding: vi.fn(
      async (
        projectId: string,
        bindingId: string,
        input: { guestWorkspacePath?: string; isPrimary?: boolean },
      ) => updateProjectDetailHelper(projectId, bindingId, input),
    ),
  };
  const sshProfiles = {
    list: vi.fn(async () => [makeProfile()]),
    get: vi.fn(async () => makeProfile()),
  };
  const sshTargets = {
    start: vi.fn(async (targetId: string) => makeSshInfo({ targetId })),
    getInfo: vi.fn(async (targetId: string) =>
      makeSshInfo({ targetId, connectionPhase: "disconnected", workerRpcHealthy: false }),
    ),
    ensureTargetForProfile: vi.fn(async () => ({
      targetId: "ssh-target-1",
      created: true,
    })),
    targetResources: vi.fn(async () => ({
      memoryTotalBytes: 16 * GIB,
      memoryAvailableBytes: 12 * GIB,
      workerRssBytes: 1024,
      capturedAt: "2027-01-01T00:00:00.000Z",
    })),
    exec: vi.fn(async () => ({ code: 0, stdout: "/usr/bin/chromium", stderr: "" })),
  };
  const knownHosts = {
    list: vi.fn(async () => [
      {
        id: "kh-1",
        host: "192.168.56.20",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:pinned-fingerprint",
        source: "tofu" as const,
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      },
    ]),
  };
  const sshFiles = {
    contextForTarget: vi.fn(async () => ({
      workspaceRoot: "/home/worker/project",
      allowedRoots: ["/home/worker/project", "/tmp"],
    })),
  };
  const resources = { report: vi.fn(async () => makeResourceReport()) };
  const host = {
    inspect: vi.fn(async () => ({
      platform: "win32",
      release: "10",
      architecture: "x64",
      supported: true,
      totalMemoryBytes: 64 * GIB,
      freeMemoryBytes: 32 * GIB,
      dataRoot: "C:/data",
      freeDiskBytes: 500 * GIB,
      ready: true,
      recommendedProvider: "qemu-whpx",
      checks: [],
      inspectedAt: "2027-01-01T00:00:00.000Z",
    })),
  };
  const image = makeImage();
  const images = {
    list: vi.fn(async () => ({
      source: "local",
      allowedHosts: [],
      items: [image],
    })),
    get: vi.fn(async () => image),
  };
  const agentProfiles = {
    get: vi.fn(async () => ({
      id: "profile-1",
      name: "Pi",
      engineType: "pi-rpc",
      enabled: true,
      modelSource: "custom",
      providerId: "prov-1",
      modelId: "model-1",
      credentialMode: "broker",
      credentialRef: null,
      toolPolicy: "brokered",
      capabilities: [],
      costTier: "low",
      memoryEstimateBytes: 512 * 1024 * 1024,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    })),
    resolveModel: vi.fn(async () => ({
      provider: { id: "prov-1" },
      model: { id: "model-1", input: ["text", "image"] },
    })),
  };
  const deps = {
    vms,
    guest,
    projects,
    sshProfiles,
    sshTargets,
    knownHosts,
    sshFiles,
    resources,
    host,
    images,
    agentProfiles,
  } as unknown as RouterEnvironmentToolDeps;
  return {
    deps,
    vms,
    guest,
    projects,
    sshProfiles,
    sshTargets,
    knownHosts,
    sshFiles,
    resources,
    host,
    images,
    agentProfiles,
  };
}

function updateProjectDetailHelper(
  projectId: string,
  bindingId: string,
  input: { guestWorkspacePath?: string; isPrimary?: boolean },
): ProjectDetail {
  const detail = makeProjectDetail(projectId, [
    {
      vmId: "vm-1",
      guestWorkspacePath: input.guestWorkspacePath ?? "/home/aib-worker/workspace",
      isPrimary: input.isPrimary ?? true,
    },
  ]);
  detail.bindings[0]!.binding.id = bindingId;
  return detail;
}

function harness(initial?: MockDeps) {
  const mocks = initial ?? createMockDeps();
  const specs = environmentToolSpecs(mocks.deps);
  const specMap = new Map(specs.map((spec) => [spec.definition.name, spec]));
  return {
    mocks,
    specs,
    async run(name: string, args: Record<string, unknown>, context = TOOL_CONTEXT) {
      const spec = specMap.get(name);
      if (!spec) throw new Error(`missing spec ${name}`);
      return spec.handler(args, context);
    },
  };
}

function expectNoHostLeaks(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain("/host/secret/storage");
  expect(serialized).not.toContain("storageRoot");
  expect(serialized).not.toContain("consoleUrl");
  expect(serialized).not.toContain("qmpPort");
  expect(serialized).not.toContain("shellPath");
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Router environment tool definitions and module wiring", () => {
  it("exposes the exact 7 allowlisted tools with closed schemas and no host/shell/exec commands", () => {
    const { specs } = harness();
    expect(specs.map((spec) => spec.definition.name)).toEqual([
      "list_execution_targets",
      "inspect_execution_target",
      "prepare_execution_target",
      "create_managed_vm",
      "connect_saved_ssh_target",
      "ensure_project_workspace",
      "check_execution_readiness",
    ]);
    expect([...ROUTER_ENVIRONMENT_TOOL_NAMES]).toEqual(specs.map((s) => s.definition.name));
    expect([...ROUTER_STATE_CHANGING_ENVIRONMENT_TOOLS]).toEqual([
      "prepare_execution_target",
      "create_managed_vm",
      "connect_saved_ssh_target",
      "ensure_project_workspace",
    ]);
    for (const spec of specs) {
      expect(spec.definition.parameters.additionalProperties).toBe(false);
      expect(
        /(shell|spawn|supervisor|vm_input|keystroke|mouse|host_command|execute)/i.test(
          spec.definition.name,
        ),
      ).toBe(false);
      expect(
        !/exec/i.test(spec.definition.name) ||
          (ROUTER_ENVIRONMENT_TOOL_NAMES as readonly string[]).includes(spec.definition.name),
      ).toBe(true);
    }
    // Classic worker tools stay unchanged when environment deps are omitted.
    const classic = workerToolSpecs({
      profiles: {} as never,
      workers: {} as never,
    });
    expect(classic.map((s) => s.definition.name)).toEqual([
      "list_agent_profiles",
      "create_worker",
      "recommend_agents",
    ]);
  });

  it("declares the business modules and service tokens needed by RouterModule", () => {
    const imports = Reflect.getMetadata("imports", RouterModule) as Array<unknown>;
    expect(imports.map((item) => (item as { name?: string })?.name)).toEqual(
      expect.arrayContaining([
        "VmModule",
        "ProjectModule",
        "SshCoreModule",
        "ResourceModule",
        "HostModule",
        "ImageModule",
        "AgentProfileModule",
      ]),
    );
    const providers = Reflect.getMetadata("providers", RouterModule) as Array<{
      provide?: symbol;
      inject?: unknown[];
    }>;
    const factory = providers.find((item) => item.provide === ROUTER_ENVIRONMENT_TOOL_DEPS);
    expect(factory).toBeDefined();
    expect(factory!.inject!.map((token) => (token as { name?: string })?.name)).toEqual([
      "VmService",
      "GuestService",
      "ProjectService",
      "SshProfileService",
      "SshTargetRuntimeService",
      "SshKnownHostService",
      "SshFileTransferService",
      "ResourceManagerService",
      "HostInspectionService",
      "ImageService",
      "AgentProfileService",
    ]);
    // Every injected token must be exported by one of RouterModule's direct imports
    // so Nest resolves the factory dependencies without forwardRef cycles.
    const exportedNames = new Set(
      imports.flatMap((mod) => {
        const exported = (Reflect.getMetadata("exports", mod as object) as unknown[]) ?? [];
        return exported
          .map((item) => (item as { name?: string })?.name)
          .filter((name): name is string => typeof name === "string");
      }),
    );
    for (const token of factory!.inject!) {
      expect(exportedNames.has((token as { name?: string }).name ?? "")).toBe(true);
    }
  });

  it("registers environment tools through RouterToolService only when deps are injected", async () => {
    const { deps } = createMockDeps();
    const legacy = new RouterToolService({} as never, {} as never, {} as never, {} as never);
    expect(legacy.definitions().map((item) => item.name)).not.toContain("list_execution_targets");

    const combined = new RouterToolService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    );
    const names = combined.definitions().map((item) => item.name);
    for (const expected of ROUTER_ENVIRONMENT_TOOL_NAMES) expect(names).toContain(expected);
    const result = await combined.execute("list_execution_targets", { kind: "all" }, TOOL_CONTEXT);
    expect((result as { targets: unknown[] }).targets).toHaveLength(1);
    await expect(
      combined.execute("list_execution_targets", { host: "evil.example" }, TOOL_CONTEXT),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });
});

describe("list_execution_targets and inspect_execution_target", () => {
  it("filters targets by kind/project, includes saved SSH profiles and leaks no host internals", async () => {
    const h = harness();
    const sshVm = makeVmRecord({
      id: "ssh-target-1",
      name: "远程主机",
      targetKind: "ssh",
      powerState: "running",
      memoryBytes: 0,
      cpuCount: 0,
      osFamily: "linux",
    });
    h.mocks.vms.list.mockResolvedValue({
      items: [
        makeVmView(makeVmRecord(), {
          boundProjects: [
            {
              id: "project-1",
              name: "项目",
              isPrimary: true,
              archivedAt: null,
            },
          ],
        }),
        makeVmView(sshVm, { ssh: makeSshInfo() }),
      ],
      supervisor: { available: true, message: null },
    });
    const all = (await h.run("list_execution_targets", {})) as {
      targets: Array<Record<string, unknown>>;
      sshProfiles: Array<Record<string, unknown>>;
    };
    expect(all.targets).toHaveLength(2);
    expect(all.sshProfiles[0]).toMatchObject({
      profileId: "ssh-profile-1",
      host: "192.168.56.20",
      hostKeyPinned: true,
    });
    expectNoHostLeaks(all);

    const vmOnly = (await h.run("list_execution_targets", { kind: "vm" })) as {
      targets: unknown[];
    };
    expect(vmOnly.targets).toHaveLength(1);

    const filteredByProject = (await h.run("list_execution_targets", {
      kind: "all",
      projectId: "project-1",
      includeSshProfiles: false,
    })) as { targets: unknown[]; sshProfiles: unknown[] };
    expect(filteredByProject.targets).toHaveLength(1);
    expect(filteredByProject.sshProfiles).toEqual([]);
    expect(h.mocks.vms.start).not.toHaveBeenCalled();
    expect(h.mocks.sshTargets.start).not.toHaveBeenCalled();

    await expect(h.run("list_execution_targets", { limit: 0 })).rejects.toMatchObject({
      code: "validation_failed",
    });
  });

  it("inspects one target by vmId alias and reports pinned public fingerprint without mutating state", async () => {
    const h = harness();
    h.mocks.vms.get.mockResolvedValue(
      makeVmView(makeVmRecord({ id: "ssh-target-1", targetKind: "ssh", osFamily: "linux" }), {
        ssh: makeSshInfo(),
      }),
    );
    h.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [
        { vmId: "ssh-target-1", guestWorkspacePath: "/home/worker/project" },
      ]),
    );
    const result = (await h.run("inspect_execution_target", {
      vmId: "ssh-target-1",
      projectId: "project-1",
    })) as Record<string, unknown>;
    expect(result.target).toMatchObject({ targetId: "ssh-target-1", kind: "ssh" });
    expect((result.ssh as Record<string, unknown>).pinnedHostKey).toMatchObject({
      fingerprint: "SHA256:pinned-fingerprint",
      keyType: "ssh-ed25519",
    });
    expectNoHostLeaks(result);
    expect(h.mocks.sshTargets.start).not.toHaveBeenCalled();
    expect(h.mocks.vms.start).not.toHaveBeenCalled();

    await expect(h.run("inspect_execution_target", {})).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(
      h.run("inspect_execution_target", { targetId: "a", vmId: "b" }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });
});

describe("authorization, host isolation and fingerprint confirmation", () => {
  it("rejects model-smuggled host, raw SSH credentials, shell commands and host seed image paths", async () => {
    const h = harness();
    for (const [tool, extra] of [
      ["connect_saved_ssh_target", { profileId: "p1", host: "169.254.169.254" }],
      ["connect_saved_ssh_target", { profileId: "p1", command: "id" }],
      ["prepare_execution_target", { targetId: "vm-1", host: "evil.example" }],
      ["create_managed_vm", { name: "x", seedImagePath: "C:/Windows/System32/config" }],
      ["create_managed_vm", { name: "x", privateKey: "secret" }],
      [
        "ensure_project_workspace",
        { projectId: "p", targetId: "t", additionalAllowedRoots: ["/"] },
      ],
      ["inspect_execution_target", { targetId: "vm-1", challengeId: "abc" }],
    ] as Array<[string, Record<string, unknown>]>) {
      await expect(h.run(tool, extra)).rejects.toMatchObject({ code: "validation_failed" });
    }
    expect(h.mocks.sshTargets.start).not.toHaveBeenCalled();
    expect(h.mocks.vms.create).not.toHaveBeenCalled();
    expect(h.mocks.projects.bind).not.toHaveBeenCalled();
  });

  it("refuses loopback, host-gateway and metadata SSH endpoints without connecting", async () => {
    for (const host of [
      "127.0.0.1",
      "127.5.6.7",
      "localhost",
      "vm.localhost",
      "::1",
      "[::1]",
      "10.0.2.2",
      "0.0.0.0",
      "169.254.169.254",
    ]) {
      const h = harness();
      h.mocks.sshProfiles.get.mockResolvedValue(makeProfile({ host }));
      await expect(
        h.run("connect_saved_ssh_target", { profileId: "ssh-profile-1" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(h.mocks.sshTargets.ensureTargetForProfile).not.toHaveBeenCalled();
      expect(h.mocks.sshTargets.start).not.toHaveBeenCalled();
    }
  });

  it("stops at TOFU fingerprint confirmation without exposing challengeId or auto-trusting", async () => {
    const h = harness();
    const challengeId = "super-secret-challenge-token-1234567890";
    h.mocks.sshTargets.start.mockRejectedValue(
      new PersistenceError("conflict", "首次连接该 SSH 主机，请在确认指纹后完成首次信任（TOFU）", {
        reason: "ssh_host_key_untrusted",
        challengeId,
        host: "192.168.56.20",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:untrusted-fp",
      }),
    );
    const result = await h.run("connect_saved_ssh_target", {
      profileId: "ssh-profile-1",
    });
    expect(result).toMatchObject({
      connected: false,
      status: "needs_fingerprint_confirmation",
      needsUserAction: "confirm_host_key_in_ui",
      ready: false,
      fingerprint: {
        status: "untrusted",
        host: "192.168.56.20",
        port: 22,
        fingerprint: "SHA256:untrusted-fp",
      },
    });
    expect(JSON.stringify(result)).not.toContain(challengeId);
    expect(JSON.stringify(result)).not.toContain("challengeId");
    expect(h.mocks.sshProfiles.get).toHaveBeenCalledWith("ssh-profile-1");
    // It never touches known-host mutation or deletes/replaces pinned fingerprints.
    expect(h.mocks.knownHosts.list).not.toHaveBeenCalled();
  });

  it("never overwrites or auto-resolves host-key mismatch on prepare_execution_target", async () => {
    const h = harness();
    h.mocks.vms.getRecord.mockResolvedValue(
      makeVmRecord({ id: "ssh-target-1", targetKind: "ssh" }),
    );
    h.mocks.sshTargets.getInfo.mockResolvedValue(
      makeSshInfo({ connectionPhase: "error", workerRpcHealthy: false }),
    );
    h.mocks.sshTargets.start.mockRejectedValue(
      new PersistenceError("conflict", "SSH 服务器指纹与已记录指纹不一致", {
        reason: "ssh_host_key_mismatch",
        host: "192.168.56.20",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:attacker",
        expectedFingerprint: "SHA256:legit",
        challengeId: "should-not-leak-1234567890",
      }),
    );
    const result = await h.run("prepare_execution_target", { targetId: "ssh-target-1" });
    expect(result).toMatchObject({
      prepared: false,
      ready: false,
      status: "fingerprint_mismatch",
      fingerprint: {
        expectedFingerprint: "SHA256:legit",
        fingerprint: "SHA256:attacker",
      },
    });
    expect(JSON.stringify(result)).not.toContain("should-not-leak");
  });

  it("returns prepare_execution_target TOFU challenge without leaking challengeId", async () => {
    const h = harness();
    h.mocks.vms.getRecord.mockResolvedValue(
      makeVmRecord({ id: "ssh-target-1", targetKind: "ssh" }),
    );
    h.mocks.sshTargets.getInfo.mockResolvedValue(
      makeSshInfo({ connectionPhase: "disconnected", workerRpcHealthy: false }),
    );
    h.mocks.sshTargets.start.mockRejectedValue(
      new PersistenceError("conflict", "需要 TOFU 确认", {
        reason: "ssh_host_key_untrusted",
        challengeId: "prepare-secret-challenge-123456",
        host: "192.168.56.20",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:prepare-untrusted",
      }),
    );
    const result = (await h.run("prepare_execution_target", {
      targetId: "ssh-target-1",
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      prepared: false,
      status: "needs_fingerprint_confirmation",
      needsUserAction: "confirm_host_key_in_ui",
    });
    expect(JSON.stringify(result)).not.toContain("prepare-secret-challenge-123456");
  });

  it("connects only pre-saved SSH profiles without clobbering target default workspace", async () => {
    const h = harness();
    const sshRecord = makeVmRecord({ id: "ssh-target-1", targetKind: "ssh" });
    h.mocks.vms.getRecord.mockResolvedValue(sshRecord);
    h.mocks.vms.get.mockResolvedValue(makeVmView(sshRecord, { ssh: makeSshInfo() }));
    const result = (await h.run("connect_saved_ssh_target", {
      profileId: "ssh-profile-1",
      projectId: "project-1",
    })) as Record<string, unknown>;
    expect(h.mocks.sshTargets.ensureTargetForProfile).toHaveBeenCalledWith("ssh-profile-1", {});
    expect(h.mocks.sshTargets.start).toHaveBeenCalledWith("ssh-target-1");
    expect(h.mocks.projects.bind).toHaveBeenCalledWith("project-1", {
      vmId: "ssh-target-1",
      guestWorkspacePath: expect.stringMatching(/^\/home\/worker\/project\/projects\/[^/]+$/),
    });
    expect(result).toMatchObject({
      connected: true,
      hostKeyPinned: true,
      pinnedFingerprint: { fingerprint: "SHA256:pinned-fingerprint" },
    });
  });
});

describe("prepare_execution_target and resource authorization", () => {
  it("does not restart an already running local VM", async () => {
    const h = harness();
    const result = (await h.run("prepare_execution_target", { targetId: "vm-1" })) as Record<
      string,
      unknown
    >;
    expect(h.mocks.vms.start).not.toHaveBeenCalled();
    expect(result).toMatchObject({ started: false, alreadyRunning: true });
    expect(h.mocks.guest.version).toHaveBeenCalledWith("vm-1");
  });

  it("starts a stopped VM only within host memory budget and reserve", async () => {
    const h = harness();
    let currentPower: VmPowerState = "stopped";
    h.mocks.vms.getRecord.mockResolvedValue(makeVmRecord({ powerState: "stopped" }));
    h.mocks.vms.start.mockImplementation(async (id: string) => {
      currentPower = "running";
      return makeVmView(makeVmRecord({ id, powerState: "running" }));
    });
    h.mocks.vms.get.mockImplementation(async (id: string) =>
      makeVmView(makeVmRecord({ id, powerState: currentPower })),
    );
    const ok = (await h.run("prepare_execution_target", { targetId: "vm-1" })) as Record<
      string,
      unknown
    >;
    expect(h.mocks.vms.start).toHaveBeenCalledWith("vm-1");
    expect(ok.started).toBe(true);

    const h2 = harness();
    h2.mocks.vms.getRecord.mockResolvedValue(makeVmRecord({ powerState: "stopped" }));
    h2.mocks.vms.get.mockResolvedValue(makeVmView(makeVmRecord({ powerState: "stopped" })));
    h2.mocks.resources.report.mockResolvedValue(
      makeResourceReport({ freeMemoryBytes: 9 * GIB, hostReserveBytes: 8 * GIB }),
    );
    await expect(h2.run("prepare_execution_target", { targetId: "vm-1" })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "resource_budget_exceeded" },
    });
    expect(h2.mocks.vms.start).not.toHaveBeenCalled();
  });

  it("supports bounded waitForReady with fake timers", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.mocks.vms.getRecord.mockResolvedValue(makeVmRecord({ powerState: "stopped" }));
    let power: VmPowerState = "stopped";
    h.mocks.vms.start.mockImplementation(async () => {
      power = "running";
      return makeVmView(makeVmRecord({ powerState: power }));
    });
    h.mocks.vms.get.mockImplementation(async () => makeVmView(makeVmRecord({ powerState: power })));
    h.mocks.guest.version
      .mockRejectedValueOnce(new PersistenceError("unavailable", "guest booting"))
      .mockResolvedValue(makeHandshake());

    const pending = h.run("prepare_execution_target", {
      targetId: "vm-1",
      waitForReady: true,
      timeoutMs: 10_000,
    }) as Promise<Record<string, unknown>>;
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    expect(result).toMatchObject({ prepared: true, ready: true, timedOut: false });
  });
});

describe("create_managed_vm constraints", () => {
  it("enforces local VM count cap, supervisor availability, verified images, host readiness and budget", async () => {
    // Count cap
    const hCap = harness();
    hCap.mocks.vms.list.mockResolvedValue({
      items: Array.from({ length: 8 }, (_, index) =>
        makeVmView(makeVmRecord({ id: `vm-${index}` })),
      ),
      supervisor: { available: true, message: null },
    });
    await expect(hCap.run("create_managed_vm", { name: "extra" })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "managed_vm_limit_reached" },
    });
    expect(hCap.mocks.vms.create).not.toHaveBeenCalled();

    // Supervisor unavailable
    const hSup = harness();
    hSup.mocks.vms.list.mockResolvedValue({
      items: [],
      supervisor: { available: false, message: "qemu supervisor not installed" },
    });
    await expect(hSup.run("create_managed_vm", { name: "x" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(hSup.mocks.vms.create).not.toHaveBeenCalled();

    // Unverified image
    const hImg = harness();
    hImg.mocks.images.get.mockResolvedValue(
      makeImage({ status: "downloading", verifiedAt: null, localPath: null }),
    );
    await expect(
      hImg.run("create_managed_vm", { name: "x", imageId: "img-1" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(hImg.mocks.vms.create).not.toHaveBeenCalled();

    // Host not ready
    const hHost = harness();
    hHost.mocks.host.inspect.mockResolvedValue({
      ready: false,
      checks: [{ id: "virt", status: "error", message: "WHPX not enabled" }],
    });
    await expect(
      hHost.run("create_managed_vm", { name: "x", imageId: "img-1" }),
    ).rejects.toMatchObject({
      code: "unavailable",
      details: { reason: "host_not_ready" },
    });
    expect(hHost.mocks.vms.create).not.toHaveBeenCalled();

    // Host memory budget insufficient
    const hMem = harness();
    hMem.mocks.resources.report.mockResolvedValue(
      makeResourceReport({ freeMemoryBytes: 6 * GIB, hostReserveBytes: 8 * GIB }),
    );
    await expect(
      hMem.run("create_managed_vm", { name: "x", imageId: "img-1", memoryGb: 8 }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "resource_budget_exceeded" },
    });
    expect(hMem.mocks.vms.create).not.toHaveBeenCalled();

    // No auto-download of multi-GB image when none is locally available and verified.
    const hNoImg = harness();
    hNoImg.mocks.images.list.mockResolvedValue({
      source: "catalog",
      allowedHosts: ["images.example.com"],
      items: [
        makeImage({
          id: "remote-only",
          status: "not_downloaded",
          localPath: null,
          verifiedAt: null,
        }),
      ],
    });
    await expect(hNoImg.run("create_managed_vm", { name: "x" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(hNoImg.mocks.vms.create).not.toHaveBeenCalled();

    // Resource bounds in schema validation layer of handler
    await expect(hCap.run("create_managed_vm", { name: "x", memoryGb: 64 })).rejects.toMatchObject({
      code: "validation_failed",
    });
  });

  it("creates a bounded server VM from verified catalog image without seedImagePath and binds project", async () => {
    const h = harness();
    const serverImage = makeImage({
      id: "srv-img",
      provisioningProfile: "linux-server-worker",
    });
    h.mocks.images.list.mockResolvedValue({
      source: "local",
      allowedHosts: [],
      items: [
        makeImage({ id: "desk-img", provisioningProfile: "linux-desktop-worker" }),
        serverImage,
      ],
    });
    h.mocks.images.get.mockResolvedValue(serverImage);
    h.mocks.vms.create.mockResolvedValue(
      makeVmView(
        makeVmRecord({
          id: "vm-new",
          edition: "server",
          powerState: "stopped",
          provisioning: { state: "waiting", message: null, startedAt: null },
        }),
      ),
    );
    h.mocks.vms.get.mockResolvedValue(
      makeVmView(
        makeVmRecord({
          id: "vm-new",
          edition: "server",
          powerState: "stopped",
          provisioning: { state: "waiting", message: null, startedAt: null },
        }),
      ),
    );

    const result = (await h.run("create_managed_vm", {
      name: "无桌面构建机",
      edition: "server",
      memoryGb: 4,
      cpuCount: 2,
      projectId: "project-1",
      guestWorkspacePath: "/srv/workspace/project",
    })) as Record<string, unknown>;

    expect(h.mocks.vms.create).toHaveBeenCalledTimes(1);
    const createArg = h.mocks.vms.create.mock.calls[0]![0] as Record<string, unknown>;
    expect(createArg).toEqual({
      name: "无桌面构建机",
      imageId: "srv-img",
      cpuCount: 2,
      memoryGb: 4,
      diskGb: 40,
      edition: "server",
      provisioning: "auto",
    });
    expect("seedImagePath" in createArg).toBe(false);
    expect(h.mocks.vms.start).not.toHaveBeenCalled();
    expect(h.mocks.projects.bind).toHaveBeenCalledWith("project-1", {
      vmId: "vm-new",
      guestWorkspacePath: "/srv/workspace/project",
    });
    expect(result).toMatchObject({
      created: true,
      targetId: "vm-new",
      edition: "server",
      started: false,
    });
  });

  it("picks built-in server image automatically and returns non-throwing result when start fails", async () => {
    const h = harness();
    const serverImage = makeImage({
      id: "srv-auto",
      provisioningProfile: "linux-server-worker",
    });
    h.mocks.images.list.mockResolvedValue({
      source: "local",
      allowedHosts: [],
      items: [serverImage],
    });
    h.mocks.vms.create.mockResolvedValue(
      makeVmView(makeVmRecord({ id: "vm-new", edition: "server" })),
    );
    h.mocks.vms.get.mockResolvedValue(
      makeVmView(makeVmRecord({ id: "vm-new", edition: "server", powerState: "error" })),
    );
    h.mocks.vms.start.mockRejectedValue(new PersistenceError("unavailable", "QEMU exited"));

    const result = (await h.run("create_managed_vm", {
      edition: "server",
      start: true,
    })) as Record<string, unknown>;
    expect(h.mocks.vms.create.mock.calls[0]![0]).toMatchObject({ imageId: "srv-auto" });
    expect(result).toMatchObject({
      created: true,
      targetId: "vm-new",
      started: false,
    });
    expect(String(result.nextAction)).toContain("prepare_execution_target");
    expect((result.warnings as string[]).join(" ")).toContain("QEMU exited");
  });
});

describe("safe project workspace binding", () => {
  it("rejects archived projects, host/unsafe/system paths and loopback SSH bindings", async () => {
    const hArchived = harness();
    hArchived.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [], "2027-01-01T00:00:00.000Z"),
    );
    await expect(
      hArchived.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "vm-1",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    for (const badPath of [
      "C:\\Users\\alice\\project",
      "/",
      "/etc",
      "/etc/nginx",
      "/root",
      "/home",
      "/proc/sys",
      "//server/share",
      "/srv/../etc",
    ]) {
      const h = harness();
      await expect(
        h.run("ensure_project_workspace", {
          projectId: "project-1",
          targetId: "vm-1",
          guestWorkspacePath: badPath,
        }),
      ).rejects.toMatchObject({ code: "validation_failed" });
      expect(h.mocks.projects.bind).not.toHaveBeenCalled();
      expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();
    }

    const hWin = harness();
    await expect(
      hWin.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "win-vm",
        guestWorkspacePath: "C:\\Windows\\System32",
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(hWin.mocks.projects.bind).not.toHaveBeenCalled();

    hWin.mocks.vms.getRecord.mockResolvedValue(makeVmRecord({ id: "win-vm", osFamily: "windows" }));
    await expect(
      hWin.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "win-vm",
        guestWorkspacePath: "C:\\Windows\\System32",
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await hWin.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "win-vm",
      guestWorkspacePath: "C:\\work\\project",
    });
    expect(hWin.mocks.projects.bind).toHaveBeenCalledWith("project-1", {
      vmId: "win-vm",
      guestWorkspacePath: "C:\\work\\project",
    });

    const hSsh = harness();
    hSsh.mocks.vms.getRecord.mockResolvedValue(makeVmRecord({ id: "ssh-1", targetKind: "ssh" }));
    hSsh.mocks.sshTargets.getInfo.mockResolvedValue(makeSshInfo({ targetId: "ssh-1" }));
    hSsh.mocks.sshProfiles.get.mockResolvedValue(makeProfile({ host: "localhost" }));
    await expect(
      hSsh.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "ssh-1",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(hSsh.mocks.projects.bind).not.toHaveBeenCalled();
  });

  it("is idempotent, never unbinds other targets and never widens allowed roots", async () => {
    const h = harness();
    h.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [
        { vmId: "vm-1", guestWorkspacePath: "/home/aib-worker/workspace", isPrimary: false },
      ]),
    );
    const noop = (await h.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "vm-1",
    })) as Record<string, unknown>;
    expect(noop).toMatchObject({ created: false, updated: false });
    expect(h.mocks.projects.bind).not.toHaveBeenCalled();
    expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();

    const promoted = (await h.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "vm-1",
      isPrimary: true,
    })) as Record<string, unknown>;
    expect(promoted.updated).toBe(true);
    expect(h.mocks.projects.updateBinding).toHaveBeenCalledWith("project-1", "binding-1", {
      isPrimary: true,
    });
    // Only ever calls business ProjectService bind/updateBinding (no root widening).
    expect("updateConfig" in h.mocks.sshTargets).toBe(false);
  });

  it("is idempotent when a concurrent bind races to conflict and never unbinds other targets", async () => {
    const h = harness();
    const bound = makeProjectDetail("project-1", [
      { vmId: "vm-1", guestWorkspacePath: "/home/aib-worker/workspace", isPrimary: true },
    ]);
    h.mocks.projects.get
      .mockResolvedValueOnce(makeProjectDetail("project-1", [])) // requireActiveProject before bind
      .mockResolvedValue(bound); // post-conflict re-read and readiness check
    h.mocks.projects.bind.mockRejectedValueOnce(
      new PersistenceError("conflict", "该 VM 已绑定到项目"),
    );
    const result = (await h.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "vm-1",
      guestWorkspacePath: "/home/aib-worker/workspace",
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ created: false, updated: false });
    expect(result.binding).toMatchObject({ guestWorkspacePath: "/home/aib-worker/workspace" });
  });

  it("defaults new SSH bindings to an isolated subdirectory inside target default when safe", async () => {
    const h = harness();
    h.mocks.vms.getRecord.mockResolvedValue(makeVmRecord({ id: "ssh-1", targetKind: "ssh" }));
    h.mocks.sshTargets.getInfo.mockResolvedValue(makeSshInfo({ targetId: "ssh-1" }));
    await h.run("ensure_project_workspace", { projectId: "project-1", targetId: "ssh-1" });
    const first = h.mocks.projects.bind.mock.calls.at(-1)?.[1]?.guestWorkspacePath;
    expect(first).toMatch(/^\/home\/worker\/project\/projects\/[^/]+$/);

    await h.run("ensure_project_workspace", { projectId: "project-2", targetId: "ssh-1" });
    const second = h.mocks.projects.bind.mock.calls.at(-1)?.[1]?.guestWorkspacePath;
    expect(second).toMatch(/^\/home\/worker\/project\/projects\/[^/]+$/);
    expect(second).not.toBe(first);
  });
});

describe("tightened workspace binding authorization (review hardening)", () => {
  function setupSsh(
    h: ReturnType<typeof harness>,
    opts: {
      targetId?: string;
      targetDefault?: string | null;
      profileDefault?: string | null;
      existing?: Array<{ vmId: string; guestWorkspacePath: string; isPrimary?: boolean }>;
      contextRoot?: string;
      allowedRoots?: string[];
    } = {},
  ) {
    const targetId = opts.targetId ?? "ssh-1";
    const profileDefault = opts.profileDefault !== undefined ? opts.profileDefault : "/srv/work";
    const targetDefault = opts.targetDefault !== undefined ? opts.targetDefault : profileDefault;
    const record = makeVmRecord({ id: targetId, targetKind: "ssh", osFamily: "linux" });
    h.mocks.vms.getRecord.mockResolvedValue(record);
    h.mocks.vms.get.mockResolvedValue(
      makeVmView(record, {
        ssh: makeSshInfo({ targetId, defaultWorkspacePath: targetDefault }),
      }),
    );
    h.mocks.sshTargets.getInfo.mockImplementation(async (id: string) =>
      makeSshInfo({
        targetId: id,
        defaultWorkspacePath: id === targetId ? targetDefault : "/srv/work",
      }),
    );
    h.mocks.sshProfiles.get.mockResolvedValue(
      makeProfile({ defaultWorkspacePath: profileDefault }),
    );
    h.mocks.projects.get.mockImplementation(async (id: string) =>
      makeProjectDetail(id, opts.existing ?? []),
    );
    const workspaceRoot = opts.contextRoot ?? targetDefault ?? "/srv/work";
    h.mocks.sshFiles.contextForTarget.mockResolvedValue({
      workspaceRoot,
      allowedRoots: opts.allowedRoots ?? [workspaceRoot, "/tmp"],
    });
  }

  it("never lets the model overwrite an existing binding directory on SSH or local VM", async () => {
    // SSH: even a subdirectory inside target default root is refused for an existing binding.
    const hSsh = harness();
    setupSsh(hSsh, {
      existing: [{ vmId: "ssh-1", guestWorkspacePath: "/srv/work/project-a", isPrimary: false }],
    });
    await expect(
      hSsh.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "ssh-1",
        guestWorkspacePath: "/srv/work/project-b",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "binding_workspace_immutable" },
    });
    expect(hSsh.mocks.projects.bind).not.toHaveBeenCalled();
    expect(hSsh.mocks.projects.updateBinding).not.toHaveBeenCalled();

    // Local VM existing binding is immutable too.
    const hVm = harness();
    hVm.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [
        { vmId: "vm-1", guestWorkspacePath: "/home/aib-worker/workspace" },
      ]),
    );
    await expect(
      hVm.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "vm-1",
        guestWorkspacePath: "/home/aib-worker/other",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(hVm.mocks.projects.updateBinding).not.toHaveBeenCalled();

    // Same path (or equivalent trailing slash) is an idempotent no-op for path;
    // isPrimary promotion may run without ever passing guestWorkspacePath.
    const promoted = (await hSsh.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "ssh-1",
      guestWorkspacePath: "/srv/work/project-a/",
      isPrimary: true,
    })) as {
      created: boolean;
      updated: boolean;
      binding: { guestWorkspacePath: string; isPrimary: boolean };
    };
    expect(promoted).toMatchObject({
      created: false,
      updated: true,
      binding: { guestWorkspacePath: "/srv/work/project-a", isPrimary: true },
    });
    expect(hSsh.mocks.projects.updateBinding).toHaveBeenCalledTimes(1);
    expect(hSsh.mocks.projects.updateBinding.mock.calls[0]?.[2]).toEqual({ isPrimary: true });

    // connect_saved_ssh_target also refuses override BEFORE opening SSH connection.
    const hConnect = harness();
    setupSsh(hConnect, {
      targetId: "ssh-target-1",
      existing: [{ vmId: "ssh-target-1", guestWorkspacePath: "/srv/work/original" }],
    });
    hConnect.mocks.sshTargets.getInfo.mockResolvedValue(
      makeSshInfo({
        targetId: "ssh-target-1",
        defaultWorkspacePath: "/srv/work",
        connectionPhase: "disconnected",
        workerRpcHealthy: false,
      }),
    );
    await expect(
      hConnect.run("connect_saved_ssh_target", {
        profileId: "ssh-profile-1",
        projectId: "project-1",
        guestWorkspacePath: "/srv/work/evil-change",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(hConnect.mocks.sshTargets.start).not.toHaveBeenCalled();
    expect(hConnect.mocks.projects.updateBinding).not.toHaveBeenCalled();
    expect(hConnect.mocks.projects.bind).not.toHaveBeenCalled();
  });

  it("refuses new SSH binding when authorized default root is missing or unsafe and prompts human config", async () => {
    // Missing root: never guess homeDir or /home/aib-worker/workspace, even with explicit path.
    const hMissing = harness();
    setupSsh(hMissing, { targetDefault: null, profileDefault: null });
    await expect(
      hMissing.run("ensure_project_workspace", { projectId: "project-1", targetId: "ssh-1" }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "ssh_default_workspace_missing" },
    });
    await expect(
      hMissing.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "ssh-1",
        guestWorkspacePath: "/home/aib-worker/workspace",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "ssh_default_workspace_missing" },
    });
    await expect(
      hMissing.run("ensure_project_workspace", { projectId: "project-1", targetId: "ssh-1" }),
    ).rejects.toThrow(/设置.*默认工作目录/);
    expect(hMissing.mocks.projects.bind).not.toHaveBeenCalled();

    // connect_saved_ssh_target refuses missing root before connecting as well.
    const hConnect = harness();
    setupSsh(hConnect, {
      targetId: "ssh-target-1",
      targetDefault: null,
      profileDefault: null,
    });
    await expect(
      hConnect.run("connect_saved_ssh_target", {
        profileId: "ssh-profile-1",
        projectId: "project-1",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(hConnect.mocks.sshTargets.start).not.toHaveBeenCalled();
    expect(hConnect.mocks.projects.bind).not.toHaveBeenCalled();

    // Unsafe roots never fall back to project default or generic workspace.
    for (const badRoot of ["/", "/etc", "/home", "/srv/.ssh", "/srv/work/../escape"]) {
      const hBad = harness();
      setupSsh(hBad, { targetDefault: badRoot, profileDefault: badRoot });
      await expect(
        hBad.run("ensure_project_workspace", { projectId: "project-1", targetId: "ssh-1" }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "ssh_default_workspace_unsafe" },
      });
      expect(hBad.mocks.projects.bind).not.toHaveBeenCalled();
    }
  });

  it("allows new SSH binding at the target root or safe subdirectories with segment boundaries", async () => {
    const h = harness();
    setupSsh(h, { targetDefault: "/srv/work", profileDefault: "/srv/work" });

    await h.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "ssh-1",
      guestWorkspacePath: "/srv/work",
    });
    expect(h.mocks.projects.bind).toHaveBeenLastCalledWith("project-1", {
      vmId: "ssh-1",
      guestWorkspacePath: "/srv/work",
    });

    await h.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "ssh-1",
      guestWorkspacePath: "/srv/work/apps/web/",
    });
    expect(h.mocks.projects.bind).toHaveBeenLastCalledWith("project-1", {
      vmId: "ssh-1",
      guestWorkspacePath: "/srv/work/apps/web",
    });

    // Dots inside a segment name (version numbers) are fine; only leading-dot segments are hidden.
    await h.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: "ssh-1",
      guestWorkspacePath: "/srv/work/app-v1.2",
    });
    expect(h.mocks.projects.bind).toHaveBeenLastCalledWith("project-1", {
      vmId: "ssh-1",
      guestWorkspacePath: "/srv/work/app-v1.2",
    });
  });

  it("rejects adjacent prefixes, .. traversal, dot segments, repeated slashes and hidden credential dirs", async () => {
    // Outside root via adjacent prefixes or unrelated directories -> forbidden.
    for (const outside of [
      "/srv/work-evil",
      "/srv/work2",
      "/srv/working",
      "/srv/other",
      "/other/work",
    ]) {
      const h = harness();
      setupSsh(h, { targetDefault: "/srv/work", profileDefault: "/srv/work" });
      await expect(
        h.run("ensure_project_workspace", {
          projectId: "project-1",
          targetId: "ssh-1",
          guestWorkspacePath: outside,
        }),
      ).rejects.toMatchObject({
        code: "forbidden",
        details: { reason: "ssh_workspace_outside_target_root" },
      });
      expect(h.mocks.projects.bind).not.toHaveBeenCalled();
    }

    // Traversal, dot segments, duplicate separators, control chars, backslashes and hidden credential dirs.
    for (const bad of [
      "/srv",
      "/srv/work/../outside",
      "/srv/work/sub/../../outside",
      "/srv/work/./sub",
      "/srv/work//sub",
      "/srv/work/.ssh",
      "/srv/work/.ssh/keys",
      "/srv/work/.aws/creds",
      "/srv/work/.gnupg",
      "/srv/work/.kube",
      "/srv/work/.docker",
      "/srv/work/.config",
      "/srv/.ssh",
      "/srv/work/.hidden-dir/project",
      "/srv/work\\..\\outside",
      "/srv/work/evil\u0000dir",
    ]) {
      const h = harness();
      setupSsh(h, { targetDefault: "/srv/work", profileDefault: "/srv/work" });
      await expect(
        h.run("ensure_project_workspace", {
          projectId: "project-1",
          targetId: "ssh-1",
          guestWorkspacePath: bad,
        }),
      ).rejects.toMatchObject({ code: "validation_failed" });
      expect(h.mocks.projects.bind).not.toHaveBeenCalled();
      expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();
    }
  });

  it("refuses raced concurrent bindings that used a different directory", async () => {
    const h = harness();
    setupSsh(h, { targetDefault: "/srv/work", profileDefault: "/srv/work" });
    const racedDetail = makeProjectDetail("project-1", [
      { vmId: "ssh-1", guestWorkspacePath: "/srv/work/raced-other" },
    ]);
    h.mocks.projects.get
      .mockResolvedValueOnce(makeProjectDetail("project-1", []))
      .mockResolvedValueOnce(racedDetail)
      .mockResolvedValue(racedDetail);
    h.mocks.projects.bind.mockRejectedValueOnce(
      new PersistenceError("conflict", "该 VM 已绑定到项目"),
    );
    await expect(
      h.run("ensure_project_workspace", {
        projectId: "project-1",
        targetId: "ssh-1",
        guestWorkspacePath: "/srv/work/requested",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "binding_workspace_immutable" },
    });
    expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();
  });

  it("validates create_managed_vm guestWorkspacePath before creating a VM", async () => {
    const h = harness();
    await expect(
      h.run("create_managed_vm", {
        name: "bad",
        projectId: "project-1",
        guestWorkspacePath: "/etc/ssh-config",
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(h.mocks.vms.create).not.toHaveBeenCalled();
  });

  it("readiness allows safe subdirectories under both broker directory priorities and blocks out-of-root legacy bindings", async () => {
    const bindingPath = "/srv/work/apps/web";
    // Before binding-priority fix: broker workspaceRoot is target default root.
    const hBefore = harness();
    setupSsh(hBefore, {
      targetDefault: "/srv/work",
      existing: [{ vmId: "ssh-1", guestWorkspacePath: bindingPath }],
      contextRoot: "/srv/work",
      allowedRoots: ["/srv/work", "/tmp"],
    });
    const before = (await hBefore.run("check_execution_readiness", {
      targetId: "ssh-1",
      projectId: "project-1",
    })) as { ready: boolean; checks: Record<string, unknown>; blockers: unknown[] };
    expect(before.blockers).toEqual([]);
    expect(before.ready).toBe(true);
    expect(before.checks.workspaceMatches).toBe(true);

    // After binding-priority fix: broker workspaceRoot is binding subdir.
    const hAfter = harness();
    setupSsh(hAfter, {
      targetDefault: "/srv/work",
      existing: [{ vmId: "ssh-1", guestWorkspacePath: bindingPath }],
      contextRoot: bindingPath,
      allowedRoots: [bindingPath, "/srv/work", "/tmp"],
    });
    const after = (await hAfter.run("check_execution_readiness", {
      targetId: "ssh-1",
      projectId: "project-1",
    })) as { ready: boolean; checks: Record<string, unknown> };
    expect(after.ready).toBe(true);
    expect(after.checks.workspaceMatches).toBe(true);

    // Legacy DB binding outside authorized target default root -> blocked, user remediation.
    const hLegacy = harness();
    setupSsh(hLegacy, {
      targetDefault: "/srv/work",
      existing: [{ vmId: "ssh-1", guestWorkspacePath: "/srv/unrelated-legacy" }],
      contextRoot: "/srv/unrelated-legacy",
      allowedRoots: ["/srv/unrelated-legacy", "/tmp"],
    });
    const legacy = (await hLegacy.run("check_execution_readiness", {
      targetId: "ssh-1",
      projectId: "project-1",
    })) as { ready: boolean; blockers: Array<{ code: string; remediationTool: string | null }> };
    expect(legacy.ready).toBe(false);
    expect(legacy.blockers).toContainEqual(
      expect.objectContaining({ code: "workspace_outside_target_root", remediationTool: null }),
    );
  });
});

describe("check_execution_readiness", () => {
  it("never reports executionReady from DB power_state alone when real guest handshake fails", async () => {
    const h = harness();
    h.mocks.vms.get.mockResolvedValue(
      makeVmView(
        makeVmRecord({
          powerState: "running",
          provisioning: { state: "ready", message: null, startedAt: null },
        }),
      ),
    );
    h.mocks.guest.version.mockRejectedValue(
      new PersistenceError("unavailable", "connection refused 127.0.0.1:12345"),
    );
    const result = (await h.run("check_execution_readiness", { targetId: "vm-1" })) as {
      ready: boolean;
      executionReady: boolean;
      blockers: Array<{ code: string }>;
    };
    expect(result.ready).toBe(false);
    expect(result.executionReady).toBe(false);
    expect(result.blockers.map((b) => b.code)).toContain("guest_handshake_failed");

    h.mocks.guest.version.mockResolvedValue(makeHandshake());
    const healthy = (await h.run("check_execution_readiness", { targetId: "vm-1" })) as {
      ready: boolean;
      executionReady: boolean;
    };
    expect(healthy).toMatchObject({ ready: true, executionReady: true });
  });

  it("checks desktop capability, memory headroom and Agent profile/model admission", async () => {
    const h = harness();
    h.mocks.vms.get.mockResolvedValue(makeVmView(makeVmRecord({ edition: "server" })));
    h.mocks.guest.heartbeat.mockResolvedValue(makeHeartbeat({ desktopAvailable: false }));
    const serverDesktop = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
      requireDesktop: true,
    })) as { blockers: Array<{ code: string }> };
    expect(serverDesktop.blockers.map((b) => b.code)).toContain("target_has_no_desktop");

    h.mocks.vms.get.mockResolvedValue(makeVmView(makeVmRecord({ edition: "desktop" })));
    h.mocks.agentProfiles.get.mockResolvedValue({
      id: "offline-profile",
      name: "Offline",
      engineType: "pi-rpc",
      enabled: true,
      credentialMode: "direct",
      toolPolicy: "native",
      capabilities: [],
    });
    const offlineOnVm = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
      agentProfileId: "offline-profile",
    })) as { ready: boolean; blockers: Array<{ code: string }> };
    expect(offlineOnVm.ready).toBe(false);
    expect(offlineOnVm.blockers.map((b) => b.code)).toContain("offline_profile_requires_ssh");

    h.mocks.agentProfiles.get.mockResolvedValue({
      id: "text-only",
      name: "Text only",
      engineType: "pi-rpc",
      enabled: true,
      credentialMode: "broker",
      toolPolicy: "brokered",
      capabilities: [],
    });
    h.mocks.agentProfiles.resolveModel.mockResolvedValue({
      provider: { id: "p1" },
      model: { id: "text-model", input: ["text"] },
    });
    const textModelDesktop = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
      agentProfileId: "text-only",
    })) as { ready: boolean; blockers: Array<{ code: string }> };
    expect(textModelDesktop.blockers.map((b) => b.code)).toContain("model_capability_mismatch");

    const lowMem = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
      minMemoryBytes: 64 * GIB,
    })) as { ready: boolean; blockers: Array<{ code: string }> };
    expect(lowMem.blockers.map((b) => b.code)).toContain("target_memory_below_requirement");
  });

  it("checks SSH runtime health, workspace policy alignment, readOnly and memory", async () => {
    const h = harness();
    const sshRecord = makeVmRecord({
      id: "ssh-target-1",
      targetKind: "ssh",
      powerState: "running",
    });
    h.mocks.vms.get.mockResolvedValue(makeVmView(sshRecord, { ssh: makeSshInfo() }));
    h.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [
        { vmId: "ssh-target-1", guestWorkspacePath: "/home/worker/project" },
      ]),
    );
    const ok = (await h.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      projectId: "project-1",
    })) as { ready: boolean; checks: Record<string, unknown> };
    expect(ok.ready).toBe(true);
    expect(ok.checks).toMatchObject({
      handshakeVerified: true,
      workspaceMatches: true,
      projectBound: true,
    });
    expect(h.mocks.guest.version).not.toHaveBeenCalled();

    // Mismatched workspace root reported by business file policy context -> not ready.
    h.mocks.sshFiles.contextForTarget.mockResolvedValue({
      workspaceRoot: "/root",
      allowedRoots: ["/root", "/tmp"],
    });
    const mismatch = (await h.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      projectId: "project-1",
    })) as { ready: boolean; blockers: Array<{ code: string; remediationTool: string | null }> };
    expect(mismatch.ready).toBe(false);
    // Router never overwrites existing bindings, so remediation is a user action, not a tool.
    expect(
      mismatch.blockers.find((b) => b.code === "workspace_path_mismatch")?.remediationTool,
    ).toBeNull();

    // Read-only profile + requireWrite.
    h.mocks.sshFiles.contextForTarget.mockResolvedValue({
      workspaceRoot: "/home/worker/project",
      allowedRoots: ["/home/worker/project"],
    });
    h.mocks.sshProfiles.get.mockResolvedValue(makeProfile({ readOnly: true }));
    const readOnly = (await h.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      requireWrite: true,
    })) as { blockers: Array<{ code: string }> };
    expect(readOnly.blockers.map((b) => b.code)).toContain("ssh_profile_read_only");

    // Missing binding hint.
    h.mocks.projects.get.mockResolvedValue(makeProjectDetail("project-1", []));
    const unbound = (await h.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      projectId: "project-1",
    })) as { blockers: Array<{ code: string; remediationTool: string | null }> };
    expect(unbound.blockers).toContainEqual(
      expect.objectContaining({
        code: "project_not_bound",
        remediationTool: "ensure_project_workspace",
      }),
    );
  });

  it("checks SSH browser capability via the shared Worker browser preflight and exposes workspaceWritable", async () => {
    const h = harness();
    const sshRecord = makeVmRecord({
      id: "ssh-target-1",
      targetKind: "ssh",
      powerState: "running",
    });
    h.mocks.vms.get.mockResolvedValue(makeVmView(sshRecord, { ssh: makeSshInfo() }));
    h.mocks.agentProfiles.get.mockResolvedValue({
      id: "browser-profile",
      name: "Browser Agent",
      engineType: "pi-rpc",
      enabled: true,
      credentialMode: "broker",
      toolPolicy: "brokered",
      capabilities: ["browser"],
    });
    h.mocks.agentProfiles.resolveModel.mockResolvedValue({
      provider: { id: "p1" },
      model: { id: "m1", input: ["text", "image"] },
    });

    const ok = (await h.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      agentProfileId: "browser-profile",
    })) as { ready: boolean; checks: Record<string, unknown> };
    expect(ok.ready).toBe(true);
    expect(ok.checks).toMatchObject({ browserAvailable: true, workspaceWritable: true });
    expect(h.mocks.sshTargets.exec).toHaveBeenCalledTimes(1);
    expect(String(h.mocks.sshTargets.exec.mock.calls[0]![1])).toContain("chromium");

    h.mocks.sshTargets.exec.mockResolvedValue({ code: 1, stdout: "", stderr: "" });
    const missing = (await h.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      requireBrowser: true,
    })) as { ready: boolean; blockers: Array<{ code: string }>; checks: Record<string, unknown> };
    expect(missing.ready).toBe(false);
    expect(missing.checks.browserAvailable).toBe(false);
    expect(missing.blockers.map((b) => b.code)).toContain("browser_unavailable");
  });
});

describe("execution ensureWorkspaceReady compatibility (optional capability)", () => {
  type EnsureWorkspaceMock = ReturnType<typeof vi.fn>;

  function attachEnsureWorkspaceReady(
    h: ReturnType<typeof harness>,
    impl: (
      targetId: string,
      workspacePath?: string | null,
      options?: { create?: boolean },
    ) => Promise<unknown>,
  ): EnsureWorkspaceMock {
    const mock = vi.fn(impl);
    (h.mocks.sshTargets as unknown as Record<string, unknown>).ensureWorkspaceReady = mock;
    return mock;
  }

  function okResult(path: string) {
    return { targetId: "ssh-target-1", path, created: false, writable: true, noexec: false };
  }

  function setupSubdirSsh(h: ReturnType<typeof harness>, contextConnected = true) {
    const targetId = "ssh-target-1";
    const path = "/srv/work/apps/web";
    const record = makeVmRecord({
      id: targetId,
      targetKind: "ssh",
      osFamily: "linux",
      powerState: contextConnected ? "running" : "stopped",
    });
    const sshInfo = makeSshInfo({
      targetId,
      defaultWorkspacePath: "/srv/work",
      connectionPhase: contextConnected ? "connected" : "disconnected",
      workerRpcHealthy: contextConnected,
      desiredState: contextConnected ? "connected" : "disconnected",
    });
    h.mocks.vms.getRecord.mockResolvedValue(record);
    h.mocks.vms.get.mockResolvedValue(makeVmView(record, { ssh: sshInfo }));
    h.mocks.sshTargets.getInfo.mockResolvedValue(sshInfo);
    h.mocks.sshProfiles.get.mockResolvedValue(makeProfile({ defaultWorkspacePath: "/srv/work" }));
    h.mocks.projects.get.mockImplementation(async (id: string) =>
      makeProjectDetail(id, [{ vmId: targetId, guestWorkspacePath: path }]),
    );
    h.mocks.sshFiles.contextForTarget.mockResolvedValue({
      workspaceRoot: path,
      allowedRoots: [path, "/srv/work", "/tmp"],
    });
    return { targetId, path };
  }

  it("connect_saved_ssh_target binds before connect, then ensures subdir with create:true bound to service", async () => {
    const h = harness();
    const { targetId, path } = setupSubdirSsh(h, true);
    // Pre-connect target is disconnected; post-start returns connected.
    h.mocks.sshTargets.getInfo
      .mockResolvedValueOnce(
        makeSshInfo({
          targetId,
          defaultWorkspacePath: "/srv/work",
          connectionPhase: "disconnected",
          workerRpcHealthy: false,
        }),
      )
      .mockResolvedValue(makeSshInfo({ targetId, defaultWorkspacePath: "/srv/work" }));
    h.mocks.projects.get
      .mockResolvedValueOnce(makeProjectDetail("project-1", []))
      .mockImplementation(async (id: string) =>
        makeProjectDetail(id, [{ vmId: targetId, guestWorkspacePath: path }]),
      );

    const mock = attachEnsureWorkspaceReady(h, async function (
      this: unknown,
      _tId: string,
      wsPath?: string | null,
    ) {
      expect(this).toBe(h.mocks.deps.sshTargets);
      return okResult(wsPath ?? "/srv/work");
    } as never);

    const result = (await h.run("connect_saved_ssh_target", {
      profileId: "ssh-profile-1",
      projectId: "project-1",
      guestWorkspacePath: path,
    })) as Record<string, unknown>;

    expect(mock).toHaveBeenCalledWith(targetId, path, {
      create: true,
      ensureConnected: false,
    });
    expect(result).toMatchObject({
      connected: true,
      ready: true,
      workspaceProbe: { path, writable: true, noexec: false },
    });
    expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();
  });

  it("connect_saved_ssh_target fails explicitly on noexec even when ensureWorkspaceReady returns writable:true", async () => {
    const h = harness();
    setupSubdirSsh(h, true);
    h.mocks.sshTargets.getInfo
      .mockResolvedValueOnce(
        makeSshInfo({
          targetId: "ssh-target-1",
          defaultWorkspacePath: "/srv/work",
          connectionPhase: "disconnected",
          workerRpcHealthy: false,
        }),
      )
      .mockResolvedValue(
        makeSshInfo({ targetId: "ssh-target-1", defaultWorkspacePath: "/srv/work" }),
      );
    h.mocks.projects.get
      .mockResolvedValueOnce(makeProjectDetail("project-1", []))
      .mockImplementation(async (id: string) =>
        makeProjectDetail(id, [{ vmId: "ssh-target-1", guestWorkspacePath: "/srv/work/apps/web" }]),
      );
    const mock = attachEnsureWorkspaceReady(h, async () => ({
      targetId: "ssh-target-1",
      path: "/srv/work/apps/web",
      created: false,
      writable: true, // execution's ensureWorkspaceReady does not throw on noexec
      noexec: true,
    }));

    await expect(
      h.run("connect_saved_ssh_target", {
        profileId: "ssh-profile-1",
        projectId: "project-1",
        guestWorkspacePath: "/srv/work/apps/web",
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      details: { reason: "workspace_noexec" },
    });
    expect(mock).toHaveBeenCalledWith("ssh-target-1", "/srv/work/apps/web", {
      create: true,
      ensureConnected: false,
    });
    expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();
  });

  it("connect_saved_ssh_target propagates remote unwritable directory failure without warning-only pass", async () => {
    const h = harness();
    setupSubdirSsh(h, true);
    h.mocks.sshTargets.getInfo
      .mockResolvedValueOnce(
        makeSshInfo({
          targetId: "ssh-target-1",
          defaultWorkspacePath: "/srv/work",
          connectionPhase: "disconnected",
          workerRpcHealthy: false,
        }),
      )
      .mockResolvedValue(
        makeSshInfo({ targetId: "ssh-target-1", defaultWorkspacePath: "/srv/work" }),
      );
    h.mocks.projects.get
      .mockResolvedValueOnce(makeProjectDetail("project-1", []))
      .mockImplementation(async (id: string) =>
        makeProjectDetail(id, [{ vmId: "ssh-target-1", guestWorkspacePath: "/srv/work/apps/web" }]),
      );
    attachEnsureWorkspaceReady(h, async () => {
      throw new PersistenceError(
        "validation_failed",
        "远端工作目录不可用（/srv/work/apps/web）：目录不可写",
      );
    });
    await expect(
      h.run("connect_saved_ssh_target", {
        profileId: "ssh-profile-1",
        projectId: "project-1",
        guestWorkspacePath: "/srv/work/apps/web",
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      details: { reason: "workspace_not_writable" },
    });
    expect(h.mocks.projects.updateBinding).not.toHaveBeenCalled();
  });

  it("ensure_project_workspace probes connected targets with create:true and skips remote probe when disconnected", async () => {
    const hConn = harness();
    const { targetId, path } = setupSubdirSsh(hConn, true);
    hConn.mocks.projects.get.mockImplementation(async (id: string) => makeProjectDetail(id, []));
    hConn.mocks.projects.bind.mockImplementation(
      async (projectId: string, input: { vmId: string; guestWorkspacePath: string }) =>
        makeProjectDetail(projectId, [
          { vmId: input.vmId, guestWorkspacePath: input.guestWorkspacePath },
        ]),
    );
    const connMock = attachEnsureWorkspaceReady(hConn, async (_t, wsPath) =>
      okResult(String(wsPath)),
    );
    const res = (await hConn.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId,
      guestWorkspacePath: path,
    })) as { workspaceProbe: Record<string, unknown> | null; ready: boolean };
    expect(res.workspaceProbe).toMatchObject({ writable: true, noexec: false });
    expect(connMock).toHaveBeenCalledWith(targetId, path, {
      create: true,
      ensureConnected: false,
    });

    const hDisc = harness();
    const disc = setupSubdirSsh(hDisc, false);
    hDisc.mocks.projects.get.mockImplementation(async (id: string) => makeProjectDetail(id, []));
    const discMock = attachEnsureWorkspaceReady(hDisc, async (_t, wsPath) =>
      okResult(String(wsPath)),
    );
    await hDisc.run("ensure_project_workspace", {
      projectId: "project-1",
      targetId: disc.targetId,
      guestWorkspacePath: disc.path,
    });
    expect(discMock).not.toHaveBeenCalled();
  });

  it("prepare_execution_target ensures an already-bound subdir on connected SSH targets", async () => {
    const h = harness();
    const { targetId, path } = setupSubdirSsh(h, true);
    const mock = attachEnsureWorkspaceReady(h, async (_t, wsPath) => okResult(String(wsPath)));
    const result = (await h.run("prepare_execution_target", {
      targetId,
      projectId: "project-1",
    })) as { workspaceProbe: Record<string, unknown> | null; ready: boolean };
    expect(mock).toHaveBeenCalledWith(targetId, path, {
      create: true,
      ensureConnected: false,
    });
    expect(result.workspaceProbe).toMatchObject({ writable: true, noexec: false });
    expect(result.ready).toBe(true);
  });

  it("check_execution_readiness probes with create:false and flags workspace_noexec or workspace_not_writable without throwing", async () => {
    const hOk = harness();
    const { targetId, path } = setupSubdirSsh(hOk, true);
    const okMock = attachEnsureWorkspaceReady(hOk, async (_t, wsPath) => okResult(String(wsPath)));
    const ok = (await hOk.run("check_execution_readiness", {
      targetId,
      projectId: "project-1",
    })) as {
      ready: boolean;
      workspaceProbe: Record<string, unknown>;
      checks: Record<string, unknown>;
    };
    expect(ok.ready).toBe(true);
    expect(ok.checks.workspaceWritable).toBe(true);
    expect(ok.workspaceProbe).toMatchObject({ checked: true, writable: true, noexec: false });
    expect(okMock).toHaveBeenCalledTimes(1);
    expect(okMock).toHaveBeenCalledWith(targetId, path, {
      create: false,
      ensureConnected: false,
    });

    const hNoexec = harness();
    const ne = setupSubdirSsh(hNoexec, true);
    attachEnsureWorkspaceReady(hNoexec, async () => ({
      ...okResult("/srv/work/apps/web"),
      writable: true,
      noexec: true,
    }));
    const noexec = (await hNoexec.run("check_execution_readiness", {
      targetId: ne.targetId,
      projectId: "project-1",
    })) as {
      ready: boolean;
      blockers: Array<{ code: string; remediationTool: string | null }>;
      checks: Record<string, unknown>;
    };
    expect(noexec.ready).toBe(false);
    expect(noexec.checks.workspaceWritable).toBe(false);
    expect(noexec.blockers).toContainEqual(
      expect.objectContaining({ code: "workspace_noexec", remediationTool: null }),
    );

    const hUnwritable = harness();
    const uw = setupSubdirSsh(hUnwritable, true);
    attachEnsureWorkspaceReady(hUnwritable, async () => {
      throw new PersistenceError("validation_failed", "远端工作目录不可用：目录不存在");
    });
    const unwritable = (await hUnwritable.run("check_execution_readiness", {
      targetId: uw.targetId,
      projectId: "project-1",
    })) as {
      ready: boolean;
      blockers: Array<{ code: string; remediationTool: string | null }>;
      checks: Record<string, unknown>;
    };
    expect(unwritable.ready).toBe(false);
    expect(unwritable.checks.workspaceWritable).toBe(false);
    expect(unwritable.blockers).toContainEqual(
      expect.objectContaining({
        code: "workspace_not_writable",
        remediationTool: "prepare_execution_target",
      }),
    );
  });

  it("never probes out-of-root legacy bindings or disconnected targets even when capability exists", async () => {
    const hLegacy = harness();
    setupSubdirSsh(hLegacy, true);
    hLegacy.mocks.sshFiles.contextForTarget.mockResolvedValue({
      workspaceRoot: "/srv/unrelated",
      allowedRoots: ["/srv/unrelated", "/tmp"],
    });
    hLegacy.mocks.vms.get.mockImplementation(async () => {
      const record = makeVmRecord({
        id: "ssh-target-1",
        targetKind: "ssh",
        osFamily: "linux",
      });
      return makeVmView(record, {
        ssh: makeSshInfo({ targetId: "ssh-target-1", defaultWorkspacePath: "/srv/work" }),
      });
    });
    hLegacy.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [
        { vmId: "ssh-target-1", guestWorkspacePath: "/srv/unrelated" },
      ]),
    );
    const legacyMock = attachEnsureWorkspaceReady(hLegacy, async () => okResult("/srv/unrelated"));
    const legacy = (await hLegacy.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      projectId: "project-1",
    })) as { blockers: Array<{ code: string }> };
    expect(legacy.blockers.map((b) => b.code)).toContain("workspace_outside_target_root");
    expect(legacyMock).not.toHaveBeenCalled();

    const hDisc = harness();
    setupSubdirSsh(hDisc, false);
    const discMock = attachEnsureWorkspaceReady(hDisc, async () => okResult("/srv/work/apps/web"));
    const disc = (await hDisc.run("check_execution_readiness", {
      targetId: "ssh-target-1",
      projectId: "project-1",
    })) as { blockers: Array<{ code: string }> };
    expect(disc.blockers.map((b) => b.code)).toContain("ssh_not_connected");
    expect(discMock).not.toHaveBeenCalled();
  });
});

describe("local VM execution self-check alignment with VmService.verifyExecution", () => {
  type VerifyExecutionMock = ReturnType<typeof vi.fn>;

  function attachVerifyExecution(
    h: ReturnType<typeof harness>,
    impl: (id: string) => Promise<unknown>,
  ): VerifyExecutionMock {
    const mock = vi.fn(impl);
    (h.mocks.vms as unknown as Record<string, unknown>).verifyExecution = mock;
    return mock;
  }

  interface SelfCheckView {
    ready: boolean;
    executionReady: boolean;
    checks: Record<string, unknown>;
    executionSelfCheck: Record<string, unknown> | null;
    blockers: Array<{ code: string; remediationTool: string | null }>;
  }

  it("verifies an otherwise-ready local VM via verifyExecution bound to VmService", async () => {
    const h = harness();
    h.mocks.projects.get.mockResolvedValue(
      makeProjectDetail("project-1", [
        { vmId: "vm-1", guestWorkspacePath: "/home/aib-worker/workspace" },
      ]),
    );
    const mock = attachVerifyExecution(h, async function (this: unknown, id: string) {
      expect(this).toBe(h.mocks.deps.vms);
      expect(id).toBe("vm-1");
      return {
        ok: true,
        protocolVersion: "1.2.3",
        engineVersion: "0.7.0",
        // Extra fields must be stripped, never spread into tool output.
        screenshot: { dataBase64: "iVBORw0KGgoAAAANSUhEUg" },
      };
    });

    const result = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
      projectId: "project-1",
    })) as SelfCheckView;

    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith("vm-1");
    expect(result.ready).toBe(true);
    expect(result.executionReady).toBe(true);
    expect(result.checks.workerRpcVerified).toBe(true);
    expect(result.executionSelfCheck).toEqual({
      checked: true,
      passed: true,
      ok: true,
      protocolVersion: "1.2.3",
      engineVersion: "0.7.0",
      workerRpcVerified: true,
    });
    const serialized = JSON.stringify(result);
    // Existing boolean capability flags (capabilities.screenshot: true) are preserved;
    // no screenshot object, base64 or image payload is ever returned.
    expect(Object.keys(result.executionSelfCheck ?? {})).not.toContain("screenshot");
    expect(Object.keys(result.executionSelfCheck ?? {})).not.toContain("dataBase64");
    expect(serialized).not.toContain("dataBase64");
    expect(serialized).not.toContain("iVBORw0KGgo");
    expect(serialized).not.toContain("data:image");
    expect(
      (result as unknown as { capabilities: Record<string, unknown> }).capabilities.screenshot,
    ).toBe(true);
  });

  it("blocks executionReady on self-check failure and redacts tokens, host token paths and details", async () => {
    const h = harness();
    attachVerifyExecution(h, async () => {
      throw new PersistenceError(
        "unavailable",
        "Worker RPC 握手未通过：Bearer sk-secretvalue-1234567890 failed opening C:\\Users\\alice\\data\\vms\\vm-1\\worker-rpc.token (token=abc123456789secret)",
        {
          verificationCode: "worker_handshake_failed",
          retryable: true,
          token: "leak-me-not",
          dataBase64: "iVBORw0KGgoAAAA",
          storageRoot: "C:\\secret\\root",
        },
      );
    });

    const result = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
    })) as SelfCheckView;

    expect(result.ready).toBe(false);
    expect(result.executionReady).toBe(false);
    expect(result.checks.workerRpcVerified).toBe(false);
    // All other checks passed: this single blocker is what flipped ready to false.
    expect(result.blockers).toEqual([
      expect.objectContaining({
        code: "execution_selfcheck_failed",
        remediationTool: "check_execution_readiness",
      }),
    ]);
    expect(result.executionSelfCheck).toMatchObject({
      checked: true,
      passed: false,
      ok: false,
      verificationCode: "worker_handshake_failed",
      retryable: true,
      workerRpcVerified: false,
    });

    const serialized = JSON.stringify(result);
    for (const forbidden of [
      "sk-secretvalue",
      "abc123456789secret",
      "leak-me-not",
      "worker-rpc.token",
      "alice",
      "C:",
      "Users",
      "dataBase64",
      "iVBORw0KGgo",
      "storageRoot",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("blocks non-retryable version incompatibility without suggesting retry polling", async () => {
    const h = harness();
    attachVerifyExecution(h, async () => {
      throw new PersistenceError(
        "conflict",
        "Worker 版本不兼容：要求 Pi 1 / Session 1，Guest 为 0.6 / 0.5",
        { verificationCode: "worker_version_incompatible", retryable: false },
      );
    });
    const result = (await h.run("check_execution_readiness", {
      targetId: "vm-1",
    })) as SelfCheckView;
    expect(result.ready).toBe(false);
    expect(result.executionReady).toBe(false);
    expect(result.blockers).toContainEqual(
      expect.objectContaining({
        code: "execution_selfcheck_failed",
        remediationTool: null,
      }),
    );
    expect(result.executionSelfCheck).toMatchObject({
      passed: false,
      verificationCode: "worker_version_incompatible",
      retryable: false,
    });
  });

  it("treats non-ok structured return as blocking and never leaks screenshot/base64 or error payload", async () => {
    const hFail = harness();
    attachVerifyExecution(hFail, async () => ({
      ok: false,
      error:
        "handshake failed token=tokensecret123456 body=data:image/png;base64,iVBORw0KGgoAAAANSUhEUg",
      screenshot: { dataBase64: "iVBORw0KGgo" },
    }));
    const failResult = (await hFail.run("check_execution_readiness", {
      targetId: "vm-1",
    })) as SelfCheckView;
    expect(failResult.ready).toBe(false);
    expect(failResult.executionReady).toBe(false);
    expect(failResult.checks.workerRpcVerified).toBe(false);
    expect(failResult.blockers.map((b) => b.code)).toContain("execution_selfcheck_failed");
    const serialized = JSON.stringify(failResult);
    for (const forbidden of ["iVBORw0KGgo", "data:image", "tokensecret123456", "dataBase64"]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(Object.keys(failResult.executionSelfCheck ?? {})).not.toContain("screenshot");
    expect(Object.keys(failResult.executionSelfCheck ?? {})).not.toContain("dataBase64");
  });

  it("stays compatible when method is absent, never runs on SSH, and skips already-not-ready local VMs", async () => {
    // 1) Standalone branch without verifyExecution on vms: unchanged local readiness.
    const hStandalone = harness();
    const standalone = (await hStandalone.run("check_execution_readiness", {
      targetId: "vm-1",
    })) as SelfCheckView;
    expect(standalone.ready).toBe(true);
    expect(standalone.checks.workerRpcVerified).toBeNull();
    expect(standalone.executionSelfCheck).toBeNull();

    // 2) SSH targets never call VmService.verifyExecution.
    const hSsh = harness();
    attachVerifyExecution(hSsh, async () => ({ ok: true }));
    const sshRecord = makeVmRecord({
      id: "ssh-target-1",
      targetKind: "ssh",
      powerState: "running",
    });
    hSsh.mocks.vms.get.mockResolvedValue(makeVmView(sshRecord, { ssh: makeSshInfo() }));
    const ssh = (await hSsh.run("check_execution_readiness", {
      targetId: "ssh-target-1",
    })) as SelfCheckView;
    expect(ssh.ready).toBe(true);
    expect(ssh.checks.workerRpcVerified).toBeNull();
    expect(hSsh.mocks.vms.get).toHaveBeenCalledWith("ssh-target-1");
    const sshVerifyMock = (hSsh.mocks.vms as unknown as Record<string, unknown>)
      .verifyExecution as VerifyExecutionMock;
    expect(sshVerifyMock).not.toHaveBeenCalled();

    // 3a) Stopped VM fails existing vm_not_running check and does not run self-check.
    const hStopped = harness();
    const stoppedMock = attachVerifyExecution(hStopped, async () => ({ ok: true }));
    hStopped.mocks.vms.get.mockResolvedValue(makeVmView(makeVmRecord({ powerState: "stopped" })));
    const stopped = (await hStopped.run("check_execution_readiness", {
      targetId: "vm-1",
    })) as SelfCheckView;
    expect(stopped.ready).toBe(false);
    expect(stopped.blockers.map((b) => b.code)).toContain("vm_not_running");
    expect(stoppedMock).not.toHaveBeenCalled();

    // 3b) Guest handshake failure blocks without running self-check.
    const hHandshake = harness();
    const handshakeMock = attachVerifyExecution(hHandshake, async () => ({ ok: true }));
    hHandshake.mocks.guest.version.mockRejectedValue(
      new PersistenceError("unavailable", "guest unreachable"),
    );
    const handshakeFailed = (await hHandshake.run("check_execution_readiness", {
      targetId: "vm-1",
    })) as SelfCheckView;
    expect(handshakeFailed.ready).toBe(false);
    expect(handshakeFailed.blockers.map((b) => b.code)).toContain("guest_handshake_failed");
    expect(handshakeMock).not.toHaveBeenCalled();

    // 3c) Other blockers are preserved even if a verifyExecution mock would return ok.
    const hOther = harness();
    const otherMock = attachVerifyExecution(hOther, async () => ({ ok: true }));
    hOther.mocks.vms.get.mockResolvedValue(makeVmView(makeVmRecord(), { ssh: null }));
    hOther.mocks.guest.heartbeat.mockResolvedValue(makeHeartbeat({ desktopAvailable: false }));
    const desktopFail = (await hOther.run("check_execution_readiness", {
      targetId: "vm-1",
      requireDesktop: true,
    })) as SelfCheckView;
    expect(desktopFail.ready).toBe(false);
    expect(desktopFail.blockers.map((b) => b.code)).toContain("desktop_not_ready");
    expect(otherMock).not.toHaveBeenCalled();
  });

  it("surfaces self-check failure through prepare_execution_target readiness", async () => {
    const h = harness();
    attachVerifyExecution(h, async () => {
      throw new PersistenceError("conflict", "Worker RPC 握手未通过：401 Unauthorized", {
        verificationCode: "worker_handshake_failed",
        retryable: false,
      });
    });
    const result = (await h.run("prepare_execution_target", { targetId: "vm-1" })) as {
      prepared: boolean;
      ready: boolean;
      started: boolean;
      readiness: SelfCheckView;
    };
    expect(h.mocks.vms.start).not.toHaveBeenCalled();
    expect(result.started).toBe(false);
    expect(result.prepared).toBe(false);
    expect(result.ready).toBe(false);
    expect(result.readiness.ready).toBe(false);
    expect(result.readiness.blockers.map((b) => b.code)).toContain("execution_selfcheck_failed");
  });
});
