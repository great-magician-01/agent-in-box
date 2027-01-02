// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentPerformanceMetrics,
  AgentPerformanceResponse,
  AgentProfileRecord,
  AgentRoutingRange,
  CredentialKind,
  CredentialSaveRequest,
  DesktopBridge,
  DesktopCredentialStatus,
  ModelConfigurationView,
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
    agentProfiles: vi.fn(),
    agentRoutingPerformance: vi.fn(),
    createAgentProfile: vi.fn(),
    updateAgentProfile: vi.fn(),
    deleteAgentProfile: vi.fn(),
    modelConfiguration: vi.fn(),
    bridge: { current: null as DesktopBridge | null },
  };
});

vi.mock("./desktop", () => ({
  desktopBridge: () => mocks.bridge.current,
}));

vi.mock("./api", () => ({
  api: {
    agentProfiles: mocks.agentProfiles,
    agentRoutingPerformance: mocks.agentRoutingPerformance,
    createAgentProfile: mocks.createAgentProfile,
    updateAgentProfile: mocks.updateAgentProfile,
    deleteAgentProfile: mocks.deleteAgentProfile,
    modelConfiguration: mocks.modelConfiguration,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { AgentProfiles } from "./AgentProfiles";

function profile(overrides: Partial<AgentProfileRecord> = {}): AgentProfileRecord {
  return {
    id: "profile-1",
    name: "自定义档案",
    engineType: "codex",
    enabled: true,
    modelSource: "custom",
    providerId: "gateway-a",
    modelId: "model-a1",
    credentialMode: "broker",
    credentialRef: null,
    toolPolicy: "brokered",
    capabilities: ["file_write", "computer_use"],
    costTier: "medium",
    memoryEstimateBytes: 256 * 1024 * 1024,
    description: "用于日常任务",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function builtinProfile(overrides: Partial<AgentProfileRecord> = {}): AgentProfileRecord {
  return profile({
    id: "pi-default",
    name: "Pi 默认档案",
    engineType: "pi-rpc",
    modelSource: "follow_router",
    providerId: null,
    modelId: null,
    costTier: null,
    memoryEstimateBytes: 0,
    capabilities: [],
    description: null,
    ...overrides,
  });
}

function modelConfig(): ModelConfigurationView {
  return {
    providers: [
      {
        id: "gateway-a",
        baseUrl: "https://a.example/v1",
        api: "openai-completions",
        credentialProviderId: "gateway-a",
        credentialCapability: "scoped",
        models: [{ id: "model-a1", name: "Model A1" }],
        enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "gateway-b",
        baseUrl: "https://b.example/v1",
        api: "openai-completions",
        credentialProviderId: "gateway-b",
        credentialCapability: "main_only",
        models: [{ id: "model-b1" }, { id: "model-b2", name: "Model B2" }],
        enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    selection: { worker: null, router: null },
    routerLockedByEnv: false,
  };
}

function performanceResponse(
  groups: AgentPerformanceMetrics[] = [],
  range: AgentRoutingRange = "30d",
): AgentPerformanceResponse {
  return {
    dimension: "profile",
    range,
    generatedAt: "2026-01-02T00:00:00.000Z",
    groups,
  };
}

function performanceMetrics(
  overrides: Partial<AgentPerformanceMetrics> = {},
): AgentPerformanceMetrics {
  return {
    key: "profile-1",
    label: "自定义档案",
    detail: null,
    tasksTotal: 12,
    tasksCompleted: 9,
    tasksFailed: 2,
    tasksBlocked: 1,
    acceptanceRate: 0.75,
    reworkRate: 0.25,
    avgTaskDurationMs: 90_000,
    modelRequests: 40,
    modelSuccessRate: 0.985,
    avgModelDurationMs: 1200,
    tokensTotal: 12000,
    humanTakeoverRate: null,
    lastTaskAt: "2026-01-01T08:30:00.000Z",
    ...overrides,
  };
}

function factValue(scope: HTMLElement, label: string): string {
  const dt = within(scope).getByText(label);
  expect(dt.tagName).toBe("DT");
  return dt.nextElementSibling?.textContent ?? "";
}

function chooseOption(triggerLabel: string, optionText: string): void {
  fireEvent.click(screen.getByLabelText(triggerLabel));
  const option = screen
    .getAllByRole("option")
    .find((candidate) => candidate.textContent?.includes(optionText));
  expect(option).toBeTruthy();
  fireEvent.click(option as HTMLElement);
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

function credentialStatus(
  providers: Array<{ kind: CredentialKind; providerId: string }> = [],
): DesktopCredentialStatus {
  return {
    secureStorageAvailable: true,
    storageBackend: "dpapi",
    message: null,
    providers: providers.map((item) => ({
      ...item,
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
  };
}

function bridgeWith(initial: DesktopCredentialStatus): {
  bridge: DesktopBridge;
  status: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
} {
  let state = initial;
  const status = vi.fn(async () => state);
  const save = vi.fn(async (request: CredentialSaveRequest) => {
    state = credentialStatus([
      ...state.providers.map((item) => ({ kind: item.kind, providerId: item.providerId })),
      { kind: request.kind, providerId: request.providerId },
    ]);
    return state;
  });
  const remove = vi.fn(async (kind: CredentialKind, providerId: string) => {
    state = credentialStatus(
      state.providers
        .filter((item) => !(item.kind === kind && item.providerId === providerId))
        .map((item) => ({ kind: item.kind, providerId: item.providerId })),
    );
    return state;
  });
  return {
    bridge: { credentials: { status, save, remove } } as unknown as DesktopBridge,
    status,
    save,
    remove,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.bridge.current = null;
  localStorage.clear();
  mocks.agentProfiles.mockResolvedValue([builtinProfile(), profile()]);
  mocks.modelConfiguration.mockResolvedValue(modelConfig());
  mocks.agentRoutingPerformance.mockResolvedValue(performanceResponse());
});

afterEach(() => {
  cleanup();
});

describe("AgentProfiles", () => {
  it("renders profile facts and protects the built-in profile controls", async () => {
    render(<AgentProfiles />);
    await screen.findByText("Pi 默认档案");

    const builtinCard = screen
      .getByText("Pi 默认档案")
      .closest(".agent-profile-card") as HTMLElement;
    expect(within(builtinCard).getByText("内置")).toBeTruthy();
    expect(within(builtinCard).getByText("Pi RPC")).toBeTruthy();
    expect(within(builtinCard).getByText("跟随 Router")).toBeTruthy();
    expect(within(builtinCard).getByText("未测量")).toBeTruthy();
    expect(
      within(builtinCard).getByText("内置默认档案不能删除、停用或更改引擎类型；其余配置仍可编辑。"),
    ).toBeTruthy();
    const builtinDelete = within(builtinCard).getByRole("button", {
      name: /删除/,
    }) as HTMLButtonElement;
    expect(builtinDelete.disabled).toBe(true);
    expect(builtinDelete.title).toBe("内置默认档案不能删除");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    expect(within(customCard).getByText("Codex")).toBeTruthy();
    expect(within(customCard).getByText("自定义网关 · gateway-a / model-a1")).toBeTruthy();
    expect(within(customCard).getByText("已启用")).toBeTruthy();
    expect(within(customCard).getByText("中")).toBeTruthy();
    expect(within(customCard).getByText("256 MiB")).toBeTruthy();
    expect(within(customCard).getByText("file_write、computer_use")).toBeTruthy();
    expect(
      (within(customCard).getByRole("button", { name: /删除/ }) as HTMLButtonElement).disabled,
    ).toBe(false);

    // Editing the built-in profile locks engine and enabled controls with an explanation.
    fireEvent.click(within(builtinCard).getByRole("button", { name: /编辑/ }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("引擎类型") as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("启用该档案") as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByText("内置默认档案不能更改引擎类型。")).toBeTruthy();
    expect(within(dialog).getByText("内置默认档案不能停用。")).toBeTruthy();
  });

  it("creates a custom-model profile through the form", async () => {
    mocks.agentProfiles.mockResolvedValue([builtinProfile()]);
    mocks.createAgentProfile.mockResolvedValue(
      profile({ id: "created", name: "新档案", engineType: "claude-code" }),
    );
    render(<AgentProfiles />);
    await screen.findByText("Pi 默认档案");

    fireEvent.click(screen.getByRole("button", { name: /新建档案/ }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("档案名称"), {
      target: { value: "新档案" },
    });
    chooseOption("引擎类型", "Claude Code");
    chooseOption("模型来源", "自定义网关");
    chooseOption("模型服务商", "gateway-b");
    chooseOption("模型", "Model B2");
    chooseOption("凭据模式", "Worker 直接使用凭据");
    chooseOption("工具策略", "使用引擎原生工具");
    chooseOption("成本等级", "高");
    fireEvent.change(within(dialog).getByLabelText("内存估算（MiB）"), {
      target: { value: "512" },
    });
    fireEvent.change(within(dialog).getByLabelText("能力标签（逗号分隔）"), {
      target: { value: "computer_use, file_write, computer_use" },
    });
    fireEvent.change(within(dialog).getByLabelText("描述（可选）"), {
      target: { value: "用于长任务" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建档案" }));

    await waitFor(() => expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.createAgentProfile.mock.calls[0]?.[0]).toEqual({
      name: "新档案",
      engineType: "claude-code",
      enabled: true,
      modelSource: "custom",
      providerId: "gateway-b",
      modelId: "model-b2",
      credentialMode: "direct",
      toolPolicy: "native",
      capabilities: ["computer_use", "file_write"],
      costTier: "high",
      memoryEstimateBytes: 512 * 1024 * 1024,
      description: "用于长任务",
      credentialRef: expect.stringMatching(/^subkey-[0-9a-f]{8}$/),
    });
  });

  it("validates draft input before creating a profile", async () => {
    mocks.agentProfiles.mockResolvedValue([builtinProfile()]);
    render(<AgentProfiles />);
    await screen.findByText("Pi 默认档案");

    fireEvent.click(screen.getByRole("button", { name: /新建档案/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("档案名称"), { target: { value: "   " } });
    fireEvent.change(within(dialog).getByLabelText("能力标签（逗号分隔）"), {
      target: { value: "Bad Tag" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建档案" }));
    expect(await within(dialog).findByText("请填写档案名称")).toBeTruthy();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText("档案名称"), { target: { value: "测试" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建档案" }));
    expect(await within(dialog).findByText(/能力标签无效/)).toBeTruthy();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();
  });

  it("edits an existing profile and sends the full payload", async () => {
    mocks.updateAgentProfile.mockResolvedValue(profile({ name: "改名档案" }));
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    fireEvent.click(within(customCard).getByRole("button", { name: /编辑/ }));
    const dialog = await screen.findByRole("dialog");

    expect((within(dialog).getByLabelText("档案名称") as HTMLInputElement).value).toBe(
      "自定义档案",
    );
    expect((within(dialog).getByLabelText("内存估算（MiB）") as HTMLInputElement).value).toBe(
      "256",
    );

    fireEvent.change(within(dialog).getByLabelText("档案名称"), {
      target: { value: "改名档案" },
    });
    chooseOption("模型来源", "跟随 Router");
    fireEvent.change(within(dialog).getByLabelText("内存估算（MiB）"), {
      target: { value: "" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));

    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgentProfile.mock.calls[0]?.[0]).toBe("profile-1");
    expect(mocks.updateAgentProfile.mock.calls[0]?.[1]).toEqual({
      name: "改名档案",
      engineType: "codex",
      enabled: true,
      modelSource: "follow_router",
      providerId: null,
      modelId: null,
      credentialMode: "broker",
      credentialRef: null,
      toolPolicy: "brokered",
      capabilities: ["file_write", "computer_use"],
      costTier: "medium",
      memoryEstimateBytes: 0,
      description: "用于日常任务",
    });
  });

  it("requires confirmation before deleting a non-builtin profile", async () => {
    mocks.deleteAgentProfile.mockResolvedValue({ deleted: true });
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    fireEvent.click(within(customCard).getByRole("button", { name: /删除/ }));
    expect(mocks.deleteAgentProfile).not.toHaveBeenCalled();

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("自定义档案");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除档案" }));
    await waitFor(() => expect(mocks.deleteAgentProfile).toHaveBeenCalledWith("profile-1"));
  });

  async function openCustomEditor(): Promise<HTMLElement> {
    await screen.findByText("自定义档案");
    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    fireEvent.click(within(customCard).getByRole("button", { name: /编辑/ }));
    return screen.findByRole("dialog");
  }

  it("hides the subkey section for a non-direct profile", async () => {
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();

    expect(within(dialog).queryByLabelText("子密钥名称")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "保存子密钥" })).toBeNull();
    expect(within(dialog).queryByText(/子密钥/)).toBeNull();
    expect(within(dialog).queryByText(/主密钥/)).toBeNull();
  });

  it("suggests a credential reference when a new direct profile is started", async () => {
    mocks.agentProfiles.mockResolvedValue([builtinProfile()]);
    render(<AgentProfiles />);
    await screen.findByText("Pi 默认档案");

    fireEvent.click(screen.getByRole("button", { name: /新建档案/ }));
    const dialog = await screen.findByRole("dialog");
    chooseOption("凭据模式", "Worker 直接使用凭据");

    const refInput = within(dialog).getByLabelText("子密钥名称") as HTMLInputElement;
    expect(refInput.value).toMatch(/^subkey-[0-9a-f]{8}$/);
    fireEvent.change(refInput, { target: { value: "my-key" } });
    expect(refInput.value).toBe("my-key");
  });

  it("shows the subkey section and main-key warning for a direct profile", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    ]);
    const fake = bridgeWith(credentialStatus());
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();

    expect((within(dialog).getByLabelText("子密钥名称") as HTMLInputElement).value).toBe(
      "subkey-a1b2c3d4",
    );
    const secretInput = within(dialog).getByLabelText("子密钥") as HTMLInputElement;
    expect(secretInput.getAttribute("type")).toBe("password");
    expect(secretInput.value).toBe("");
    expect(within(dialog).getByRole("button", { name: "保存子密钥" })).toBeTruthy();
    expect(within(dialog).getByText("尚未保存子密钥")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "还没有配置子密钥：直连时会把服务商的主密钥交给云端进程使用（不会写入磁盘）。",
      ),
    ).toBeTruthy();
    // gateway-a is scoped, so the form nudges the user to issue a sub-key.
    expect(
      within(dialog).getByText("这个服务商支持子密钥，建议配置（主密钥仍留在这台电脑上）。"),
    ).toBeTruthy();
    await waitFor(() => expect(fake.status).toHaveBeenCalledTimes(1));
  });

  it("warns when a direct profile points at a main-key-only gateway", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({
        credentialMode: "direct",
        credentialRef: null,
        providerId: "gateway-b",
        modelId: "model-b1",
      }),
    ]);
    const fake = bridgeWith(credentialStatus());
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();

    expect((within(dialog).getByLabelText("子密钥名称") as HTMLInputElement).value).toBe("");
    expect(within(dialog).getByText("尚未保存子密钥")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "还没有配置子密钥：直连时会把服务商的主密钥交给云端进程使用（不会写入磁盘）。",
      ),
    ).toBeTruthy();
    expect(
      within(dialog).getByText("这个服务商不提供子密钥，直连时会把主密钥交给云端进程使用。"),
    ).toBeTruthy();
    expect(
      within(dialog).queryByText("这个服务商支持子密钥，建议配置（主密钥仍留在这台电脑上）。"),
    ).toBeNull();
    await waitFor(() => expect(fake.status).toHaveBeenCalled());
  });

  it("saves a sub-key through the desktop bridge and clears the secret input", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    ]);
    const fake = bridgeWith(credentialStatus());
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();
    await waitFor(() => expect(fake.status).toHaveBeenCalled());

    const secretInput = within(dialog).getByLabelText("子密钥") as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: "sk-sub-secret" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存子密钥" }));

    await waitFor(() => expect(fake.save).toHaveBeenCalledTimes(1));
    expect(fake.save).toHaveBeenCalledWith({
      kind: "agent_profile",
      providerId: "subkey-a1b2c3d4",
      secret: "sk-sub-secret",
    });
    await waitFor(() => expect(secretInput.value).toBe(""));
    expect(await within(dialog).findByText("已保存子密钥")).toBeTruthy();
    expect(within(dialog).queryByText(/还没有配置子密钥/)).toBeNull();
    expect(
      within(dialog).queryByText("这个服务商支持子密钥，建议配置（主密钥仍留在这台电脑上）。"),
    ).toBeNull();
    expect(
      within(dialog).queryByText("这个服务商不提供子密钥，直连时会把主密钥交给云端进程使用。"),
    ).toBeNull();

    // The secret must never land in persistent browser state.
    const stored = Object.keys(localStorage)
      .map((key) => localStorage.getItem(key) ?? "")
      .join("\n");
    expect(stored).not.toContain("sk-sub-secret");
  });

  it("rejects an invalid credential reference before saving the profile", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    ]);
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();

    fireEvent.change(within(dialog).getByLabelText("子密钥名称"), {
      target: { value: "Bad Ref!" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));

    expect(
      await within(dialog).findByText(
        "子密钥名称须以小写字母或数字开头，只包含小写字母、数字、下划线和短横线，最长 40 个字符",
      ),
    ).toBeTruthy();
    expect(mocks.updateAgentProfile).not.toHaveBeenCalled();

    // A valid reference is submitted with the profile payload.
    mocks.updateAgentProfile.mockResolvedValue(
      profile({ credentialMode: "direct", credentialRef: "subkey-77777777" }),
    );
    fireEvent.change(within(dialog).getByLabelText("子密钥名称"), {
      target: { value: "subkey-77777777" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));
    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgentProfile.mock.calls[0]?.[1]).toMatchObject({
      credentialMode: "direct",
      credentialRef: "subkey-77777777",
    });
  });

  it("explains browser mode instead of offering subkey saving without the bridge", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    ]);
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();

    expect(within(dialog).queryByLabelText("子密钥")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "保存子密钥" })).toBeNull();
    expect(
      within(dialog).getByText(
        "子密钥只保存在这台电脑的系统安全存储里；浏览器模式只能填写它的名称（子密钥引用 ID）。",
      ),
    ).toBeTruthy();
  });

  it("removes the stored sub-key after deleting a profile that references one", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    ]);
    mocks.deleteAgentProfile.mockResolvedValue({ deleted: true });
    const fake = bridgeWith(
      credentialStatus([{ kind: "agent_profile", providerId: "subkey-a1b2c3d4" }]),
    );
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    fireEvent.click(within(customCard).getByRole("button", { name: /删除/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除档案" }));

    await waitFor(() => expect(mocks.deleteAgentProfile).toHaveBeenCalledWith("profile-1"));
    await waitFor(() =>
      expect(fake.remove).toHaveBeenCalledWith("agent_profile", "subkey-a1b2c3d4"),
    );
  });

  it("blocks a direct profile that follows the router until it selects its own gateway", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({
        credentialMode: "direct",
        credentialRef: "subkey-a1b2c3d4",
        modelSource: "follow_router",
        providerId: null,
        modelId: null,
      }),
    ]);
    mocks.updateAgentProfile.mockResolvedValue(
      profile({
        credentialMode: "direct",
        credentialRef: "subkey-a1b2c3d4",
        modelSource: "custom",
        providerId: "gateway-a",
        modelId: "model-a1",
      }),
    );
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();

    // The inline alert shows before submitting; no capability hint without a gateway.
    expect(within(dialog).getByRole("alert").textContent).toBe("直连模式必须选择自己的网关与模型");
    expect(
      within(dialog).queryByText("这个服务商支持子密钥，建议配置（主密钥仍留在这台电脑上）。"),
    ).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));
    expect(screen.getAllByText("直连模式必须选择自己的网关与模型")).toHaveLength(1);
    expect(mocks.updateAgentProfile).not.toHaveBeenCalled();

    // Choosing its own gateway and model allows the profile to be saved.
    chooseOption("模型来源", "自定义网关");
    expect(
      within(dialog).getByText("这个服务商支持子密钥，建议配置（主密钥仍留在这台电脑上）。"),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));

    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgentProfile.mock.calls[0]?.[1]).toMatchObject({
      modelSource: "custom",
      providerId: "gateway-a",
      modelId: "model-a1",
      credentialMode: "direct",
      credentialRef: "subkey-a1b2c3d4",
    });
  });

  it("removes the previous sub-key after saving a changed credential reference", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-old12345" }),
    ]);
    mocks.updateAgentProfile.mockResolvedValue(
      profile({ credentialMode: "direct", credentialRef: "subkey-new12345" }),
    );
    const fake = bridgeWith(
      credentialStatus([{ kind: "agent_profile", providerId: "subkey-old12345" }]),
    );
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();
    await waitFor(() => expect(fake.status).toHaveBeenCalled());

    fireEvent.change(within(dialog).getByLabelText("子密钥名称"), {
      target: { value: "subkey-new12345" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));

    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(fake.remove).toHaveBeenCalledWith("agent_profile", "subkey-old12345"),
    );
    expect(fake.remove).toHaveBeenCalledTimes(1);
  });

  it("keeps a sub-key that another profile still references when the reference changes", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-old12345" }),
      profile({
        id: "profile-2",
        name: "共用档案",
        credentialMode: "direct",
        credentialRef: "subkey-old12345",
      }),
    ]);
    mocks.updateAgentProfile.mockResolvedValue(
      profile({ credentialMode: "direct", credentialRef: "subkey-new12345" }),
    );
    const fake = bridgeWith(
      credentialStatus([{ kind: "agent_profile", providerId: "subkey-old12345" }]),
    );
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();
    await waitFor(() => expect(fake.status).toHaveBeenCalled());

    fireEvent.change(within(dialog).getByLabelText("子密钥名称"), {
      target: { value: "subkey-new12345" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));

    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.agentProfiles.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(fake.remove).not.toHaveBeenCalled();
  });

  it("keeps a shared sub-key when deleting one of its profiles", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
      profile({
        id: "profile-2",
        name: "共用档案",
        credentialMode: "direct",
        credentialRef: "subkey-a1b2c3d4",
      }),
    ]);
    mocks.deleteAgentProfile.mockResolvedValue({ deleted: true });
    const fake = bridgeWith(
      credentialStatus([{ kind: "agent_profile", providerId: "subkey-a1b2c3d4" }]),
    );
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    fireEvent.click(within(customCard).getByRole("button", { name: /删除/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除档案" }));

    await waitFor(() => expect(mocks.deleteAgentProfile).toHaveBeenCalledWith("profile-1"));
    await waitFor(() => expect(mocks.agentProfiles.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(fake.remove).not.toHaveBeenCalled();
  });

  it("keeps the stored sub-key when the credential reference is unchanged", async () => {
    mocks.agentProfiles.mockResolvedValue([
      builtinProfile(),
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    ]);
    mocks.updateAgentProfile.mockResolvedValue(
      profile({ credentialMode: "direct", credentialRef: "subkey-a1b2c3d4" }),
    );
    const fake = bridgeWith(
      credentialStatus([{ kind: "agent_profile", providerId: "subkey-a1b2c3d4" }]),
    );
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    const dialog = await openCustomEditor();
    await waitFor(() => expect(fake.status).toHaveBeenCalled());

    fireEvent.change(within(dialog).getByLabelText("档案名称"), {
      target: { value: "改名档案" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));

    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    expect(fake.remove).not.toHaveBeenCalled();
  });

  it("renders read-only historical performance metrics for a profile", async () => {
    mocks.agentRoutingPerformance.mockResolvedValue(
      performanceResponse([performanceMetrics()], "30d"),
    );
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    const label = await within(customCard).findByText("验收通过率");
    const performance = label.closest("dl") as HTMLElement;
    expect(factValue(performance, "任务数")).toBe("12");
    expect(factValue(performance, "完成 / 失败 / 阻塞")).toBe("9 / 2 / 1");
    expect(factValue(performance, "验收通过率")).toBe("75%");
    expect(factValue(performance, "返工率")).toBe("25%");
    expect(factValue(performance, "平均任务耗时")).toBe("1.5 分钟");
    expect(factValue(performance, "模型请求成功率")).toBe("99%");
    expect(factValue(performance, "最近任务时间")).not.toBe("—");
    expect(within(customCard).queryByText("暂无历史数据")).toBeNull();
    expect(mocks.agentRoutingPerformance).toHaveBeenCalledWith("profile", "30d");

    // The built-in profile has no group in this response.
    const builtinCard = screen
      .getByText("Pi 默认档案")
      .closest(".agent-profile-card") as HTMLElement;
    expect(await within(builtinCard).findByText("暂无历史数据")).toBeTruthy();
  });

  it("renders an em dash for missing performance metrics", async () => {
    mocks.agentRoutingPerformance.mockResolvedValue(
      performanceResponse([
        performanceMetrics({
          tasksTotal: 0,
          tasksCompleted: 0,
          tasksFailed: 0,
          tasksBlocked: 0,
          acceptanceRate: null,
          reworkRate: null,
          avgTaskDurationMs: null,
          modelRequests: 0,
          modelSuccessRate: null,
          avgModelDurationMs: null,
          tokensTotal: null,
          humanTakeoverRate: null,
          lastTaskAt: null,
        }),
      ]),
    );
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    const label = await within(customCard).findByText("验收通过率");
    const performance = label.closest("dl") as HTMLElement;
    expect(factValue(performance, "任务数")).toBe("0");
    expect(factValue(performance, "验收通过率")).toBe("—");
    expect(factValue(performance, "返工率")).toBe("—");
    expect(factValue(performance, "平均任务耗时")).toBe("—");
    expect(factValue(performance, "模型请求成功率")).toBe("—");
    expect(factValue(performance, "最近任务时间")).toBe("—");
  });

  it("shows a no-history hint when a profile has no performance group", async () => {
    mocks.agentRoutingPerformance.mockResolvedValue(
      performanceResponse([performanceMetrics({ key: "other-profile", label: "其他档案" })]),
    );
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    expect(await within(customCard).findByText("暂无历史数据")).toBeTruthy();
    expect(within(customCard).queryByText("验收通过率")).toBeNull();
  });

  it("reloads performance data when the time range changes", async () => {
    mocks.agentRoutingPerformance
      .mockResolvedValueOnce(performanceResponse([], "30d"))
      .mockResolvedValueOnce(
        performanceResponse([performanceMetrics({ acceptanceRate: 1 })], "7d"),
      );
    render(<AgentProfiles />);
    await screen.findByText("自定义档案");
    await waitFor(() =>
      expect(mocks.agentRoutingPerformance).toHaveBeenCalledWith("profile", "30d"),
    );

    const customCard = screen.getByText("自定义档案").closest(".agent-profile-card") as HTMLElement;
    expect(await within(customCard).findByText("暂无历史数据")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "近 7 天" }));
    await waitFor(() =>
      expect(mocks.agentRoutingPerformance).toHaveBeenLastCalledWith("profile", "7d"),
    );

    const label = await within(customCard).findByText("验收通过率");
    const performance = label.closest("dl") as HTMLElement;
    expect(factValue(performance, "验收通过率")).toBe("100%");
  });
});
