import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { net } from "electron";
import { fetchRuntimeAsset } from "./runtime-fetch";

vi.mock("electron", () => ({ net: { request: vi.fn() } }));

function start(init: RequestInit = {}) {
  const request = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    abort: vi.fn(() => request.emit("abort")),
  });
  vi.mocked(net.request).mockReturnValueOnce(request as unknown as Electron.ClientRequest);
  const controller = new AbortController();
  const response = fetchRuntimeAsset("https://example.org", {
    ...init,
    signal: controller.signal,
  });
  return { request, controller, response };
}

describe("runtime network adapter", () => {
  it("returns redirects to the caller without following them", async () => {
    const { request, response } = start();
    expect(net.request).toHaveBeenCalledWith(
      expect.objectContaining({ redirect: "manual", credentials: "omit" }),
    );
    request.emit("redirect", 302, "GET", "https://example.org/next");
    expect((await response).headers.get("location")).toBe("https://example.org/next");
    expect(request.abort).toHaveBeenCalled();
  });
  it("streams binary data and forwards request and response headers", async () => {
    const { request, response } = start({ headers: { accept: "application/json" } });
    expect(net.request).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { accept: "application/json" } }),
    );
    const body = Object.assign(new PassThrough(), {
      statusCode: 200,
      headers: { "content-length": "2" },
    });
    request.emit("response", body);
    body.end(Buffer.from([255, 0]));
    const resolved = await response;
    expect(resolved.headers.get("content-length")).toBe("2");
    expect(new Uint8Array(await resolved.arrayBuffer())).toEqual(new Uint8Array([255, 0]));
  });
  it("interrupts a stalled body after headers", async () => {
    const { controller, request, response } = start();
    request.emit("response", Object.assign(new PassThrough(), { statusCode: 200 }));
    const text = (await response).text();
    controller.abort(new Error("deadline"));
    await expect(text).rejects.toThrow("deadline");
    expect(request.abort).toHaveBeenCalled();
  });
});
