// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopBridge,
  ModelConfigurationView,
  ModelProviderUpsert,
  ModelProviderView,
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
    upsertModelProvider: vi.fn(),
    router: vi.fn(),
    updateModelConfiguration: vi.fn(),
    validateModel: vi.fn(),
    validateModelDraft: vi.fn(),
    routerConfigure: vi.fn(),
    discoverModels: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    modelConfiguration: mocks.modelConfiguration,
    upsertModelProvider: mocks.upsertModelProvider,
    router: mocks.router,
    updateModelConfiguration: mocks.updateModelConfiguration,
    validateModel: mocks.validateModel,
    validateModelDraft: mocks.validateModelDraft,
    routerConfigure: mocks.routerConfigure,
    discoverModels: mocks.discoverModels,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { ModelSettings } from "./ModelSettings";

function provider(overrides: Partial<ModelProviderView> = {}): ModelProviderView {
  return {
    id: "gateway-a",
    baseUrl: "https://a.example/v1",
    api: "openai-completions",
    credentialProviderId: "gateway-a",
    credentialCapability: "scoped",
    models: [{ id: "model-a1", name: "Model A1", input: ["text", "image"] }],
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function configuration(): ModelConfigurationView {
  return {
    providers: [provider()],
    selection: {
      worker: { providerId: "gateway-a", model: "model-a1" },
      router: { providerId: "gateway-a", model: "model-a1" },
    },
    routerLockedByEnv: false,
  };
}

function draftOk(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    providerId: "gateway-a",
    model: "model-a1",
    supportsImage: false,
    checkedAt: "2026-01-01T00:00:00.000Z",
    latencyMs: 12,
    upstreamStatus: 200,
    error: null,
    ...overrides,
  };
}

function discovered(models: Array<{ id: string; name?: string; contextWindow?: number }>) {
  return {
    ok: true,
    models,
    checkedAt: "2026-01-01T00:00:00.000Z",
    latencyMs: 12,
    upstreamStatus: 200,
    error: null,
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
  mocks.modelConfiguration.mockImplementation(async () => configuration());
  mocks.upsertModelProvider.mockImplementation(async (id: string, body: ModelProviderUpsert) => ({
    id,
    baseUrl: body.baseUrl,
    api: body.api,
    credentialProviderId: body.credentialProviderId,
    credentialCapability: body.credentialCapability ?? "main_only",
    models: body.models,
    enabled: body.enabled ?? true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  mocks.router.mockResolvedValue({ status: "stopped" });
  mocks.discoverModels.mockResolvedValue(discovered([]));
  mocks.validateModelDraft.mockResolvedValue(draftOk());
  mocks.updateModelConfiguration.mockImplementation(async (body) => ({
    ...configuration(),
    selection: {
      worker: body.worker !== undefined ? body.worker : configuration().selection.worker,
      router: body.router !== undefined ? body.router : configuration().selection.router,
    },
  }));
});

afterEach(() => {
  cleanup();
});

function setupBridge(initialSlots: string[] = ["gateway-a"]) {
  const slots = new Set(initialSlots);
  const status = () => ({
    secureStorageAvailable: true,
    providers: [...slots].map((id) => ({ kind: "model" as const, providerId: id, updatedAt: "" })),
  });
  const save = vi.fn(async ({ providerId }: { providerId: string }) => {
    slots.add(providerId);
    return status();
  });
  const remove = vi.fn(async (_kind: string, providerId: string) => {
    slots.delete(providerId);
    return status();
  });
  const bridge = {
    credentials: { status: vi.fn(async () => status()), save, remove },
  } as unknown as DesktopBridge;
  return { bridge, save, remove };
}

function fill(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const validateSave = () => fireEvent.click(screen.getByTestId("model-validate-save"));

describe("ModelSettings shared connection form", () => {
  it("preserves existing provider fields and echoes credential capability", async () => {
    const savedConfig = configuration();
    savedConfig.providers[0]!.models.push({ id: "model-a2", input: ["text"] });
    savedConfig.selection.router = { providerId: "gateway-a", model: "model-a1" };
    mocks.modelConfiguration.mockImplementation(async () => savedConfig);
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");

    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    fireEvent.click(screen.getByText("高级设置"));
    expect(
      (screen.getByLabelText("直连 Worker 时的密钥用法") as HTMLElement).textContent,
    ).toContain("可签发子密钥");
    chooseOption("直连 Worker 时的密钥用法", "只用主密钥");
    validateSave();

    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.upsertModelProvider.mock.calls[0]?.[0]).toBe("gateway-a");
    expect(mocks.upsertModelProvider.mock.calls[0]?.[1]).toMatchObject({
      baseUrl: "https://a.example/v1",
      api: "openai-completions",
      credentialProviderId: "gateway-a",
      credentialCapability: "main_only",
      enabled: true,
    });
    expect(
      mocks.upsertModelProvider.mock.calls[0]?.[1].models.map((m: { id: string }) => m.id),
    ).toEqual(["model-a1", "model-a2"]);
    // Existing defaults stay valid, so saving the provider does not rewrite them.
    expect(mocks.updateModelConfiguration).not.toHaveBeenCalled();
  });

  it("auto-generates a provider ID and validates before writing key and provider in one click", async () => {
    const { bridge, save } = setupBridge([]);
    mocks.modelConfiguration.mockResolvedValueOnce({
      providers: [],
      selection: { worker: null, router: null },
      routerLockedByEnv: false,
    });
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));

    fill("Base URL", "https://custom.example.com/v1");
    fill("模型 ID", "my-model");
    fill("API Key", "test-secret");
    validateSave();

    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    const [savedId, body] = mocks.upsertModelProvider.mock.calls[0]!;
    expect(savedId).toMatch(/^custom/);
    expect(body).toMatchObject({
      credentialProviderId: savedId,
      models: expect.arrayContaining([expect.objectContaining({ id: "my-model" })]),
    });
    expect(mocks.validateModelDraft).toHaveBeenCalledTimes(1);
    expect(mocks.validateModelDraft.mock.calls[0]?.[0]).toMatchObject({
      model: "my-model",
      secret: "test-secret",
      probeTools: true,
    });
    expect(JSON.stringify(body)).not.toContain("test-secret");
    expect(save).toHaveBeenCalledTimes(1);

    const draftOrder = mocks.validateModelDraft.mock.invocationCallOrder[0]!;
    const saveOrder = save.mock.invocationCallOrder[0]!;
    const upsertOrder = mocks.upsertModelProvider.mock.invocationCallOrder[0]!;
    expect(draftOrder).toBeLessThan(saveOrder);
    expect(saveOrder).toBeLessThan(upsertOrder);

    // First provider with an empty Router slot fills Router default and keeps worker:null.
    await waitFor(() =>
      expect(mocks.updateModelConfiguration).toHaveBeenCalledWith(
        expect.objectContaining({
          router: { providerId: savedId, model: "my-model" },
          applyRouter: true,
        }),
      ),
    );
  });

  it("does not persist key, provider or onboarding state when draft validation fails", async () => {
    const { bridge, save } = setupBridge([]);
    mocks.validateModelDraft.mockResolvedValue(
      draftOk({
        ok: false,
        error: {
          code: "provider_authentication_failed",
          category: "validation_failed",
          message: "模型服务鉴权失败，请检查 API Key",
        },
      }),
    );
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "https://custom.example.com/v1");
    fill("模型 ID", "my-model");
    fill("API Key", "bad-secret");
    validateSave();

    expect(await screen.findByText(/模型服务鉴权失败/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(mocks.upsertModelProvider).not.toHaveBeenCalled();
    expect(mocks.updateModelConfiguration).not.toHaveBeenCalled();
    expect(mocks.validateModel).not.toHaveBeenCalled();
  });

  it("supports configuration retry after a saved key without writing the key twice", async () => {
    const { bridge, save } = setupBridge([]);
    mocks.upsertModelProvider.mockRejectedValueOnce(new Error("配置失败"));
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "https://custom.example.com/v1");
    fill("模型 ID", "m");
    fill("API Key", "test-secret");
    validateSave();
    await screen.findByText(/留空密钥重试/);
    expect(save).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");

    validateSave();
    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(2));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("asks before sending a saved key to a changed Base URL", async () => {
    const { bridge, save } = setupBridge();
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fill("Base URL", "https://new.example.org");
    validateSave();

    expect((await screen.findByRole("dialog")).textContent).toContain("确认沿用已有密钥");
    expect(mocks.validateModelDraft).not.toHaveBeenCalled();
    expect(mocks.upsertModelProvider).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("确认并继续"));
    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.validateModelDraft.mock.calls[0]?.[0]).toMatchObject({
      credentialProviderId: "gateway-a",
    });
    expect(mocks.validateModelDraft.mock.calls[0]?.[0].secret).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("stages a new credential slot when URL and key change together", async () => {
    const { bridge, save } = setupBridge();
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fill("Base URL", "https://new.example.org");
    fill("API Key", "new-secret");
    validateSave();
    fireEvent.click(await screen.findByText("确认并继续"));

    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    const slot = mocks.upsertModelProvider.mock.calls[0]?.[1].credentialProviderId;
    expect(slot).not.toBe("gateway-a");
    expect(save).toHaveBeenCalledWith({ kind: "model", providerId: slot, secret: "new-secret" });
  });

  it("supports 无需 API Key and discards the typed key without credential headers", async () => {
    const { bridge, save } = setupBridge([]);
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "http://127.0.0.1:11434/v1");
    fill("模型 ID", "local-model");
    fill("API Key", "test-secret");
    fireEvent.click(screen.getByText("无需 API Key"));

    expect(screen.queryByLabelText("API Key")).toBeNull();
    validateSave();
    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.upsertModelProvider.mock.calls[0]?.[1]).toMatchObject({
      credentialCapability: "none",
      models: [{ id: "local-model", input: ["text"] }],
    });
    const request = mocks.validateModelDraft.mock.calls[0]?.[0];
    expect(request.provider.credentialCapability).toBe("none");
    expect(request.secret).toBeUndefined();
    expect(request.credentialProviderId).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the tunnel-only no-auth explanation for old none providers", async () => {
    const cfg = configuration();
    cfg.providers[0] = provider({ id: "local-none", credentialCapability: "none" });
    mocks.modelConfiguration.mockImplementation(async () => cfg);
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(screen.getByText(/只能通过本机隧道访问/).textContent).toContain("不读取也不发送密钥");
  });

  it("disables key entry without a desktop bridge and allows non-key saving", async () => {
    render(<ModelSettings bridge={null} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    expect((screen.getByLabelText("API Key") as HTMLInputElement).disabled).toBe(true);
  });

  it("clears typed key when choosing a preset and stops on secure storage failure", async () => {
    const { bridge, save } = setupBridge([]);
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "https://example.org");
    fill("API Key", "test-secret");
    fireEvent.click(screen.getByTestId("model-preset-deepseek"));
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");

    fill("API Key", "test-secret");
    save.mockRejectedValueOnce(new Error("安全存储失败"));
    validateSave();
    await screen.findByText(/安全存储失败/);
    expect(mocks.upsertModelProvider).not.toHaveBeenCalled();
  });

  it("generates a non-colliding ID when adding a preset that already exists", async () => {
    const cfg = configuration();
    cfg.providers = [
      provider({
        id: "deepseek",
        baseUrl: "https://api.deepseek.com",
        models: [{ id: "deepseek-flash" }],
      }),
    ];
    cfg.selection = { worker: null, router: null };
    mocks.modelConfiguration.mockImplementation(async () => cfg);
    render(<ModelSettings bridge={null} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fireEvent.click(screen.getByTestId("model-preset-deepseek"));
    expect((screen.getByLabelText("服务商 ID") as HTMLInputElement).value).not.toBe("deepseek");
  });

  it("asks for a qwen workspace ID before validating a draft", async () => {
    render(<ModelSettings bridge={null} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fireEvent.click(screen.getByTestId("model-preset-qwen"));
    validateSave();
    expect(await screen.findByText(/请输入阿里云百炼业务空间 ID/)).toBeTruthy();
    expect(mocks.validateModelDraft).not.toHaveBeenCalled();
    expect(screen.getByLabelText("百炼业务空间 ID")).toBeTruthy();
  });

  it("asks before discarding unsaved editor changes and keeps the draft when continuing", async () => {
    render(<ModelSettings bridge={null} />);
    fireEvent.click(await screen.findByText("添加服务商"));

    // A clean editor closes without confirmation.
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: /添加服务商/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /添加服务商/ }));
    fill("Base URL", "https://draft.example.org/v1");
    fireEvent.click(screen.getByRole("button", { name: "收起" }));

    const confirm = await screen.findByRole("dialog");
    expect(confirm.textContent).toContain("放弃未保存的修改");
    // 继续编辑 keeps the typed draft in place.
    fireEvent.click(within(confirm).getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://draft.example.org/v1",
    );

    // The form's own 取消 button shares the same confirmation path.
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const confirmAgain = await screen.findByRole("dialog");
    fireEvent.click(within(confirmAgain).getByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByLabelText("Base URL")).toBeNull();
    expect(screen.getByRole("button", { name: /添加服务商/ })).toBeTruthy();
  });
});

describe("ModelSettings discovery and model list", () => {
  it("fetches models with the typed key and fills manual target from picks", async () => {
    const { bridge } = setupBridge([]);
    mocks.discoverModels.mockResolvedValue(
      discovered([
        { id: "glm-5.3", name: "GLM-5.3", contextWindow: 200_000 },
        { id: "glm-5.3-flash" },
      ]),
    );
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "https://example.org");
    fill("API Key", "test-secret");
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await screen.findByTestId("model-discovered-item-1");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "https://example.org",
      api: "openai-completions",
      secret: "test-secret",
    });
    fireEvent.click(screen.getByTestId("model-discovered-item-0"));
    expect((screen.getByLabelText("模型 ID") as HTMLInputElement).value).toBe("glm-5.3");
    fireEvent.click(screen.getByTestId("model-discovered-item-1"));
    expect((screen.getByLabelText("模型 ID") as HTMLInputElement).value).toBe("glm-5.3-flash");

    validateSave();
    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(
      mocks.upsertModelProvider.mock.calls[0]?.[1].models.map((m: { id: string }) => m.id),
    ).toEqual(["glm-5.3", "glm-5.3-flash"]);
  });

  it("clears fetched models and ignores in-flight results when the API key changes", async () => {
    const { bridge } = setupBridge([]);
    let resolveFetch: ((value: unknown) => void) | null = null;
    mocks.discoverModels.mockImplementationOnce(
      () => new Promise((resolve) => (resolveFetch = resolve)),
    );
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "https://example.org");
    fill("API Key", "first-secret");
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await waitFor(() => expect(mocks.discoverModels).toHaveBeenCalledTimes(1));

    // Key change while request is in flight invalidates that request.
    fill("API Key", "second-secret");
    resolveFetch!(discovered([{ id: "stale-model" }]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.queryByTestId("model-discovered-list")).toBeNull();

    mocks.discoverModels.mockResolvedValueOnce(discovered([{ id: "fresh-model" }]));
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await screen.findByTestId("model-discovered-item-0");
    expect(screen.getByTestId("model-discovered-list").textContent).toContain("fresh-model");
    fill("API Key", "third-secret");
    expect(screen.queryByTestId("model-discovered-list")).toBeNull();
    expect(screen.getByTestId("model-discover-button").textContent).toContain("获取模型列表");
  });

  it("uses saved key for unchanged provider discovery without prompting", async () => {
    const { bridge } = setupBridge();
    mocks.discoverModels.mockResolvedValue(discovered([{ id: "model-a1" }, { id: "model-a2" }]));
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await screen.findByTestId("model-discovered-item-0");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "https://a.example/v1",
      api: "openai-completions",
      credentialProviderId: "gateway-a",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops fetched lists on endpoint change and falls back to manual IDs on failure", async () => {
    const { bridge } = setupBridge([]);
    mocks.discoverModels.mockResolvedValueOnce(discovered([{ id: "model-b1" }]));
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "https://example.org");
    fireEvent.click(screen.getByText("无需 API Key"));
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await screen.findByTestId("model-discovered-item-0");
    fill("Base URL", "https://other.example.org");
    expect(screen.queryByTestId("model-discovered-item-0")).toBeNull();

    mocks.discoverModels.mockRejectedValueOnce(
      new mocks.ApiRequestError("validation_failed", "出站地址被拒绝", 400),
    );
    fireEvent.click(screen.getByTestId("model-discover-button"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("可以继续手动填写模型 ID");

    fill("模型 ID", "manual-model");
    validateSave();
    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.discoverModels).toHaveBeenLastCalledWith({
      baseUrl: "https://other.example.org",
      api: "openai-completions",
    });
    expect(mocks.upsertModelProvider.mock.calls[0]?.[1].models).toEqual([
      { id: "manual-model", input: ["text"] },
    ]);
  });

  it("validates token limits before key writes and keeps advanced controls simple", async () => {
    const { bridge, save } = setupBridge([]);
    render(<ModelSettings bridge={bridge} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("Base URL", "http://192.168.1.8:3000/v1");
    fill("模型 ID", "m");
    expect(screen.getByText(/当前使用 HTTP/)).toBeTruthy();
    fill("API Key", "test-secret");

    fireEvent.click(screen.getByText("高级设置"));
    fireEvent.click(screen.getByLabelText("展开模型 1 的参数与 Token 上限"));
    const context = within(screen.getByRole("group", { name: "上下文长度快捷选择" }));
    const output = within(screen.getByRole("group", { name: "单次回复上限快捷选择" }));
    // Technical field names stay available as titles only.
    expect(screen.getByLabelText("上下文长度（单位 token）").getAttribute("title")).toContain(
      "contextWindow",
    );
    expect(screen.getByLabelText("单次回复上限（单位 token）").getAttribute("title")).toContain(
      "maxTokens",
    );
    fireEvent.click(context.getByRole("button", { name: "128K" }));
    fireEvent.click(output.getByRole("button", { name: "256K" }));
    validateSave();
    expect(await screen.findByText(/不能超过上下文长度/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(mocks.validateModelDraft).not.toHaveBeenCalled();

    fireEvent.click(output.getByRole("button", { name: "32K" }));
    fireEvent.click(screen.getByLabelText("图片输入"));
    validateSave();
    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.upsertModelProvider.mock.calls[0]?.[1].models).toEqual([
      { id: "m", input: ["text", "image"], contextWindow: 128_000, maxTokens: 32_000 },
    ]);
  });

  it("labels model pills as declarations rather than verified Computer Use support", async () => {
    render(<ModelSettings bridge={null} />);
    fireEvent.click(await screen.findByText("添加服务商"));
    fireEvent.click(screen.getByText("高级设置"));
    expect(screen.getAllByText("仅文本声明").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Computer Use 可用/)).toBeNull();
  });
});

describe("ModelSettings default model selection", () => {
  it("treats selection.worker=null as following Router and sends exact Worker-only payload", async () => {
    const cfg = configuration();
    cfg.selection.worker = null;
    cfg.routerLockedByEnv = true;
    mocks.modelConfiguration.mockImplementation(async () => cfg);
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");
    expect((screen.getByLabelText(/跟随 Router 模型/) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText("Worker 默认服务商")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "仅保存 Worker 默认" }));
    await waitFor(() =>
      expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({ worker: null }),
    );
    expect(mocks.updateModelConfiguration.mock.calls[0]?.[0]).toEqual({ worker: null });
    expect(mocks.routerConfigure).not.toHaveBeenCalled();
  });

  it("sends only explicit worker when 单独指定 Worker 模型 is saved alone", async () => {
    const cfg = configuration();
    cfg.providers.push(
      provider({
        id: "gateway-b",
        models: [
          { id: "text-model", input: ["text"] },
          { id: "vision-model", input: ["text", "image"] },
        ],
      }),
    );
    cfg.selection.worker = null;
    mocks.modelConfiguration.mockImplementation(async () => cfg);
    render(<ModelSettings bridge={null} />);
    await screen.findByText("2 套配置");
    fireEvent.click(screen.getByLabelText("单独指定 Worker 模型"));
    chooseOption("Worker 默认服务商", "gateway-b");
    expect((screen.getByLabelText("Worker 默认模型") as HTMLElement).textContent).toContain(
      "vision-model",
    );

    fireEvent.click(screen.getByRole("button", { name: "仅保存 Worker 默认" }));
    await waitFor(() =>
      expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({
        worker: { providerId: "gateway-b", model: "vision-model" },
      }),
    );
    expect(mocks.updateModelConfiguration.mock.calls[0]?.[0]).toEqual({
      worker: { providerId: "gateway-b", model: "vision-model" },
    });
  });

  it("uses applyRouter:true without calling routerConfigure on 保存并应用", async () => {
    const cfg = configuration();
    cfg.selection.worker = { providerId: "gateway-a", model: "model-a1" };
    mocks.modelConfiguration.mockImplementation(async () => cfg);
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");
    fireEvent.click(screen.getByLabelText(/跟随 Router 模型/));
    fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));

    await waitFor(() =>
      expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({
        router: { providerId: "gateway-a", model: "model-a1" },
        worker: null,
        applyRouter: true,
      }),
    );
    expect(mocks.routerConfigure).not.toHaveBeenCalled();
  });

  it("does not invent implicit Worker defaults when selections are empty", async () => {
    const cfg = configuration();
    cfg.selection = { worker: null, router: null };
    mocks.modelConfiguration.mockImplementation(async () => cfg);
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");

    fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
    expect(await screen.findByText(/请选择 Router 服务商和模型/)).toBeTruthy();
    expect(mocks.updateModelConfiguration).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "仅保存 Worker 默认" }));
    await waitFor(() =>
      expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({ worker: null }),
    );
  });

  it("reports tool and image probes honestly instead of equating declared input with capability", async () => {
    mocks.validateModelDraft.mockResolvedValue(
      draftOk({ supportsImage: true, toolsVerified: true, imageVerified: false }),
    );
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");
    fireEvent.click(screen.getByRole("button", { name: "验证 Worker 模型" }));

    await screen.findByTestId("model-validation-result");
    expect(screen.getByText("工具调用：实测通过")).toBeTruthy();
    expect(screen.getByText("图片输入：实测未通过")).toBeTruthy();
    expect(screen.queryByText(/支持虚拟机图片输入/)).toBeNull();

    mocks.validateModelDraft.mockResolvedValueOnce(
      draftOk({ supportsImage: true, toolsVerified: undefined, imageVerified: undefined }),
    );
    fireEvent.click(screen.getByRole("button", { name: "验证 Worker 模型" }));
    await waitFor(() => expect(screen.getByText("图片输入：已声明支持（未实测）")).toBeTruthy());
    expect(screen.getByText("工具调用：未实测")).toBeTruthy();
  });
});
