import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GuestClient } from "./guest.client";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "agent-in-box-guest-file-client-"));
  await writeFile(path.join(directory, "guest-agent.token"), "test-token");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("GuestClient file transfer", () => {
  it("streams an attachment with hash and size query parameters", async () => {
    const sourcePath = path.join(directory, "input.txt");
    await writeFile(sourcePath, "attachment-body");
    const content = await readFile(sourcePath);
    const sha256 = createHash("sha256").update(content).digest("hex");
    let received = "";
    const client = new GuestClient({
      fetchImpl: async (url, init) => {
        const parsed = new URL(String(url));
        expect(parsed.pathname).toBe("/v1/files/upload");
        expect(parsed.searchParams.get("path")).toBe("/workspace/task/input.txt");
        expect(parsed.searchParams.get("sha256")).toBe(sha256);
        expect(parsed.searchParams.get("sizeBytes")).toBe(String(content.byteLength));
        received = await new Response(init?.body as BodyInit).text();
        return new Response(
          JSON.stringify({
            ok: true,
            path: "/workspace/task/input.txt",
            sizeBytes: content.byteLength,
            sha256,
          }),
        );
      },
    });
    await expect(
      client.uploadFile(
        { hostPort: 12345, storageRoot: directory },
        {
          sourcePath,
          guestPath: "/workspace/task/input.txt",
          sha256,
          sizeBytes: content.byteLength,
        },
      ),
    ).resolves.toEqual({
      path: "/workspace/task/input.txt",
      sizeBytes: content.byteLength,
      sha256,
    });
    expect(received).toBe("attachment-body");
  });

  it("verifies downloaded bytes and removes a corrupt destination", async () => {
    const sha256 = createHash("sha256").update("expected").digest("hex");
    const destination = path.join(directory, "artifact.txt");
    const client = new GuestClient({
      fetchImpl: async () =>
        new Response("corrupt", {
          headers: {
            "content-length": "8",
            "x-agent-in-box-sha256": sha256,
          },
        }),
    });
    await expect(
      client.downloadFile(
        { hostPort: 12345, storageRoot: directory },
        {
          guestPath: "/workspace/artifact.txt",
          destination,
          sha256,
          sizeBytes: 8,
          maxBytes: 1024,
        },
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(directory)).filter((name) => name.includes(".download-"))).toEqual([]);
  });

  it("stores a hash-verified artifact without buffering it in memory", async () => {
    const content = Buffer.from("artifact-body");
    const sha256 = createHash("sha256").update(content).digest("hex");
    const destination = path.join(directory, "artifact.txt");
    const client = new GuestClient({
      fetchImpl: async () =>
        new Response(content, {
          headers: {
            "content-length": String(content.byteLength),
            "x-agent-in-box-sha256": sha256,
          },
        }),
    });
    await client.downloadFile(
      { hostPort: 12345, storageRoot: directory },
      {
        guestPath: "/workspace/artifact.txt",
        destination,
        sha256,
        sizeBytes: content.byteLength,
        maxBytes: 1024,
      },
    );
    expect(await readFile(destination, "utf8")).toBe("artifact-body");
  });
});
