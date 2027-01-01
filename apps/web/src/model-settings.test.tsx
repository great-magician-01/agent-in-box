// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, ModelConfigurationView } from "@agent-in-box/protocol";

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
    routerConfigure: mocks.routerConfigure,
    discoverModels: mocks.discoverModels,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { ModelSettings } from "./ModelSettings";

function configuration(): ModelConfigurationView {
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
    ],
    selection: {
      worker: { providerId: "gateway-a", model: "model-a1" },
      router: { providerId: "gateway-a", model: "model-a1" },
    },
    routerLockedByEnv: false,
  };
}

function discovered(
  models: Array<{ id: string; name?: string; contextWindow?: number; maxTokens?: number }>,
) {
  return {
    ok: true,
    models,
    checkedAt: "2026-01-01T00:00:00.000Z",
    latencyMs: 12,
    upstreamStatus: 200,
    error: null,
  };
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.modelConfiguration.mockResolvedValue(configuration());
  mocks.upsertModelProvider.mockResolvedValue(configuration().providers[0]);
  mocks.router.mockResolvedValue({ status: "stopped" });
  mocks.discoverModels.mockResolvedValue(discovered([]));
});

afterEach(() => {
  cleanup();
});

describe("ModelSettings credential capability", () => {
  it("echoes the saved provider capability and submits the selected one", async () => {
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");

    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));

    fireEvent.click(screen.getByText(/高级设置/));
    const capability = screen.getByLabelText("直连 Worker 凭据") as HTMLButtonElement;
    expect(capability.textContent).toContain("可签发子密钥");

    fireEvent.click(capability);
    const labels = screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(labels.some((label) => label.includes("可签发子密钥"))).toBe(true);
    expect(labels.some((label) => label.includes("仅主密钥"))).toBe(true);
    expect(screen.getByText("无需 API Key")).toBeTruthy();
    const mainOnly = screen
      .getAllByRole("option")
      .find((candidate) => candidate.textContent?.includes("仅主密钥"));
    fireEvent.click(mainOnly as HTMLElement);
    expect(capability.textContent).toContain("仅主密钥");

    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() => expect(mocks.upsertModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.upsertModelProvider.mock.calls[0]?.[0]).toBe("gateway-a");
    expect(mocks.upsertModelProvider.mock.calls[0]?.[1]).toMatchObject({
      baseUrl: "https://a.example/v1",
      api: "openai-completions",
      credentialProviderId: "gateway-a",
      credentialCapability: "main_only",
      enabled: true,
    });
  });
});

function setup() {
  const status = (id: string) => ({
    secureStorageAvailable: true,
    providers: [{ kind: "model", providerId: id, updatedAt: "" }],
  });
  const save = vi.fn(async ({ providerId }: { providerId: string }) => status(providerId));
  const bridge = {
    credentials: { status: async () => status("gateway-a"), save },
  } as unknown as DesktopBridge;
  render(<ModelSettings bridge={bridge} />);
  return { save, put: mocks.upsertModelProvider };
}
function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
const submit = () => fireEvent.click(screen.getByText("保存配置"));
async function create() {
  fireEvent.click(await screen.findByText("添加服务商"));
  fill("服务商 ID", "local");
  fill("Base URL", "https://example.org");
  fill("模型 ID", "m");
}
it("saves the key only through desktop and supports configuration retry", async () => {
  const { put, save } = setup();
  put.mockRejectedValueOnce(new Error("配置失败"));
  await create();
  fill("服务商 API Key", "test-secret");
  submit();
  await screen.findByText(/留空密钥重试/);
  expect(save).toHaveBeenCalledWith({ kind: "model", providerId: "local", secret: "test-secret" });
  expect(JSON.stringify(put.mock.calls)).not.toContain("test-secret");
  expect((screen.getByLabelText("服务商 API Key") as HTMLInputElement).value).toBe("");
  submit();
  fireEvent.click(await screen.findByText("确认保存"));
  await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  expect(save).toHaveBeenCalledTimes(1);
});
it("requires confirmation when reusing a saved key on another endpoint", async () => {
  const { put, save } = setup();
  fireEvent.click(await screen.findByText("编辑"));
  fill("Base URL", "https://new.example.org");
  submit();
  expect(put).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText("确认保存"));
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  expect(save).not.toHaveBeenCalled();
});
it("never rotates the old endpoint key when changing the URL and key together", async () => {
  const { put, save } = setup();
  fireEvent.click(await screen.findByText("编辑"));
  fill("Base URL", "https://new.example.org");
  fill("服务商 API Key", "new-secret");
  submit();
  fireEvent.click(await screen.findByText("确认保存"));
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  const slot = put.mock.calls[0]?.[1].credentialProviderId;
  expect(slot).not.toBe("gateway-a");
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ providerId: slot }));
});
it("discards draft key when switching to unauthenticated mode", async () => {
  const { put, save } = setup();
  await create();
  fill("服务商 API Key", "test-secret");
  fireEvent.click(screen.getByText("无需 API Key"));
  expect(screen.queryByLabelText("服务商 API Key")).toBeNull();
  submit();
  await waitFor(() =>
    expect(put).toHaveBeenCalledWith(
      "local",
      expect.objectContaining({ credentialCapability: "none" }),
    ),
  );
  expect(save).not.toHaveBeenCalled();
});
it("disables key entry without a desktop bridge", async () => {
  render(<ModelSettings bridge={null} />);
  await create();
  expect((screen.getByLabelText("服务商 API Key") as HTMLInputElement).disabled).toBe(true);
});
it("clears secrets when choosing a preset and stops on storage errors", async () => {
  const { put, save } = setup();
  await create();
  fill("服务商 API Key", "test-secret");
  fireEvent.click(screen.getByLabelText("选择服务商预设"));
  fireEvent.click(await screen.findByRole("option", { name: "DeepSeek" }));
  expect((screen.getByLabelText("服务商 API Key") as HTMLInputElement).value).toBe("");
  fill("服务商 API Key", "test-secret");
  save.mockRejectedValueOnce(new Error("安全存储失败"));
  submit();
  await screen.findByText("安全存储失败");
  expect(put).not.toHaveBeenCalled();
});

it("validates limits before writing a secret and saves Pi model fields together", async () => {
  const { put, save } = setup();
  await create();
  fill("服务商 API Key", "test-secret");
  fireEvent.click(screen.getByLabelText("展开模型 1 的 Token 上限"));
  fill("上下文窗口（contextWindow）", "8192");
  fill("最大输出（maxTokens）", "9000");
  submit();
  expect(await screen.findByText(/不能超过上下文窗口/)).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  fill("最大输出（maxTokens）", "512");
  fireEvent.click(screen.getByLabelText("图片输入"));
  submit();
  await waitFor(() =>
    expect(put).toHaveBeenCalledWith(
      "local",
      expect.objectContaining({
        models: [{ id: "m", input: ["text", "image"], contextWindow: 8192, maxTokens: 512 }],
      }),
    ),
  );
  expect(save).toHaveBeenCalledTimes(1);
});
it("warns about every other provider before replacing a shared credential", async () => {
  const config = configuration();
  config.providers.push({ ...config.providers[0]!, id: "gateway-b" });
  mocks.modelConfiguration.mockResolvedValue(config);
  const { save } = setup();
  fireEvent.click((await screen.findAllByText("编辑"))[0]!);
  fill("服务商 API Key", "test-secret");
  submit();
  expect((await screen.findByRole("dialog")).textContent).toContain(
    "其他使用该密钥的服务商：gateway-b",
  );
  expect(save).not.toHaveBeenCalled();
});

describe("ModelSettings model discovery", () => {
  it("fetches the live model list with the typed key and adds picked models", async () => {
    const { put, save } = setup();
    mocks.discoverModels.mockResolvedValue(
      discovered([
        { id: "glm-5.3", name: "GLM-5.3", contextWindow: 200_000, maxTokens: 128_000 },
        { id: "glm-5.3-flash" },
      ]),
    );
    await create();
    fill("服务商 API Key", "test-secret");
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    await screen.findByText("已拉取到 2 个模型，点击添加");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "https://example.org",
      api: "openai-completions",
      secret: "test-secret",
    });
    fireEvent.click(screen.getByRole("button", { name: "添加模型 glm-5.3" }));
    expect(screen.getByRole("button", { name: "glm-5.3（已添加）" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "添加模型 glm-5.3-flash" }));
    submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]?.[1].models).toEqual([
      { id: "m", input: ["text"] },
      {
        id: "glm-5.3",
        input: ["text"],
        name: "GLM-5.3",
        contextWindow: 200_000,
        maxTokens: 128_000,
      },
      { id: "glm-5.3-flash", input: ["text"] },
    ]);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("uses the saved key of an existing provider without a prompt", async () => {
    const { put, save } = setup();
    mocks.discoverModels.mockResolvedValue(discovered([{ id: "model-a1" }, { id: "model-a2" }]));
    fireEvent.click(await screen.findByText("编辑"));
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    await screen.findByText("已拉取到 2 个模型，点击添加");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "https://a.example/v1",
      api: "openai-completions",
      credentialProviderId: "gateway-a",
    });
    // Models already in the list are shown but cannot be added twice.
    expect(screen.getByRole("button", { name: "model-a1（已添加）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "添加模型 model-a2" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("asks before sending a saved key to a changed Base URL", async () => {
    const { put, save } = setup();
    mocks.discoverModels.mockResolvedValue(discovered([{ id: "model-b1" }]));
    fireEvent.click(await screen.findByText("编辑"));
    fill("Base URL", "https://new.example.org");
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("确认拉取模型列表");
    expect(dialog.textContent).toContain("https://new.example.org");
    expect(mocks.discoverModels).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("确认拉取"));
    await screen.findByText("已拉取到 1 个模型，点击添加");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "https://new.example.org",
      api: "openai-completions",
      credentialProviderId: "gateway-a",
    });
    expect(put).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("drops a fetched list when the endpoint changes", async () => {
    const { save } = setup();
    mocks.discoverModels.mockResolvedValue(discovered([{ id: "model-b1" }]));
    fireEvent.click(await screen.findByText("编辑"));
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    await screen.findByText("已拉取到 1 个模型，点击添加");
    expect(screen.getByRole("button", { name: "重新拉取" })).toBeTruthy();
    fill("Base URL", "https://other.example.org");
    expect(screen.queryByText("已拉取到 1 个模型，点击添加")).toBeNull();
    expect(screen.getByRole("button", { name: "拉取模型" })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it("needs a key before fetching and surfaces why an endpoint was refused", async () => {
    const { put } = setup();
    mocks.discoverModels.mockRejectedValue(
      new mocks.ApiRequestError(
        "validation_failed",
        "出站地址不能指向链路本地（含云 metadata）、组播或保留地址",
        400,
      ),
    );
    await create();
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    expect((await screen.findByRole("alert")).textContent).toContain("请先填写 API Key");
    expect(mocks.discoverModels).not.toHaveBeenCalled();
    fill("服务商 API Key", "test-secret");
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    const alert = await screen.findByText(/出站地址不能指向链路本地/);
    expect(alert.textContent).toContain("可以继续手动填写模型 ID");
    expect((screen.getByLabelText("模型 ID") as HTMLInputElement).value).toBe("m");
    expect(put).not.toHaveBeenCalled();
  });

  it("keeps manual input when the provider has no models listing", async () => {
    const { put, save } = setup();
    mocks.discoverModels.mockResolvedValue({
      ...discovered([]),
      ok: false,
      error: {
        code: "models_endpoint_unsupported",
        message: "服务商未提供模型列表接口（GET /models），请手动填写模型 ID",
      },
    });
    await create();
    fireEvent.click(screen.getByText("无需 API Key"));
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    expect((await screen.findByRole("alert")).textContent).toContain("没有拉取到模型列表");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "https://example.org",
      api: "openai-completions",
    });
    expect(screen.getByRole("button", { name: "拉取模型" })).toBeTruthy();
    submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]?.[1]).toMatchObject({
      models: [{ id: "m", input: ["text"] }],
      credentialCapability: "none",
    });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("ModelSettings token limit quick picks and HTTP", () => {
  it("fills context window and max output from the quick picks", async () => {
    const { put, save } = setup();
    await create();
    fill("服务商 API Key", "test-secret");
    fireEvent.click(screen.getByLabelText("展开模型 1 的 Token 上限"));
    const context = within(screen.getByRole("group", { name: "上下文窗口快捷选择" }));
    const output = within(screen.getByRole("group", { name: "最大输出快捷选择" }));
    expect(context.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "128K",
      "200K",
      "256K",
      "1M",
    ]);
    fireEvent.click(context.getByRole("button", { name: "1M" }));
    fireEvent.click(output.getByRole("button", { name: "128K" }));
    expect(context.getByRole("button", { name: "1M" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("上下文窗口（contextWindow）") as HTMLInputElement).value).toBe(
      "1000000",
    );
    expect((screen.getByLabelText("最大输出（maxTokens）") as HTMLInputElement).value).toBe(
      "128000",
    );
    submit();
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "local",
        expect.objectContaining({
          models: [{ id: "m", input: ["text"], contextWindow: 1_000_000, maxTokens: 128_000 }],
        }),
      ),
    );
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("saves an HTTP Base URL on a LAN host and warns about plaintext", async () => {
    const { put, save } = setup();
    fireEvent.click(await screen.findByText("添加服务商"));
    fill("服务商 ID", "lan");
    fill("Base URL", "http://192.168.1.8:3000/v1");
    fill("模型 ID", "m");
    fill("服务商 API Key", "test-secret");
    expect(screen.getByText(/当前使用 HTTP/)).toBeTruthy();
    submit();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]?.[1]).toMatchObject({ baseUrl: "http://192.168.1.8:3000/v1" });
    expect(save).toHaveBeenCalledTimes(1);
  });
});
