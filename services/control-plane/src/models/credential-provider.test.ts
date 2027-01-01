import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostCredentialProvider } from "./credential-provider";

const PROFILE_SECRET = "sk-profile-sub-key-123456";
let directory: string;
let descriptorPath: string;
let credentialsFile: string;

function bridgeResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "agent-in-box-credential-provider-"));
  descriptorPath = path.join(directory, "bridge.json");
  credentialsFile = path.join(directory, "credentials.json");
  // Both files are read with the 0600 requirement, which POSIX enforces.
  writeFileSync(
    descriptorPath,
    JSON.stringify({ url: "http://127.0.0.1:17655", token: "bridge-token" }),
    { mode: 0o600 },
  );
  writeFileSync(credentialsFile, JSON.stringify({ "model:mock": "sk-development-secret" }), {
    mode: 0o600,
  });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe("HostCredentialProvider profile sub-keys", () => {
  it("requests the agent_profile namespace from the credential bridge", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const provider = new HostCredentialProvider({
      descriptorPath,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, init: init ?? {} });
        return bridgeResponse(200, { secret: PROFILE_SECRET });
      }) as typeof fetch,
    });

    await expect(provider.getProfileSecret("work-key")).resolves.toBe(PROFILE_SECRET);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:17655/v1/decrypt");
    expect(calls[0]?.init.method).toBe("POST");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer bridge-token");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      kind: "agent_profile",
      providerId: "work-key",
    });
  });

  it("maps a bridge 404 to not_found with the reference in the message", async () => {
    const provider = new HostCredentialProvider({
      descriptorPath,
      fetchImpl: (async () => bridgeResponse(404)) as typeof fetch,
    });
    await expect(provider.getProfileSecret("missing-key")).rejects.toMatchObject({
      name: "PersistenceError",
      code: "not_found",
      message: "档案子密钥不存在：missing-key",
    });
  });

  it("does not serve profile sub-keys from the development credentials file", async () => {
    const provider = new HostCredentialProvider({ developmentCredentialsFile: credentialsFile });
    await expect(provider.getProfileSecret("work-key")).rejects.toMatchObject({
      code: "unavailable",
      message: "开发兜底凭据文件不提供档案子密钥",
    });
  });

  it("keeps the development-file refusal when the bridge descriptor is missing", async () => {
    const provider = new HostCredentialProvider({
      descriptorPath: path.join(directory, "missing-bridge.json"),
      developmentCredentialsFile: credentialsFile,
    });
    await expect(provider.getProfileSecret("work-key")).rejects.toMatchObject({
      code: "unavailable",
      message: "开发兜底凭据文件不提供档案子密钥",
    });
  });

  it("rejects a malformed credential reference before calling the bridge", async () => {
    let called = false;
    const provider = new HostCredentialProvider({
      descriptorPath,
      fetchImpl: (async () => {
        called = true;
        return bridgeResponse(200, { secret: PROFILE_SECRET });
      }) as typeof fetch,
    });
    await expect(provider.getProfileSecret("Bad Ref")).rejects.toMatchObject({
      code: "validation_failed",
    });
    expect(called).toBe(false);
  });
});
