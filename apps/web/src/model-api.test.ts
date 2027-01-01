import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelDraftValidationRequest, ModelInputModality } from "@agent-in-box/protocol";
import { api } from "./api";

interface FetchCall {
  path: string;
  method: string;
  body: Record<string, unknown> | undefined;
  hasSignal: boolean;
}

let calls: FetchCall[] = [];

function stubFetch(responseBody: unknown): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        path: String(input),
        method: (init?.method ?? "GET").toUpperCase(),
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined,
        hasSignal: init?.signal !== undefined && init?.signal !== null,
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => responseBody,
      } as unknown as Response;
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("model API client extensions", () => {
  it("posts draft validation requests to validate-draft without a client timeout", async () => {
    const result = {
      ok: true,
      providerId: null,
      model: "m1",
      supportsImage: true,
      checkedAt: new Date().toISOString(),
      latencyMs: 12,
      upstreamStatus: 200,
      error: null,
      toolsVerified: true,
      imageVerified: false,
    };
    stubFetch(result);
    const request: ModelDraftValidationRequest = {
      provider: {
        baseUrl: "http://192.168.1.10:3000/v1",
        api: "openai-completions",
        credentialProviderId: "draft-key",
        models: [{ id: "m1", input: ["text", "image"] as ModelInputModality[] }],
      },
      model: "m1",
      secret: "sk-typed-key",
      credentialProviderId: "draft-key",
      probeTools: true,
      probeImage: true,
    };
    const received = await api.validateModelDraft(request);
    expect(received).toEqual(result);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: "/api/v1/models/validate-draft",
      method: "POST",
      hasSignal: false,
      body: request,
    });
  });

  it("sends applyRouter in a single configuration update and worker-only bodies untouched", async () => {
    const view = {
      providers: [],
      selection: {
        worker: { providerId: "p", model: "wm" },
        router: { providerId: "p", model: "rm" },
      },
      routerLockedByEnv: false,
    };
    stubFetch(view);
    const both = {
      router: { providerId: "p", model: "rm" },
      worker: { providerId: "p", model: "wm" },
      applyRouter: true,
    };
    await expect(api.updateModelConfiguration(both)).resolves.toEqual(view);
    expect(calls[0]).toMatchObject({
      path: "/api/v1/models/configuration",
      method: "PUT",
      body: both,
    });

    stubFetch(view);
    await api.updateModelConfiguration({ worker: { providerId: "p", model: "wm" } });
    expect(calls[0]?.body).toEqual({ worker: { providerId: "p", model: "wm" } });
    expect("router" in (calls[0]?.body ?? {})).toBe(false);
    expect("applyRouter" in (calls[0]?.body ?? {})).toBe(false);
  });

  it("encodes provider ids on deleteModelProvider", async () => {
    stubFetch({ deleted: true, id: "p 1" });
    await expect(api.deleteModelProvider("p 1")).resolves.toEqual({ deleted: true, id: "p 1" });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/models/providers/p%201",
      method: "DELETE",
    });
  });
});
