// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentProfileRecord,
  CredentialKind,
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
    upsertModelProvider: vi.fn(),
    router: vi.fn(),
    updateModelConfiguration: vi.fn(),
    validateModel: vi.fn(),
    routerConfigure: vi.fn(),
    credentialStatus: vi.fn(),
    bridge: { current: null as DesktopBridge | null },
  };
});

vi.mock("./api", () => ({
  api: {
    agentProfiles: mocks.agentProfiles,
    agentRoutingPerformance: mocks.agentRoutingPerformance,
    createAgentProfile: mocks.createAgentProfile,
    updateAgentProfile: mocks.updateAgentProfile,
    deleteAgentProfile: mocks.deleteAgentProfile,
    modelConfiguration: mocks.modelConfiguration,
    upsertModelProvider: mocks.upsertModelProvider,
    router: mocks.router,
    updateModelConfiguration: mocks.updateModelConfiguration,
    validateModel: mocks.validateModel,
    routerConfigure: mocks.routerConfigure,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

vi.mock("./desktop", () => ({
  desktopBridge: () => mocks.bridge.current,
  credentialStatus: mocks.credentialStatus,
}));

import { AgentProfiles } from "./AgentProfiles";
import { ModelSettings } from "./ModelSettings";
import {
  AGENT_DIRECT_NONE_CREDENTIAL_ERROR,
  agentProfileDraftFromRecord,
  emptyAgentProfileDraft,
  validateAgentProfileDraft,
} from "./agentProfileDraft";

function noneProfile(overrides: Partial<AgentProfileRecord> = {}): AgentProfileRecord {
  return {
    id: "profile-none",
    name: "本地网关档案",
    engineType: "pi-rpc",
    enabled: true,
    modelSource: "custom",
    providerId: "local-none",
    modelId: "local-model",
    credentialMode: "direct",
    credentialRef: "subkey-a1b2c3d4",
    toolPolicy: "native",
    capabilities: [],
    costTier: null,
    memoryEstimateBytes: 0,
    description: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function modelConfig(): ModelConfigurationView {
  return {
    providers: [
      {
        id: "local-none",
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        credentialProviderId: "local-none",
        credentialCapability: "none",
        models: [{ id: "local-model" }],
        enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    selection: { worker: null, router: null },
    routerLockedByEnv: false,
  };
}

function bridgeWithSaveSpy(): { bridge: DesktopBridge; save: ReturnType<typeof vi.fn> } {
  const status: DesktopCredentialStatus = {
    secureStorageAvailable: true,
    storageBackend: "dpapi",
    message: null,
    providers: [
      {
        kind: "agent_profile" as CredentialKind,
        providerId: "subkey-a1b2c3d4",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  const save = vi.fn(async () => status);
  return {
    bridge: {
      credentials: { status: vi.fn(async () => status), save, remove: vi.fn() },
    } as unknown as DesktopBridge,
    save,
  };
}

function chooseOption(triggerLabel: string, optionText: string): void {
  fireEvent.click(screen.getByLabelText(triggerLabel));
  const option = screen
    .getAllByRole("option")
    .find((candidate) => candidate.textContent?.includes(optionText));
  expect(option, `option ${optionText} for ${triggerLabel}`).toBeTruthy();
  fireEvent.click(option as HTMLElement);
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.agentProfiles.mockResolvedValue([noneProfile()]);
  mocks.modelConfiguration.mockResolvedValue(modelConfig());
  mocks.agentRoutingPerformance.mockResolvedValue({
    dimension: "profile",
    range: "30d",
    generatedAt: "2026-01-02T00:00:00.000Z",
    groups: [],
  });
  mocks.credentialStatus.mockResolvedValue(null);
  mocks.router.mockResolvedValue({ status: "stopped" });
  mocks.updateAgentProfile.mockResolvedValue(noneProfile({ credentialMode: "broker" }));
  mocks.createAgentProfile.mockResolvedValue(noneProfile());
});

afterEach(() => {
  cleanup();
});

describe("AgentProfiles credentialCapability=none direct prohibition", () => {
  it("warns explicitly, hides key/subkey prompts and blocks saving direct, but allows tunnel", async () => {
    const fake = bridgeWithSaveSpy();
    mocks.bridge.current = fake.bridge;
    render(<AgentProfiles />);
    await screen.findByText("本地网关档案");
    const card = screen.getByText("本地网关档案").closest(".agent-profile-card") as HTMLElement;
    fireEvent.click(within(card).getByRole("button", { name: /编辑/ }));
    const dialog = await screen.findByRole("dialog");

    expect(within(dialog).getAllByText(AGENT_DIRECT_NONE_CREDENTIAL_ERROR)).toHaveLength(1);
    expect(within(dialog).getByRole("alert").textContent).toContain("只支持隧道模式");
    expect(within(dialog).queryByLabelText("子密钥引用 ID")).toBeNull();
    expect(within(dialog).queryByLabelText("子密钥")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "保存子密钥" })).toBeNull();
    expect(within(dialog).queryByText(/交给云端|把主密钥/)).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));
    expect(mocks.updateAgentProfile).not.toHaveBeenCalled();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();
    expect(fake.save).not.toHaveBeenCalled();
    expect(screen.getAllByText(AGENT_DIRECT_NONE_CREDENTIAL_ERROR)).toHaveLength(1);

    chooseOption("凭据模式", "控制平面代理凭据");
    expect(screen.queryByText(AGENT_DIRECT_NONE_CREDENTIAL_ERROR)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存档案" }));
    await waitFor(() => expect(mocks.updateAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.updateAgentProfile.mock.calls[0]?.[1]).toMatchObject({
      providerId: "local-none",
      modelId: "local-model",
      credentialMode: "broker",
      credentialRef: null,
    });
  });

  it("blocks creating a new direct profile for a none provider", async () => {
    render(<AgentProfiles />);
    await screen.findByText("本地网关档案");
    fireEvent.click(screen.getByRole("button", { name: "新建档案" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("档案名称"), {
      target: { value: "新建无鉴权直连" },
    });
    chooseOption("模型来源", "自定义网关");
    chooseOption("凭据模式", "Worker 直接使用凭据");
    expect(screen.getByText(AGENT_DIRECT_NONE_CREDENTIAL_ERROR)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "创建档案" }));
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();
    expect(screen.getAllByText(AGENT_DIRECT_NONE_CREDENTIAL_ERROR)).toHaveLength(1);
  });

  it("validates none capability in draft validation and documents it in ModelSettings", async () => {
    const draft = {
      ...emptyAgentProfileDraft(),
      name: "纯函数校验",
      modelSource: "custom" as const,
      providerId: "local-none",
      modelId: "local-model",
      credentialMode: "direct" as const,
    };
    expect(validateAgentProfileDraft(draft, "none")).toBe(AGENT_DIRECT_NONE_CREDENTIAL_ERROR);
    expect(validateAgentProfileDraft(draft, "main_only")).toBeNull();
    expect(validateAgentProfileDraft({ ...draft, credentialMode: "broker" }, "none")).toBeNull();
    expect(validateAgentProfileDraft(agentProfileDraftFromRecord(noneProfile()), "none")).toBe(
      AGENT_DIRECT_NONE_CREDENTIAL_ERROR,
    );

    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    expect(screen.getByText(/首版只支持隧道模式，禁止直连档案/).textContent).toContain(
      "不读取也不发送密钥",
    );
  });
});
