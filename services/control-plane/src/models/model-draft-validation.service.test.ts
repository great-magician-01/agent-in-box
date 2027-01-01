import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelDraftValidationRequest, ModelProviderUpsert } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";
import type { ModelCredentialProvider } from "./credential-provider";
import { ModelProviderService } from "./model-provider.service";
import { ModelValidationService, type ModelValidationOptions } from "./model-validation.service";

const TYPED_SECRET = "sk-typed-draft-secret-never-leak";
const STORED_SECRET = "sk-stored-draft-secret-never-leak";
const OPENAI_URL = "https://8.8.8.8/v1";

interface FetchCall {
  url: string;
  init: RequestInit;
}

let ctx: TestContext;
let settings: SettingsService;
let providers: ModelProviderService;
let getSecret: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  ctx = await createTestContext();
  settings = new SettingsService(ctx.app.db);
  providers = new ModelProviderService(ctx.app.db, settings);
  getSecret = vi.fn(async () => STORED_SECRET);
});

afterEach(async () => {
  await ctx.close();
});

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

function makeService(
  fetchImpl: typeof fetch,
  options: Omit<ModelValidationOptions, "fetchImpl"> = {},
): ModelValidationService {
  const credentials: ModelCredentialProvider = {
    getSecret: getSecret as unknown as (providerId: string) => Promise<string>,
  };
  return new ModelValidationService(providers, credentials, { fetchImpl, ...options });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function openAiText(text = "pong"): Record<string, unknown> {
  return {
    id: "chatcmpl-draft",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  };
}

function openAiToolCall(name = "ping_probe"): Record<string, unknown> {
  return {
    id: "chatcmpl-tool",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name, arguments: '{"ok":true}' } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  };
}

function anthropicText(text = "pong"): Record<string, unknown> {
  return {
    id: "msg_draft",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
  };
}

function anthropicToolUse(): Record<string, unknown> {
  return {
    id: "msg_tool",
    type: "message",
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_1", name: "ping_probe", input: { ok: true } }],
    stop_reason: "tool_use",
  };
}

function draftProvider(overrides: Partial<ModelProviderUpsert> = {}): ModelProviderUpsert {
  return {
    baseUrl: OPENAI_URL,
    api: "openai-completions",
    credentialProviderId: "draft-key",
    models: [{ id: "draft-model", input: ["text"] }, { id: "other-model" }],
    enabled: true,
    ...overrides,
  };
}

function draftRequest(
  overrides: Partial<ModelDraftValidationRequest> = {},
): ModelDraftValidationRequest {
  return {
    provider: draftProvider(),
    model: "draft-model",
    ...overrides,
  };
}

describe("ModelValidationService.validateDraft", () => {
  it("validates an unsaved draft with a typed secret without writing DB or reading store", async () => {
    const beforeProviders = await providers.list();
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText()));
    const service = makeService(fetchImpl);

    const result = await service.validateDraft(
      draftRequest({
        secret: `  ${TYPED_SECRET}  `,
        credentialProviderId: "draft-key",
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      providerId: null,
      model: "draft-model",
      supportsImage: false,
      upstreamStatus: 200,
      error: null,
    });
    expect(result.toolsVerified).toBeUndefined();
    expect(result.imageVerified).toBeUndefined();
    expect("toolsVerified" in result).toBe(false);
    expect("imageVerified" in result).toBe(false);
    expect(getSecret).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${OPENAI_URL}/chat/completions`);
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${TYPED_SECRET}`,
    );
    expect(JSON.stringify(result)).not.toContain(TYPED_SECRET);
    expect(await providers.list()).toEqual(beforeProviders);
    expect(await settings.modelSelection()).toEqual({ worker: null, router: null });
  });

  it("reads the credential reference from the request override or draft provider", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText()));
    const service = makeService(fetchImpl);

    await service.validateDraft(draftRequest({ credentialProviderId: "override-key" }));
    expect(getSecret).toHaveBeenLastCalledWith("override-key");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${STORED_SECRET}`,
    );

    await service.validateDraft(draftRequest());
    expect(getSecret).toHaveBeenLastCalledWith("draft-key");
    expect(getSecret).toHaveBeenCalledTimes(2);
  });

  it("sends no credential and reads no store for none-capability drafts", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText()));
    const service = makeService(fetchImpl);
    const result = await service.validateDraft(
      draftRequest({
        provider: draftProvider({
          credentialCapability: "none",
          credentialProviderId: "unused-ref",
        }),
        secret: TYPED_SECRET,
      }),
    );
    expect(result.ok).toBe(true);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
    expect(getSecret).not.toHaveBeenCalled();
  });

  it("rejects bot credential references and never calls upstream for them", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText()));
    const service = makeService(fetchImpl);
    await expect(
      service.validateDraft(draftRequest({ credentialProviderId: "bot-telegram" })),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      service.validateDraft(
        draftRequest({
          provider: draftProvider({ credentialProviderId: "bot-main" }),
          secret: TYPED_SECRET,
        }),
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(calls).toHaveLength(0);
    expect(getSecret).not.toHaveBeenCalled();
  });

  it("returns model_not_configured without probing when model is outside draft models", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText()));
    const service = makeService(fetchImpl);
    const result = await service.validateDraft(
      draftRequest({ model: "not-in-draft", probeTools: true, probeImage: true }),
    );
    expect(result).toMatchObject({
      ok: false,
      model: "not-in-draft",
      error: { code: "model_not_configured" },
      toolsVerified: false,
      imageVerified: false,
    });
    expect(calls).toHaveLength(0);
    expect(getSecret).not.toHaveBeenCalled();
  });

  it.each([
    [
      "empty body",
      () => new Response("", { status: 200, headers: { "content-type": "application/json" } }),
    ],
    [
      "HTML content-type",
      () =>
        new Response("<html><body>login</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ],
    [
      "HTML body with JSON header",
      () =>
        new Response("  <!DOCTYPE html><html></html>", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ],
    ["non-JSON text", () => new Response("ok", { status: 200 })],
    ["empty JSON object", () => jsonResponse({})],
    ["empty choices", () => jsonResponse({ choices: [] })],
    [
      "message without content",
      () => jsonResponse({ choices: [{ message: { role: "assistant", content: "" } }] }),
    ],
    [
      "error envelope with 200",
      () => jsonResponse({ error: { message: `invalid key ${TYPED_SECRET}` } }),
    ],
  ])("rejects 200 invalid success: %s", async (_label, makeResponse) => {
    const { fetchImpl, calls } = mockFetch(async () => makeResponse());
    const service = makeService(fetchImpl);
    const result = await service.validateDraft(draftRequest({ secret: TYPED_SECRET }));

    expect(result.ok).toBe(false);
    expect(result.upstreamStatus).toBe(200);
    expect(result.error).not.toBeNull();
    expect(result.error?.category).toBe("validation_failed");
    expect(result.error?.message).not.toContain(TYPED_SECRET);
    expect(JSON.stringify(result)).not.toContain(TYPED_SECRET);
    expect(calls).toHaveLength(1);
  });

  it("rejects Anthropic empty, HTML and error-envelope 200 responses", async () => {
    const provider = draftProvider({
      baseUrl: "https://1.1.1.1/v1",
      api: "anthropic-messages",
      models: [{ id: "draft-model" }],
    });
    for (const bad of [
      { content: [] },
      { type: "error", error: { type: "invalid_request_error", message: "bad" } },
      {},
    ]) {
      const { fetchImpl } = mockFetch(async () => jsonResponse(bad));
      const result = await makeService(fetchImpl).validateDraft(
        draftRequest({ provider, secret: TYPED_SECRET }),
      );
      expect(result.ok).toBe(false);
      expect(result.error).not.toBeNull();
    }
    const html = mockFetch(
      async () =>
        new Response("<html>nope</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    await expect(
      makeService(html.fetchImpl).validateDraft(draftRequest({ provider, secret: TYPED_SECRET })),
    ).resolves.toMatchObject({ ok: false });
  });

  it("also applies strict success parsing to saved validate()", async () => {
    await providers.upsert("saved", {
      ...draftProvider({ models: [{ id: "draft-model" }] }),
      baseUrl: OPENAI_URL,
    });
    const badFactories: Array<() => Response> = [
      () => new Response("", { status: 200 }),
      () =>
        new Response("<html>gateway</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      () => jsonResponse({ choices: [] }),
    ];
    for (const makeBad of badFactories) {
      const { fetchImpl } = mockFetch(async () => makeBad());
      const result = await makeService(fetchImpl).validate({
        providerId: "saved",
        model: "draft-model",
      });
      expect(result.ok).toBe(false);
      expect(result.error).not.toBeNull();
    }
  });

  it("probes OpenAI tools for real and rejects non-tool or failed responses", async () => {
    const { fetchImpl, calls } = mockFetch(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse(body.tools ? openAiToolCall() : openAiText());
    });
    const result = await makeService(fetchImpl).validateDraft(
      draftRequest({ secret: TYPED_SECRET, probeTools: true }),
    );
    expect(result).toMatchObject({ ok: true, toolsVerified: true, supportsImage: false });
    expect(result.imageVerified).toBeUndefined();
    expect(calls).toHaveLength(2);
    const toolBody = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
    expect(Array.isArray(toolBody.tools)).toBe(true);
    expect(JSON.stringify(toolBody.tools)).toContain("ping_probe");
    expect(toolBody.stream).toBe(false);

    // A polite text reply without tool_calls does not prove tool support.
    const noToolCall = mockFetch(async () => jsonResponse(openAiText("I cannot call tools")));
    const unverified = await makeService(noToolCall.fetchImpl).validateDraft(
      draftRequest({ secret: TYPED_SECRET, probeTools: true }),
    );
    expect(unverified).toMatchObject({ ok: true, toolsVerified: false });

    // Rejection from the endpoint also marks only toolsVerified=false.
    let index = 0;
    const rejected = mockFetch(async () => {
      index += 1;
      return index === 1
        ? jsonResponse(openAiText())
        : jsonResponse({ error: { message: `tools unsupported ${TYPED_SECRET}` } }, 400);
    });
    const rejectedResult = await makeService(rejected.fetchImpl).validateDraft(
      draftRequest({ secret: TYPED_SECRET, probeTools: true, probeImage: true }),
    );
    expect(rejectedResult).toMatchObject({
      ok: true,
      toolsVerified: false,
      // Image probe still runs independently after a failed tool probe.
      imageVerified: false,
    });
    expect(rejectedResult.error).toBeNull();
    expect(JSON.stringify(rejectedResult)).not.toContain(TYPED_SECRET);
  });

  it("probes Anthropic tool_use blocks and headers", async () => {
    const { fetchImpl, calls } = mockFetch(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse(body.tools ? anthropicToolUse() : anthropicText());
    });
    const provider = draftProvider({
      baseUrl: "https://1.1.1.1/v1",
      api: "anthropic-messages",
      models: [{ id: "draft-model" }],
    });
    const result = await makeService(fetchImpl).validateDraft(
      draftRequest({ provider, secret: TYPED_SECRET, probeTools: true }),
    );
    expect(result).toMatchObject({ ok: true, toolsVerified: true });
    expect(calls[1]?.url).toBe("https://1.1.1.1/v1/messages");
    const headers = calls[1]?.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(TYPED_SECRET);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
    expect(JSON.stringify(body.tools)).toContain("input_schema");
  });

  it("probes images over the wire independently of declared input modalities", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText("red")));
    const result = await makeService(fetchImpl).validateDraft(
      draftRequest({
        provider: draftProvider({ models: [{ id: "draft-model", input: ["text"] }] }),
        secret: TYPED_SECRET,
        probeImage: true,
      }),
    );
    // Declared support stays false; actual probed capability is true.
    expect(result).toMatchObject({ ok: true, supportsImage: false, imageVerified: true });
    expect(result.toolsVerified).toBeUndefined();
    expect(calls).toHaveLength(2);
    const imageBody = JSON.parse(String(calls[1]?.init.body)) as {
      messages: Array<{ content: unknown }>;
    };
    expect(JSON.stringify(imageBody.messages[0]?.content)).toContain("data:image/png;base64,");

    // Upstream rejecting image input reports imageVerified=false, ok=true.
    let count = 0;
    const rejected = mockFetch(async () => {
      count += 1;
      return count === 1
        ? jsonResponse(openAiText())
        : jsonResponse({ error: { message: "no vision" } }, 400);
    });
    await expect(
      makeService(rejected.fetchImpl).validateDraft(
        draftRequest({ secret: TYPED_SECRET, probeImage: true }),
      ),
    ).resolves.toMatchObject({ ok: true, imageVerified: false });

    // Anthropic image block uses base64 source and only runs when requested.
    const anth = mockFetch(async () => jsonResponse(anthropicText("red")));
    await expect(
      makeService(anth.fetchImpl).validateDraft(
        draftRequest({
          provider: draftProvider({
            baseUrl: "https://1.1.1.1/v1",
            api: "anthropic-messages",
            models: [{ id: "draft-model" }],
          }),
          secret: TYPED_SECRET,
          probeImage: true,
        }),
      ),
    ).resolves.toMatchObject({ ok: true, imageVerified: true });
    expect(String(anth.calls[1]?.init.body)).toContain('"media_type":"image/png"');
  });

  it("stops after base failure and reports requested probes as false", async () => {
    const { fetchImpl, calls } = mockFetch(async () =>
      jsonResponse({ error: { message: "bad key" } }, 401),
    );
    const result = await makeService(fetchImpl).validateDraft(
      draftRequest({
        secret: TYPED_SECRET,
        probeTools: true,
        probeImage: true,
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      upstreamStatus: 401,
      toolsVerified: false,
      imageVerified: false,
      error: { code: "provider_authentication_failed" },
    });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(TYPED_SECRET);
  });

  it("never leaks secrets from network failures or oversized/HTML bodies", async () => {
    const networkFail = mockFetch(async () => {
      throw new TypeError(`connect failed with Authorization: Bearer ${TYPED_SECRET}`);
    });
    const failed = await makeService(networkFail.fetchImpl).validateDraft(
      draftRequest({ secret: TYPED_SECRET, probeImage: true }),
    );
    expect(failed).toMatchObject({
      ok: false,
      imageVerified: false,
      error: { code: "provider_unreachable" },
    });
    expect(JSON.stringify(failed)).not.toContain(TYPED_SECRET);

    const tooLarge = mockFetch(async () => new Response("x".repeat(4096), { status: 200 }));
    const largeResult = await makeService(tooLarge.fetchImpl, {
      maxResponseBytes: 128,
    }).validateDraft(draftRequest({ secret: TYPED_SECRET }));
    expect(largeResult).toMatchObject({
      ok: false,
      upstreamStatus: 200,
      error: { code: "provider_response_too_large" },
    });
  });

  it("reuses #58 intranet policy: LAN allowed, link-local metadata blocked before fetch", async () => {
    const lan = mockFetch(async () => jsonResponse(openAiText()));
    const lanResult = await makeService(lan.fetchImpl).validateDraft(
      draftRequest({
        provider: draftProvider({
          baseUrl: "http://192.168.1.20:3000/v1",
          credentialCapability: "none",
        }),
      }),
    );
    expect(lanResult).toMatchObject({ ok: true });
    expect(lan.calls[0]?.url).toBe("http://192.168.1.20:3000/v1/chat/completions");

    const metadata = mockFetch(async () => jsonResponse(openAiText()));
    const metaResult = await makeService(metadata.fetchImpl).validateDraft(
      draftRequest({
        provider: draftProvider({
          baseUrl: "http://169.254.169.254/latest/meta-data",
          credentialCapability: "none",
        }),
        secret: TYPED_SECRET,
      }),
    );
    expect(metaResult).toMatchObject({
      ok: false,
      upstreamStatus: null,
      error: { code: "provider_unreachable" },
    });
    expect(metadata.calls).toHaveLength(0);
  });

  it("validates draft field types without touching DB or upstream", async () => {
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse(openAiText()));
    const service = makeService(fetchImpl);
    await expect(service.validateDraft(draftRequest({ model: "   " }))).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(
      service.validateDraft(draftRequest({ probeTools: "yes" as unknown as boolean })),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      service.validateDraft(
        draftRequest({ provider: draftProvider({ baseUrl: "https://u:p@8.8.8.8/v1" }) }),
      ),
    ).rejects.toBeInstanceOf(PersistenceError);
    expect(calls).toHaveLength(0);
    expect(getSecret).not.toHaveBeenCalled();
    expect(await providers.list()).toEqual([]);
  });
});
