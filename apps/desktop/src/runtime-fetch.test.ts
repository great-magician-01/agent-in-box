import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { net } from "electron";
import { fetchRuntimeAsset } from "./runtime-fetch";

vi.mock("electron", () => ({ net: { request: vi.fn() } }));

function start() {
  const request = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    abort: vi.fn(() => request.emit("abort")),
  });
  vi.mocked(net.request).mockReturnValueOnce(request as unknown as Electron.ClientRequest);
  const controller = new AbortController();
  const response = fetchRuntimeAsset("https://example.org", controller);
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
  it("streams binary data", async () => {
    const { request, response } = start();
    const body = Object.assign(new PassThrough(), { statusCode: 200 });
    request.emit("response", body);
    body.end(Buffer.from([255, 0]));
    expect(new Uint8Array(await (await response).arrayBuffer())).toEqual(new Uint8Array([255, 0]));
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
