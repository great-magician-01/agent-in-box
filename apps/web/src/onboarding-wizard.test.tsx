// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopBridge,
  ModelConfigurationView,
  ModelProviderUpsert,
  ModelProviderView,
  OnboardingCompleteResult,
  OnboardingState,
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
    validateStorage: vi.fn(),
    modelConfiguration: vi.fn(),
    upsertModelProvider: vi.fn(),
    updateModelConfiguration: vi.fn(),
    validateModel: vi.fn(),
    validateModelDraft: vi.fn(),
    discoverModels: vi.fn(),
    completeOnboarding: vi.fn(),
    startBootstrap: vi.fn(),
    chooseDirectory: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    validateStorage: mocks.validateStorage,
    modelConfiguration: mocks.modelConfiguration,
    upsertModelProvider: mocks.upsertModelProvider,
    updateModelConfiguration: mocks.updateModelConfiguration,
    validateModel: mocks.validateModel,
    validateModelDraft: mocks.validateModelDraft,
    discoverModels: mocks.discoverModels,
    completeOnboarding: mocks.completeOnboarding,
    startBootstrap: mocks.startBootstrap,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

vi.mock("./desktop", () => ({
  chooseDirectory: mocks.chooseDirectory,
  credentialStatus: (bridge: DesktopBridge | null) =>
    bridge ? bridge.credentials.status() : Promise.resolve(null),
}));

import { OnboardingWizard } from "./OnboardingWizard";

function initialState(): OnboardingState {
  return {
    required: true,
    completedAt: null,
    dataRoot: "C:\\agent-in-box",
    dataRootSource: "config",
    restartRequired: false,
    configuredDataRoot: null,
    resourcePolicy: {
      hostReserveBytes: 2_000_000_000,
      softMemoryBudgetBytes: 0,
      autoStartPolicy: "manual",
      idleSuspendEnabled: false,
      idleSuspendTimeoutMs: 300_000,
    },
    security: { requireApprovalForSensitiveActions: true },
    localUser: null,
    preferredModelProvider: null,
    credentialsConfigured: false,
  };
}

function completeResult(required = false): OnboardingCompleteResult {
  return {
    state: { ...initialState(), required },
    restartRequired: false,
    storageMigration: null,
  };
}

function savedProvider(id: string, body: ModelProviderUpsert): ModelProviderView {
  return {
    id,
    baseUrl: body.baseUrl,
    api: body.api,
    credentialProviderId: body.credentialProviderId,
    credentialCapability: body.credentialCapability ?? "main_only",
    models: body.models,
    enabled: body.enabled ?? true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function configWith(providers: ModelProviderView[] = []): ModelConfigurationView {
  return {
    providers,
    selection: { worker: null, router: null },
    routerLockedByEnv: false,
  };
}

function bridgeMock() {
  const save = vi.fn(async () => ({
    secureStorageAvailable: true,
    providers: [],
  }));
  const status = vi.fn(async () => ({ secureStorageAvailable: true, providers: [] }));
  const bridge = {
    credentials: { status, save, remove: vi.fn() },
  } as unknown as DesktopBridge;
  return { bridge, save, status };
}

function draftOk(model: string, overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    providerId: null,
    model,
    supportsImage: false,
    checkedAt: "2026-01-01T00:00:00.000Z",
    latencyMs: 8,
    upstreamStatus: 200,
    error: null,
    ...overrides,
  };
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mocks.validateModelDraft.mockImplementation(async (request) =>
    draftOk(request.model, { toolsVerified: true }),
  );
  mocks.validateStorage.mockResolvedValue({
    ok: true,
    resolvedPath: "C:\\agent-in-box",
    freeBytes: 100 * 1024 ** 3,
    totalBytes: 500 * 1024 ** 3,
    errors: [],
    warnings: [],
  });
  mocks.modelConfiguration.mockResolvedValue(configWith());
  mocks.upsertModelProvider.mockImplementation(async (id: string, body: ModelProviderUpsert) =>
    savedProvider(id, body),
  );
  mocks.updateModelConfiguration.mockResolvedValue(configWith());
  mocks.completeOnboarding.mockResolvedValue(completeResult());
  mocks.startBootstrap.mockResolvedValue({ status: "running", stage: "validating_model" });
  mocks.discoverModels.mockResolvedValue({
    ok: true,
    models: [{ id: "local-vision-model", name: "Local Model" }],
    checkedAt: "2026-01-01T00:00:00.000Z",
    latencyMs: 5,
    upstreamStatus: 200,
    error: null,
  });
});

afterEach(() => {
  cleanup();
});

async function enterModelStep() {
  await waitFor(() =>
    expect((screen.getByTestId("onb-storage-next") as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(screen.getByTestId("onb-storage-next"));
  await screen.findByTestId("model-preset-custom");
}

describe("OnboardingWizard model setup and skip", () => {
  it("lets desktop users skip model setup into the desktop without starting bootstrap", async () => {
    const { bridge } = bridgeMock();
    const onCompleted = vi.fn();
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();

    expect((screen.getByTestId("onb-vm-skip") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId("onb-skip-model"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.completeOnboarding).toHaveBeenCalledTimes(1);
    expect(mocks.completeOnboarding.mock.calls[0]?.[0]).toMatchObject({
      preferredModelProvider: null,
      credentialsConfigured: false,
      resourcePolicy: { autoStartPolicy: "manual" },
    });
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
    expect(mocks.upsertModelProvider).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("agent-in-box:bootstrap-autostart")).toBeNull();
  });

  it("shows skip in browser mode and also skips without bootstrap", async () => {
    const onCompleted = vi.fn();
    render(
      <OnboardingWizard initialState={initialState()} bridge={null} onCompleted={onCompleted} />,
    );
    await enterModelStep();
    expect(screen.getByText(/浏览器无法写入系统密钥库/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("onb-skip-model"));
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
  });

  it("completes local unauthenticated gateway connection in one click without a key or VM download", async () => {
    const { bridge, save } = bridgeMock();
    const onCompleted = vi.fn();
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();

    fireEvent.click(screen.getByTestId("model-preset-custom"));
    fireEvent.change(screen.getByTestId("model-base-url"), {
      target: { value: "http://127.0.0.1:3939/v1" },
    });
    fireEvent.click(screen.getByTestId("model-no-key"));
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await screen.findByTestId("model-discovered-item-0");
    expect(mocks.discoverModels).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:3939/v1",
      api: "openai-completions",
    });
    fireEvent.click(screen.getByTestId("model-discovered-item-0"));
    fireEvent.click(screen.getByTestId("model-validate-save"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.validateModelDraft).toHaveBeenCalledTimes(1);
    const draftRequest = mocks.validateModelDraft.mock.calls[0]?.[0];
    expect(draftRequest.model).toBe("local-vision-model");
    expect(draftRequest.provider.credentialCapability).toBe("none");
    expect(draftRequest.secret).toBeUndefined();
    expect(draftRequest.credentialProviderId).toBeUndefined();

    const [savedId, body] = mocks.upsertModelProvider.mock.calls[0]!;
    expect(savedId).toMatch(/^[a-z0-9][a-z0-9_-]{0,39}$/);
    expect(body).toMatchObject({ credentialCapability: "none" });
    expect(body.models.map((m: { id: string }) => m.id)).toContain("local-vision-model");
    expect(save).not.toHaveBeenCalled();

    expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({
      router: { providerId: savedId, model: "local-vision-model" },
      worker: null,
      applyRouter: true,
    });
    expect(mocks.completeOnboarding).toHaveBeenCalledTimes(1);
    expect(mocks.completeOnboarding.mock.calls[0]?.[0]).toMatchObject({
      preferredModelProvider: savedId,
      credentialsConfigured: true,
    });
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
    expect(mocks.completeOnboarding.mock.invocationCallOrder[0]!).toBeLessThan(
      onCompleted.mock.invocationCallOrder[0]!,
    );
  });

  it("writes nothing when draft validation fails", async () => {
    const { bridge, save } = bridgeMock();
    const onCompleted = vi.fn();
    mocks.validateModelDraft.mockResolvedValueOnce(
      draftOk("local-model", {
        ok: false,
        error: {
          code: "provider_unreachable",
          category: "validation_failed",
          message: "无法连接模型服务，请检查 Base URL",
        },
      }),
    );
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();
    fireEvent.click(screen.getByTestId("model-preset-custom"));
    fireEvent.change(screen.getByTestId("model-base-url"), {
      target: { value: "http://127.0.0.1:3939/v1" },
    });
    fireEvent.click(screen.getByTestId("model-no-key"));
    fireEvent.change(screen.getByTestId("model-id-input"), { target: { value: "local-model" } });
    fireEvent.click(screen.getByTestId("model-validate-save"));

    expect(await screen.findByText(/无法连接模型服务/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(mocks.upsertModelProvider).not.toHaveBeenCalled();
    expect(mocks.updateModelConfiguration).not.toHaveBeenCalled();
    expect(mocks.completeOnboarding).not.toHaveBeenCalled();
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("starts local VM preparation only when explicitly opted in", async () => {
    const { bridge, save } = bridgeMock();
    const onCompleted = vi.fn();
    mocks.validateModelDraft.mockImplementation(async (request) =>
      draftOk(request.model, { toolsVerified: true }),
    );
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();

    fireEvent.click(screen.getByTestId("onb-vm-prepare"));
    expect(screen.getAllByText(/下载 QEMU 与 Linux 镜像/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("model-preset-custom"));
    fireEvent.change(screen.getByTestId("model-base-url"), {
      target: { value: "http://127.0.0.1:3939/v1" },
    });
    fireEvent.click(screen.getByTestId("model-no-key"));
    fireEvent.change(screen.getByTestId("model-id-input"), {
      target: { value: "hand-typed-model" },
    });
    fireEvent.click(screen.getByTestId("model-validate-save"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.startBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.completeOnboarding.mock.calls[0]?.[0]).toMatchObject({
      preferredModelProvider: expect.any(String),
      resourcePolicy: { autoStartPolicy: "when_needed" },
    });
    expect(mocks.completeOnboarding.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.startBootstrap.mock.invocationCallOrder[0]!,
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("saves a typed key only after validation succeeds and never auto-starts on skip", async () => {
    const { bridge, save } = bridgeMock();
    const onCompleted = vi.fn();
    mocks.validateModelDraft.mockImplementation(async (request) =>
      draftOk(request.model, { toolsVerified: true, imageVerified: true }),
    );
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();
    fireEvent.click(screen.getByTestId("model-preset-deepseek"));
    fireEvent.change(screen.getByTestId("model-secret"), {
      target: { value: "sk-onboarding-secret" },
    });
    fireEvent.click(screen.getByTestId("model-validate-save"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.validateModelDraft.mock.calls[0]?.[0]).toMatchObject({
      secret: "sk-onboarding-secret",
      model: "deepseek-flash",
      probeTools: true,
      probeImage: true,
    });
    expect(save).toHaveBeenCalledWith({
      kind: "model",
      providerId: expect.any(String),
      secret: "sk-onboarding-secret",
    });
    const [id, body] = mocks.upsertModelProvider.mock.calls[0]!;
    expect(JSON.stringify(body)).not.toContain("sk-onboarding-secret");
    expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({
      router: { providerId: id, model: "deepseek-flash" },
      worker: null,
      applyRouter: true,
    });
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
  });

  it("does not overwrite an existing provider with the same preset ID and preserves an explicit old Worker override", async () => {
    const existing: ModelProviderView = {
      id: "deepseek",
      baseUrl: "https://api.deepseek.com",
      api: "openai-completions",
      credentialProviderId: "deepseek-key-slot",
      credentialCapability: "main_only",
      models: [{ id: "my-custom-deepseek-model", input: ["text"] }],
      enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const explicitWorker = { providerId: "existing-worker", model: "worker-model" };
    const existingConfig: ModelConfigurationView = {
      providers: [
        existing,
        {
          ...existing,
          id: "existing-worker",
          credentialProviderId: "existing-worker",
          models: [{ id: "worker-model" }],
        },
      ],
      selection: { worker: explicitWorker, router: null },
      routerLockedByEnv: false,
    };
    mocks.modelConfiguration.mockResolvedValue(existingConfig);
    const { bridge } = bridgeMock();
    const onCompleted = vi.fn();
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();
    // Initial preset deepseek already exists, so auto ID uses a suffix rather than clobbering it.
    expect((screen.getByLabelText("服务商 ID") as HTMLInputElement).value).not.toBe("deepseek");
    fireEvent.change(screen.getByTestId("model-secret"), {
      target: { value: "sk-new-key-12345" },
    });
    fireEvent.click(screen.getByTestId("model-validate-save"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    const [id] = mocks.upsertModelProvider.mock.calls[0]!;
    expect(id).not.toBe("deepseek");
    expect(mocks.updateModelConfiguration).toHaveBeenCalledWith({
      router: { providerId: id, model: "deepseek-flash" },
      worker: explicitWorker,
      applyRouter: true,
    });
  });

  it("clears discovery results when the API key changes", async () => {
    const { bridge } = bridgeMock();
    render(
      <OnboardingWizard
        initialState={initialState()}
        bridge={bridge}
        onCompleted={() => undefined}
      />,
    );
    await enterModelStep();
    fireEvent.click(screen.getByTestId("model-preset-custom"));
    fireEvent.change(screen.getByTestId("model-base-url"), {
      target: { value: "http://127.0.0.1:3939/v1" },
    });
    fireEvent.change(screen.getByTestId("model-secret"), { target: { value: "first-key-123" } });
    fireEvent.click(screen.getByTestId("model-discover-button"));
    await screen.findByTestId("model-discovered-item-0");
    fireEvent.change(screen.getByTestId("model-secret"), { target: { value: "second-key-123" } });
    expect(screen.queryByTestId("model-discovered-list")).toBeNull();
    expect(screen.getByTestId("model-discover-button").textContent).toContain("获取模型列表");
  });

  it("honors 现在准备本机 together with 跳过模型 instead of silently dropping VM preparation", async () => {
    const { bridge } = bridgeMock();
    const onCompleted = vi.fn();
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();
    fireEvent.click(screen.getByTestId("onb-vm-prepare"));
    expect(screen.getByTestId("onb-skip-model").textContent).toContain("先准备本机");
    fireEvent.click(screen.getByTestId("onb-skip-model"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.completeOnboarding).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredModelProvider: null,
        credentialsConfigured: false,
        resourcePolicy: expect.objectContaining({ autoStartPolicy: "when_needed" }),
      }),
    );
    expect(mocks.upsertModelProvider).not.toHaveBeenCalled();
    expect(mocks.startBootstrap).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("agent-in-box:bootstrap-autostart")).toBeNull();
  });

  it("keeps explicit VM preparation intent for post-restart recovery without double-starting", async () => {
    const { bridge } = bridgeMock();
    const onCompleted = vi.fn();
    mocks.completeOnboarding.mockResolvedValueOnce({
      ...completeResult(),
      restartRequired: true,
    });
    render(
      <OnboardingWizard initialState={initialState()} bridge={bridge} onCompleted={onCompleted} />,
    );
    await enterModelStep();
    fireEvent.click(screen.getByTestId("onb-vm-prepare"));
    fireEvent.click(screen.getByTestId("onb-skip-model"));

    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(mocks.startBootstrap).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("agent-in-box:bootstrap-autostart")).toBe("1");
  });

  it("keeps everything typed in the model step after going back and forward", async () => {
    const { bridge } = bridgeMock();
    render(
      <OnboardingWizard
        initialState={initialState()}
        bridge={bridge}
        onCompleted={() => undefined}
      />,
    );
    await enterModelStep();

    fireEvent.click(screen.getByTestId("model-preset-custom"));
    fireEvent.change(screen.getByTestId("model-base-url"), {
      target: { value: "http://127.0.0.1:3939/v1" },
    });
    fireEvent.change(screen.getByTestId("model-id-input"), {
      target: { value: "hand-typed-model" },
    });
    fireEvent.change(screen.getByTestId("model-secret"), { target: { value: "sk-draft-secret" } });

    // 上一步 hides the model step instead of unmounting the form.
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByTestId("model-base-url").closest("[hidden]")).toBeTruthy();

    fireEvent.click(screen.getByTestId("onb-storage-next"));
    expect(screen.getByTestId("model-base-url").closest("[hidden]")).toBeNull();
    expect((screen.getByTestId("model-base-url") as HTMLInputElement).value).toBe(
      "http://127.0.0.1:3939/v1",
    );
    expect((screen.getByTestId("model-id-input") as HTMLInputElement).value).toBe(
      "hand-typed-model",
    );
    expect((screen.getByTestId("model-secret") as HTMLInputElement).value).toBe("sk-draft-secret");
    expect(screen.getByTestId("model-preset-custom").getAttribute("aria-pressed")).toBe("true");

    // The preserved draft still validates and saves normally.
    fireEvent.click(screen.getByTestId("model-validate-save"));
    await waitFor(() => expect(mocks.validateModelDraft).toHaveBeenCalledTimes(1));
    expect(mocks.validateModelDraft.mock.calls[0]?.[0]).toMatchObject({
      model: "hand-typed-model",
      secret: "sk-draft-secret",
    });
    await waitFor(() => expect(mocks.completeOnboarding).toHaveBeenCalledTimes(1));
  });
});
