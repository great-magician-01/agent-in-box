import { beforeEach, describe, expect, it, vi } from "vitest";
import { PersistenceError } from "../persistence/errors";
import type { ModelCredentialProvider } from "./credential-provider";
import { ModelProviderService } from "./model-provider.service";
import { ModelValidationService, type ModelValidationOptions } from "./model-validation.service";

const SECRET = "sk-test-secret-value-never-returned";
const TYPED_SECRET = "sk-typed-in-the-editor-value";
// Literal public addresses keep assertSafeOutboundUrl off the DNS resolver.
const OPENAI_URL = "https://8.8.8.8/v1";
const ANTHROPIC_URL = "https://1.1.1.1/v1";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeService(
  fetchImpl: typeof fetch,
  credentials: Partial<ModelCredentialProvider> = {},
  options: Omit<ModelValidationOptions, "fetchImpl"> = {},
): ModelValidationService {
  return new ModelValidationService(
    // discover() works on the request alone and never reads stored providers.
    {} as ModelProviderService,
    credentials as ModelCredentialProvider,
    { fetchImpl, ...options },
  );
}

const storedKey = {
  getSecret: vi.fn(async () => SECRET),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ModelValidationService.discover", () => {
  it("lists OpenAI-shaped models with the stored key in a GET request", async () => {
    const { fetchImpl, calls } = mockFetch(async () =>
      jsonResponse({
        object: "list",
        data: [
          { id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" },
          { id: "deepseek-flash", object: "model", owned_by: "deepseek" },
        ],
      }),
    );
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      credentialProviderId: "openai-key",
    });

    expect(result).toMatchObject({ ok: true, upstreamStatus: 200, error: null });
    expect(result.latencyMs).not.toBeNull();
    expect(result.models).toEqual([{ id: "deepseek-v4-pro" }, { id: "deepseek-flash" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${OPENAI_URL}/models`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.body).toBeUndefined();
    expect(calls[0]?.init.redirect).toBe("error");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${SECRET}`,
    );
    expect(storedKey.getSecret).toHaveBeenCalledWith("openai-key");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("prefers a typed key and never reads the credential store for it", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse({ data: [] }));
    const getSecret = vi.fn(async () => SECRET);
    const service = makeService(fetchImpl, { getSecret });

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      credentialProviderId: "openai-key",
      secret: `  ${TYPED_SECRET}  `,
    });

    expect(result).toMatchObject({ ok: true, models: [] });
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${TYPED_SECRET}`,
    );
    expect(getSecret).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(TYPED_SECRET);
  });

  it("uses Anthropic headers and keeps display names", async () => {
    const { fetchImpl, calls } = mockFetch(async () =>
      jsonResponse({
        data: [
          { type: "model", id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
          { type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" },
        ],
        has_more: false,
      }),
    );
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: ANTHROPIC_URL,
      api: "anthropic-messages",
      credentialProviderId: "anthropic-key",
    });

    expect(result.models).toEqual([
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ]);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(SECRET);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers.authorization).toBeUndefined();
  });

  it("sends no credential for an unauthenticated gateway", async () => {
    const { fetchImpl } = mockFetch(async (_url, init) => {
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBeUndefined();
      expect(headers["x-api-key"]).toBeUndefined();
      return jsonResponse({ data: [{ id: "qwen3.8:local" }] });
    });
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({ baseUrl: OPENAI_URL, api: "openai-completions" });

    expect(result).toMatchObject({ ok: true, models: [{ id: "qwen3.8:local" }] });
    expect(storedKey.getSecret).not.toHaveBeenCalled();
  });

  it("keeps limits that name the context window and the output explicitly", async () => {
    const { fetchImpl } = mockFetch(async () =>
      jsonResponse({
        data: [
          // OpenRouter-style listing.
          {
            id: "anthropic/claude-sonnet-5-5",
            name: "Anthropic: Claude Sonnet 5.5",
            context_length: 1_000_000,
            top_provider: { max_completion_tokens: 128_000 },
          },
          // vLLM-style listing; a bare max_tokens may be a mislabelled window.
          { id: "qwen3.8-32b", max_model_len: 131072, max_tokens: 131072 },
          // Output above the declared window is dropped rather than saved.
          { id: "broken-limits", context_length: 8192, max_output_tokens: 64000 },
          { id: "same-name", name: "same-name" },
          { id: "dup-model", name: "Duplicate" },
          { id: "dup-model" },
          { name: "no id" },
          { id: 42 },
          { id: "   " },
        ],
      }),
    );
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result.ok).toBe(true);
    expect(result.models).toEqual([
      {
        id: "anthropic/claude-sonnet-5-5",
        name: "Anthropic: Claude Sonnet 5.5",
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
      { id: "qwen3.8-32b", contextWindow: 131072 },
      { id: "broken-limits", contextWindow: 8192 },
      { id: "same-name" },
      { id: "dup-model", name: "Duplicate" },
    ]);
  });

  it("accepts a bare array and caps very long listings", async () => {
    const data = Array.from({ length: 1500 }, (_, index) => ({ id: `model-${index}` }));
    const { fetchImpl } = mockFetch(async () => jsonResponse(data));
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result.ok).toBe(true);
    expect(result.models).toHaveLength(1000);
    expect(result.models.at(-1)).toEqual({ id: "model-999" });
  });

  it.each([
    [404, "models_endpoint_unsupported"],
    [405, "models_endpoint_unsupported"],
    [400, "models_endpoint_unsupported"],
    [401, "provider_authentication_failed"],
    [403, "provider_access_denied"],
    [429, "provider_rate_limited"],
    [500, "provider_unavailable"],
    [504, "provider_timeout"],
  ])("classifies HTTP %i as %s", async (status, code) => {
    const { fetchImpl, calls } = mockFetch(async () =>
      jsonResponse({ error: { message: `upstream detail ${SECRET}` } }, status),
    );
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      credentialProviderId: "openai-key",
    });

    expect(result).toMatchObject({
      ok: false,
      models: [],
      upstreamStatus: status,
      error: { code },
    });
    expect(result.error?.message).toMatch(/[\u4e00-\u9fff]/);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(calls).toHaveLength(1);
  });

  it("tells the operator to type IDs when the endpoint is unsupported", async () => {
    const { fetchImpl } = mockFetch(async () => new Response("not found", { status: 404 }));
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result.error).toEqual({
      code: "models_endpoint_unsupported",
      message: expect.stringContaining("手动填写模型 ID"),
    });
  });

  it("distinguishes a missing credential from an unavailable credential bridge", async () => {
    const getSecret = vi.fn(async (providerId: string) => {
      if (providerId === "missing-key") {
        throw new PersistenceError("validation_failed", "系统安全存储中没有该凭据");
      }
      throw new PersistenceError("unavailable", "Electron 凭据桥不可用");
    });
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse({ data: [] }));
    const service = makeService(fetchImpl, { getSecret });

    const missing = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      credentialProviderId: "missing-key",
    });
    expect(missing).toMatchObject({
      ok: false,
      upstreamStatus: null,
      error: { code: "credential_missing" },
    });
    expect(missing.error?.message).toContain("API Key");

    const bridge = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      credentialProviderId: "bridge-key",
    });
    expect(bridge).toMatchObject({ error: { code: "credential_unavailable" } });
    expect(bridge.error?.message).toContain("凭据桥");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["not json", null],
    ['{"object":"list"}', null],
    ['{"data":{"id":"not-a-list"}}', null],
  ])("reports an unrecognizable model list %s", async (body) => {
    const { fetchImpl } = mockFetch(async () => new Response(body as string, { status: 200 }));
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result).toMatchObject({
      ok: false,
      upstreamStatus: 200,
      error: { code: "models_response_invalid" },
    });
  });

  it("bounds the upstream model list", async () => {
    const { fetchImpl } = mockFetch(
      async () =>
        new Response(JSON.stringify({ data: [{ id: "m" }] }).padEnd(2048, " "), { status: 200 }),
    );
    const service = makeService(fetchImpl, storedKey, { maxDiscoveryBytes: 64 });

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result).toMatchObject({
      ok: false,
      upstreamStatus: 200,
      error: { code: "provider_response_too_large" },
    });
  });

  it("classifies a connection failure as unreachable without leaking the key", async () => {
    const { fetchImpl } = mockFetch(async () => {
      throw new TypeError(`fetch failed for Bearer ${TYPED_SECRET}`);
    });
    const service = makeService(fetchImpl, storedKey);

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result).toMatchObject({
      ok: false,
      upstreamStatus: null,
      error: { code: "provider_unreachable" },
    });
    expect(result.latencyMs).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain(TYPED_SECRET);
  });

  it("enforces the short timeout", async () => {
    const { fetchImpl } = mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const service = makeService(fetchImpl, storedKey, { timeoutMs: 20 });

    const result = await service.discover({
      baseUrl: OPENAI_URL,
      api: "openai-completions",
      secret: TYPED_SECRET,
    });

    expect(result).toMatchObject({
      ok: false,
      upstreamStatus: null,
      error: { code: "provider_timeout" },
    });
  });

  it("reaches intranet gateways but never link-local metadata", async () => {
    const { fetchImpl, calls } = mockFetch(async () =>
      jsonResponse({ data: [{ id: "lan-model" }] }),
    );
    const service = makeService(fetchImpl, storedKey);

    const intranet = await service.discover({
      baseUrl: "http://192.168.1.20:3000/v1",
      api: "openai-completions",
      secret: TYPED_SECRET,
    });
    expect(intranet).toMatchObject({ ok: true, models: [{ id: "lan-model" }] });
    expect(calls[0]?.url).toBe("http://192.168.1.20:3000/v1/models");

    const metadata = await service.discover({
      baseUrl: "http://169.254.169.254/latest",
      api: "openai-completions",
      secret: TYPED_SECRET,
    });
    expect(metadata).toMatchObject({
      ok: false,
      upstreamStatus: null,
      error: { code: "provider_unreachable" },
    });
    expect(metadata.error?.message).toContain("链路本地");
    expect(calls).toHaveLength(1);
  });

  it.each([
    [{ api: "openai-completions" }, "不能为空"],
    [{ baseUrl: "ftp://8.8.8.8/v1", api: "openai-completions" }, "HTTP 或 HTTPS"],
    [{ baseUrl: `${OPENAI_URL}?key=1`, api: "openai-completions" }, "查询"],
    [{ baseUrl: "https://user:pass@8.8.8.8/v1", api: "openai-completions" }, "凭据"],
    [{ baseUrl: OPENAI_URL, api: "grpc" }, "不受支持"],
    [
      { baseUrl: OPENAI_URL, api: "openai-completions", credentialProviderId: "Bad Id" },
      "格式无效",
    ],
    [{ baseUrl: OPENAI_URL, api: "openai-completions", secret: "short" }, "8 至 16384"],
    [{ baseUrl: OPENAI_URL, api: "openai-completions", secret: 42 }, "字符串"],
  ])("rejects a malformed request %j", async (request, message) => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse({ data: [] }));
    const service = makeService(fetchImpl, storedKey);

    await expect(service.discover(request as never)).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining(message),
    });
    expect(calls).toHaveLength(0);
    expect(storedKey.getSecret).not.toHaveBeenCalled();
  });
});
