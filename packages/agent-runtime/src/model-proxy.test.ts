import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startModelProxy } from "./model-proxy";

interface Upstream {
  baseUrl: string;
  close(): Promise<void>;
}

describe("startModelProxy", () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup().catch(() => undefined);
    }
  });

  function startUpstream(
    onRequest: (request: IncomingMessage, response: ServerResponse, body: Buffer) => void,
  ): Promise<Upstream> {
    const server: Server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => onRequest(request, response, Buffer.concat(chunks)));
    });
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port;
        const close = (): Promise<void> =>
          new Promise((done) => {
            server.close(() => done());
          });
        cleanups.push(close);
        resolve({ baseUrl: `http://127.0.0.1:${port}`, close });
      });
    });
  }

  function proxyFor(
    baseUrl: string,
    api: "openai-completions" | "anthropic-messages",
    credential = "gateway-secret-value",
  ) {
    const proxyPromise = startModelProxy({ baseUrl, api, credential, allowInsecure: true });
    cleanups.push(async () => {
      const proxy = await proxyPromise;
      await proxy.close();
    });
    return proxyPromise;
  }

  it("rejects insecure, loopback, credentialed, query or hash gateway URLs and bad credentials", async () => {
    const base = { api: "openai-completions" as const, credential: "gateway-secret" };
    for (const baseUrl of [
      "http://gateway.example/v1",
      "https://127.0.0.1/v1",
      "https://localhost/v1",
      "https://[::1]/v1",
      "https://0.0.0.0/v1",
      "https://gateway.example/v1?key=1",
      "https://gateway.example/v1#fragment",
      "https://user:pass@gateway.example/v1",
      "https://user@gateway.example/v1",
      "not-a-url",
    ]) {
      await expect(startModelProxy({ ...base, baseUrl })).rejects.toThrow();
    }
    await expect(
      startModelProxy({ ...base, baseUrl: "https://gateway.example/v1", credential: "" }),
    ).rejects.toThrow();
    await expect(
      startModelProxy({
        ...base,
        baseUrl: "https://gateway.example/v1",
        credential: "x".repeat(4097),
      }),
    ).rejects.toThrow();
  });

  it("injects the gateway credential and strips the client token for openai-completions", async () => {
    let seen: {
      method: string;
      url: string;
      headers: IncomingHttpHeaders;
      body: string;
    } | null = null;
    const upstream = await startUpstream((request, response, body) => {
      seen = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: body.toString("utf8"),
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ received: true }));
    });
    const proxy = await proxyFor(`${upstream.baseUrl}/v1`, "openai-completions");
    const payload = JSON.stringify({ model: "m" });
    const response = await fetch(`${proxy.url}/v1/chat/completions?stream=false&x=1`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxy.token}`,
        "x-api-key": "client-noise",
        "content-type": "application/json",
        accept: "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "beta-one",
      },
      body: payload,
    });
    expect(response.status).toBe(200);
    expect(seen).not.toBeNull();
    const captured = seen as unknown as {
      method: string;
      url: string;
      headers: IncomingHttpHeaders;
      body: string;
    };
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe("/v1/chat/completions?stream=false&x=1");
    expect(captured.body).toBe(payload);
    expect(captured.headers.authorization).toBe("Bearer gateway-secret-value");
    expect(captured.headers["x-api-key"]).toBeUndefined();
    expect(captured.headers["content-type"]).toBe("application/json");
    expect(captured.headers.accept).toBe("application/json");
    expect(captured.headers["anthropic-version"]).toBe("2023-06-01");
    expect(captured.headers["anthropic-beta"]).toBe("beta-one");
    expect(captured.headers.host).toBe(new URL(upstream.baseUrl).host);
    expect(JSON.stringify(captured)).not.toContain(proxy.token);
  });

  it("injects the gateway credential and strips the client token for anthropic-messages", async () => {
    let headers: IncomingHttpHeaders | null = null;
    const upstream = await startUpstream((request, response) => {
      headers = request.headers;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
    const proxy = await proxyFor(`${upstream.baseUrl}/v1`, "anthropic-messages");
    const response = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": proxy.token,
        authorization: "Bearer client-noise",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "messages-beta",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(headers).not.toBeNull();
    const captured = headers as unknown as IncomingHttpHeaders;
    expect(captured["x-api-key"]).toBe("gateway-secret-value");
    expect(captured.authorization).toBeUndefined();
    expect(captured["anthropic-version"]).toBe("2023-06-01");
    expect(captured["anthropic-beta"]).toBe("messages-beta");

    const wrongHeader = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(wrongHeader.status).toBe(401);
  });

  it("serves healthz, requires the token and rejects paths outside the gateway base path", async () => {
    let calls = 0;
    const upstream = await startUpstream((_request, response) => {
      calls += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
    const proxy = await proxyFor(`${upstream.baseUrl}/v1`, "openai-completions");
    const health = await fetch(`${proxy.url}/healthz`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ ok: true });

    const missing = await fetch(`${proxy.url}/v1/models`);
    expect(missing.status).toBe(401);
    const wrong = await fetch(`${proxy.url}/v1/models`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);
    const outside = await fetch(`${proxy.url}/v2/models`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    expect(outside.status).toBe(404);
    const traversal = await fetch(`${proxy.url}/v1/../admin`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    expect(traversal.status).toBe(404);
    expect(calls).toBe(0);

    const allowed = await fetch(`${proxy.url}/v1/models`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    expect(allowed.status).toBe(200);
    expect(calls).toBe(1);
  });

  it("rejects cross-origin redirects, returns same-origin redirects and hides upstream error bodies", async () => {
    const upstream = await startUpstream((request, response) => {
      if (request.url === "/v1/chat/completions?case=cross") {
        response.writeHead(302, { location: "https://other.example/v1/models" });
        response.end();
        return;
      }
      if (request.url === "/v1/chat/completions?case=same") {
        response.writeHead(307, { location: "/v1/target" });
        response.end();
        return;
      }
      response.writeHead(503, "Gateway Overloaded", { "content-type": "text/plain" });
      response.end("UPSTREAM_SECRET_BODY");
    });
    const proxy = await proxyFor(`${upstream.baseUrl}/v1`, "openai-completions");
    const auth = { authorization: `Bearer ${proxy.token}` };

    const cross = await fetch(`${proxy.url}/v1/chat/completions?case=cross`, {
      headers: auth,
      redirect: "manual",
    });
    expect(cross.status).toBe(502);

    const same = await fetch(`${proxy.url}/v1/chat/completions?case=same`, {
      headers: auth,
      redirect: "manual",
    });
    expect(same.status).toBe(307);
    expect(same.headers.get("location")).toBe("/v1/target");

    const failure = await fetch(`${proxy.url}/v1/chat/completions?case=fail`, { headers: auth });
    expect(failure.status).toBe(503);
    expect(failure.statusText).toBe("Gateway Overloaded");
    const text = await failure.text();
    expect(text).not.toContain("UPSTREAM_SECRET_BODY");
    expect(text).not.toContain("gateway-secret-value");
    expect(text).not.toContain(proxy.token);
  });

  it("streams an SSE response through without buffering", async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const upstream = await startUpstream((request, response) => {
      if (request.url !== "/v1/chat/completions") {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write("data: one\n\n");
      void secondGate.then(() => {
        response.write("data: two\n\n");
        response.end();
      });
    });
    const proxy = await proxyFor(`${upstream.baseUrl}/v1`, "openai-completions");
    const response = await fetch(`${proxy.url}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("proxy response has no body");
    const decoder = new TextDecoder();
    const first = await Promise.race([reader.read(), timeoutReject(2000)]);
    if (first.done) throw new Error("proxy closed the stream before the first chunk");
    let accumulated = decoder.decode(first.value, { stream: true });
    expect(accumulated).toContain("data: one");
    releaseSecond();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      accumulated += decoder.decode(chunk.value, { stream: true });
    }
    expect(accumulated).toContain("data: two");
  });

  it("maps Pi /chat/completions onto root, /v1 and custom-prefix gateways over real HTTP without duplicating v1", async () => {
    const seenUrls: string[] = [];
    const seenAuth: Array<string | undefined> = [];
    const seenApiKeys: Array<string | string[] | undefined> = [];
    const upstream = await startUpstream((request, response, body) => {
      seenUrls.push(request.url ?? "");
      seenAuth.push(request.headers.authorization);
      seenApiKeys.push(request.headers["x-api-key"]);
      expect(body.toString("utf8")).toBe(JSON.stringify({ model: "pi-model" }));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });

    const cases = [
      { basePath: "", clientPath: "/chat/completions", upstreamPath: "/chat/completions" },
      { basePath: "/", clientPath: "/chat/completions", upstreamPath: "/chat/completions" },
      { basePath: "/v1", clientPath: "/chat/completions", upstreamPath: "/v1/chat/completions" },
      { basePath: "/v1/", clientPath: "/chat/completions", upstreamPath: "/v1/chat/completions" },
      {
        basePath: "/v1",
        clientPath: "/v1/chat/completions?stream=false",
        upstreamPath: "/v1/chat/completions?stream=false",
      },
      {
        basePath: "",
        clientPath: "/v1/chat/completions",
        upstreamPath: "/v1/chat/completions",
      },
      {
        basePath: "/gateway/openai",
        clientPath: "/chat/completions",
        upstreamPath: "/gateway/openai/chat/completions",
      },
      {
        basePath: "/gateway/openai/v1",
        clientPath: "/chat/completions",
        upstreamPath: "/gateway/openai/v1/chat/completions",
      },
      {
        basePath: "/gateway/openai/v1",
        clientPath: "/v1/chat/completions",
        upstreamPath: "/gateway/openai/v1/chat/completions",
      },
    ];

    for (const item of cases) {
      const proxy = await proxyFor(
        `${upstream.baseUrl}${item.basePath}`,
        "openai-completions",
        "pi-upstream-secret",
      );
      const response = await fetch(`${proxy.url}${item.clientPath}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${proxy.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "pi-model" }),
      });
      expect(response.status, `${item.basePath} <- ${item.clientPath}`).toBe(200);
      await response.json();
      await proxy.close();
    }

    expect(seenUrls).toEqual(cases.map((item) => item.upstreamPath));
    expect(seenAuth).toEqual(cases.map(() => "Bearer pi-upstream-secret"));
    expect(seenApiKeys).toEqual(cases.map(() => undefined));
    expect(JSON.stringify(seenUrls)).not.toContain("v1/v1");
  });

  it("maps Claude /v1/messages and count_tokens onto root, /v1 and custom-prefix gateways over real HTTP without duplicating v1", async () => {
    const seenUrls: string[] = [];
    const seenApiKeys: Array<string | string[] | undefined> = [];
    const seenAuth: Array<string | undefined> = [];
    const upstream = await startUpstream((request, response) => {
      seenUrls.push(request.url ?? "");
      seenApiKeys.push(request.headers["x-api-key"]);
      seenAuth.push(request.headers.authorization);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });

    const cases = [
      { basePath: "", clientPath: "/v1/messages", upstreamPath: "/v1/messages" },
      { basePath: "/", clientPath: "/v1/messages", upstreamPath: "/v1/messages" },
      { basePath: "/v1", clientPath: "/v1/messages", upstreamPath: "/v1/messages" },
      {
        basePath: "/v1/",
        clientPath: "/v1/messages?beta=true",
        upstreamPath: "/v1/messages?beta=true",
      },
      {
        basePath: "/gateway/claude",
        clientPath: "/v1/messages",
        upstreamPath: "/gateway/claude/v1/messages",
      },
      {
        basePath: "/gateway/claude/v1",
        clientPath: "/v1/messages",
        upstreamPath: "/gateway/claude/v1/messages",
      },
      {
        basePath: "",
        clientPath: "/v1/messages/count_tokens",
        upstreamPath: "/v1/messages/count_tokens",
      },
      {
        basePath: "/v1",
        clientPath: "/v1/messages/count_tokens",
        upstreamPath: "/v1/messages/count_tokens",
      },
      {
        basePath: "/custom/prefix",
        clientPath: "/v1/messages/count_tokens",
        upstreamPath: "/custom/prefix/v1/messages/count_tokens",
      },
    ];

    for (const item of cases) {
      const proxy = await proxyFor(
        `${upstream.baseUrl}${item.basePath}`,
        "anthropic-messages",
        "claude-upstream-secret",
      );
      const response = await fetch(`${proxy.url}${item.clientPath}`, {
        method: "POST",
        headers: {
          "x-api-key": proxy.token,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(response.status, `${item.basePath} <- ${item.clientPath}`).toBe(200);
      await response.json();
      await proxy.close();
    }

    expect(seenUrls).toEqual(cases.map((item) => item.upstreamPath));
    expect(seenApiKeys).toEqual(cases.map(() => "claude-upstream-secret"));
    expect(seenAuth).toEqual(cases.map(() => undefined));
    expect(JSON.stringify(seenUrls)).not.toContain("v1/v1");
  });

  it("rejects non-endpoint paths on prefixed gateways without calling upstream", async () => {
    let calls = 0;
    const upstream = await startUpstream((_request, response) => {
      calls += 1;
      response.writeHead(200);
      response.end("{}");
    });
    const proxy = await proxyFor(`${upstream.baseUrl}/custom/v1`, "openai-completions");
    const headers = { authorization: `Bearer ${proxy.token}` };
    for (const path of [
      "/v2/models",
      "/admin",
      "/custom/v1/chat/completions/extra",
      "/v1/%2e%2e/admin",
    ]) {
      const response = await fetch(`${proxy.url}${path}`, { method: "POST", headers, body: "{}" });
      expect(response.status, path).toBe(404);
    }
    expect(calls).toBe(0);
  });

  it("closes the loopback listener", async () => {
    const proxy = await startModelProxy({
      baseUrl: "https://gateway.example/v1",
      api: "openai-completions",
      credential: "gateway-secret-value",
    });
    await expect(fetch(`${proxy.url}/healthz`)).resolves.toMatchObject({ status: 200 });
    await proxy.close();
    await expect(fetch(`${proxy.url}/healthz`)).rejects.toThrow();
  });
});

function timeoutReject(milliseconds: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for the next stream chunk")),
      milliseconds,
    );
    timer.unref();
  });
}
