import { describe, expect, it } from "vitest";
import { assertSafeOutboundUrl } from "./outbound";

describe("assertSafeOutboundUrl", () => {
  it("rejects metadata, private and non-HTTP destinations", async () => {
    await expect(assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data")).rejects.toThrow(
      "私有",
    );
    await expect(assertSafeOutboundUrl("https://10.0.0.5/v1")).rejects.toThrow("私有");
    await expect(assertSafeOutboundUrl("https://192.168.1.1/v1")).rejects.toThrow("私有");
    await expect(assertSafeOutboundUrl("file:///etc/passwd")).rejects.toThrow("HTTP");
  });

  it("classifies WebSocket URLs with the same address rules", async () => {
    await expect(assertSafeOutboundUrl("wss://10.0.0.5/gateway")).rejects.toThrow("私有");
    await expect(
      assertSafeOutboundUrl("ws://127.0.0.1:8080/gateway", { allowLoopback: true }),
    ).resolves.toBeUndefined();
    await expect(assertSafeOutboundUrl("ws://169.254.169.254/latest")).rejects.toThrow("私有");
    await expect(assertSafeOutboundUrl("ftp://example.com/file")).rejects.toThrow("HTTP");
  });

  it("rejects IPv4-mapped loopback and private IPv6 literals", async () => {
    await expect(assertSafeOutboundUrl("http://[::ffff:127.0.0.1]/")).rejects.toThrow("回环");
    await expect(
      assertSafeOutboundUrl("http://[::ffff:127.0.0.1]/", { allowLoopback: true }),
    ).resolves.toBeUndefined();
    await expect(assertSafeOutboundUrl("http://[::ffff:10.0.0.5]/")).rejects.toThrow("私有");
  });

  it("allows loopback only when explicitly requested", async () => {
    await expect(assertSafeOutboundUrl("http://127.0.0.1:11434/v1")).rejects.toThrow("回环");
    await expect(
      assertSafeOutboundUrl("http://127.0.0.1:11434/v1", { allowLoopback: true }),
    ).resolves.toBeUndefined();
  });

  it("allows LAN, Tailscale and ULA destinations only when explicitly requested", async () => {
    for (const url of [
      "http://10.0.0.5:8045/v1",
      "http://172.16.0.9/v1",
      "http://192.168.1.20:3000/v1",
      "http://100.64.2.3:11434/v1",
      "http://[fd00::1]:8080/v1",
      "http://[::ffff:10.0.0.5]/v1",
    ]) {
      await expect(assertSafeOutboundUrl(url, { allowPrivate: true })).resolves.toBeUndefined();
      await expect(assertSafeOutboundUrl(url, { allowLoopback: true })).rejects.toThrow("私有");
    }
    // Loopback keeps needing its own opt-in.
    await expect(
      assertSafeOutboundUrl("http://127.0.0.1:11434/v1", { allowPrivate: true }),
    ).rejects.toThrow("回环");
  });

  it("keeps link-local metadata, multicast and reserved ranges blocked for private endpoints", async () => {
    const options = { allowLoopback: true, allowPrivate: true };
    await expect(
      assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data", options),
    ).rejects.toThrow("链路本地");
    await expect(assertSafeOutboundUrl("http://[fe80::1]/", options)).rejects.toThrow("链路本地");
    await expect(
      assertSafeOutboundUrl("http://[::ffff:169.254.169.254]/", options),
    ).rejects.toThrow("链路本地");
    await expect(assertSafeOutboundUrl("http://224.0.0.1/", options)).rejects.toThrow("组播");
    await expect(assertSafeOutboundUrl("http://0.0.0.0/", options)).rejects.toThrow("保留");
    await expect(assertSafeOutboundUrl("http://192.0.2.1/", options)).rejects.toThrow("保留");
  });
});
