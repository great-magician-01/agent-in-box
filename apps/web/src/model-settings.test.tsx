// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelConfigurationView } from "@agent-in-box/protocol";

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
  },
  ApiRequestError: mocks.ApiRequestError,
}));

vi.mock("./desktop", () => ({
  credentialStatus: vi.fn(async () => null),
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

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.modelConfiguration.mockResolvedValue(configuration());
  mocks.upsertModelProvider.mockResolvedValue(configuration().providers[0]);
  mocks.router.mockResolvedValue({ status: "stopped" });
});

afterEach(() => {
  cleanup();
});

describe("ModelSettings credential capability", () => {
  it("echoes the saved provider capability and submits the selected one", async () => {
    render(<ModelSettings bridge={null} />);
    await screen.findByText("1 套配置");

    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));

    const capability = screen.getByLabelText("凭据能力") as HTMLButtonElement;
    expect(capability.textContent).toContain("可签子密钥");

    fireEvent.click(capability);
    const labels = screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(labels.some((label) => label.includes("可签子密钥"))).toBe(true);
    expect(labels.some((label) => label.includes("仅主密钥"))).toBe(true);
    expect(labels.some((label) => label.includes("无鉴权"))).toBe(true);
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
