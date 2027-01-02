import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  UpdateManager,
  backupDatabase,
  compareVersions,
  createRollbackSnapshot,
  parseUpdateManifest,
  restoreDatabase,
  restoreRollbackSnapshot,
} from "./updates";
import { signedPayload } from "./signature";

const temporaryDirectories: string[] = [];

const testKeys = generateKeyPairSync("ed25519");
const testPublicKey = testKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

function signedManifest(manifest: unknown): string {
  return JSON.stringify({
    manifest,
    signature: sign(null, signedPayload("desktop-update", manifest), testKeys.privateKey).toString(
      "base64",
    ),
  });
}

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-updates-"));
  temporaryDirectories.push(directory);
  return directory;
}

function writeDatabaseValues(file: string, values: string[]): void {
  const database = new DatabaseSync(file);
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS backup_test (value TEXT NOT NULL); DELETE FROM backup_test;",
    );
    const insert = database.prepare("INSERT INTO backup_test (value) VALUES (?)");
    for (const value of values) insert.run(value);
  } finally {
    database.close();
  }
}

function readDatabaseValues(file: string): string[] {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = database.prepare("SELECT value FROM backup_test ORDER BY rowid").all() as Array<{
      value: string;
    }>;
    return rows.map((row) => row.value);
  } finally {
    database.close();
  }
}

async function createTestBackup(root: string): Promise<{
  databasePath: string;
  backupPath: string;
}> {
  const databasePath = path.join(root, "data", "agent-in-box.sqlite");
  const backupPath = path.join(root, "backup", "database");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  writeDatabaseValues(databasePath, ["before"]);
  await backupDatabase({ databasePath, destination: backupPath, appVersion: "1.0.0" });
  return { databasePath, backupPath };
}

async function createWalTestBackup(root: string): Promise<{
  databasePath: string;
  backupPath: string;
}> {
  const databasePath = path.join(root, "data", "agent-in-box.sqlite");
  const backupPath = path.join(root, "backup", "database");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("CREATE TABLE backup_test (value TEXT NOT NULL)");
    database.prepare("INSERT INTO backup_test (value) VALUES (?)").run("wal-backup");
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(true);
    await backupDatabase({ databasePath, destination: backupPath, appVersion: "1.0.0" });
  } finally {
    database.close();
  }
  return { databasePath, backupPath };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("update manifest", () => {
  it("compares versions and selects the matching architecture", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
    const parsed = parseUpdateManifest(
      {
        version: "0.2.0",
        notes: "phase 11",
        files: [
          {
            platform: "win32",
            arch: "x64",
            url: "https://example.com/agent.exe",
            sha256: "a".repeat(64),
            sizeBytes: 100,
          },
        ],
      },
      { platform: "win32", arch: "x64", currentVersion: "0.1.0" },
    );
    expect(parsed.version).toBe("0.2.0");
    expect(parsed.installArgs).toEqual(["/S"]);
  });

  it("rejects insecure URLs, bad hashes and missing platform files", () => {
    const base = {
      version: "0.2.0",
      files: [
        {
          platform: "win32",
          arch: "x64",
          url: "https://example.com/a.exe",
          sha256: "a".repeat(64),
        },
      ],
    };
    expect(() =>
      parseUpdateManifest(
        { ...base, files: [{ ...base.files[0], url: "http://example.com/a.exe" }] },
        { platform: "win32", arch: "x64", currentVersion: "0.1.0" },
      ),
    ).toThrow(/HTTPS/);
    expect(() =>
      parseUpdateManifest(
        { ...base, files: [{ ...base.files[0], sha256: "nope" }] },
        { platform: "win32", arch: "x64", currentVersion: "0.1.0" },
      ),
    ).toThrow(/SHA-256/);
    expect(() =>
      parseUpdateManifest(base, { platform: "darwin", arch: "arm64", currentVersion: "0.1.0" }),
    ).toThrow(/darwin/);
  });

  it("rejects a version that escapes the installer directory", () => {
    const base = {
      version: "0.2.0",
      files: [
        {
          platform: "win32",
          arch: "x64",
          url: "https://example.com/a.exe",
          sha256: "a".repeat(64),
        },
      ],
    };
    expect(() =>
      parseUpdateManifest(
        { ...base, version: "0.2.0-../../../../Startup/evil" },
        { platform: "win32", arch: "x64", currentVersion: "0.1.0" },
      ),
    ).toThrow(/安全的语义化版本号/);
    expect(() =>
      parseUpdateManifest(
        { ...base, version: "0.2.0-rc.1+build.5" },
        { platform: "win32", arch: "x64", currentVersion: "0.1.0" },
      ),
    ).not.toThrow();
  });
});

describe("UpdateManager", () => {
  it("downloads, verifies and exposes a ready installer", async () => {
    const installer = Buffer.from("phase11-installer");
    const sha256 = createHash("sha256").update(installer).digest("hex");
    const server = http.createServer((request, response) => {
      if (request.url === "/latest.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          signedManifest({
            version: "0.2.0",
            notes: "test",
            files: [
              {
                platform: "win32",
                arch: "x64",
                url: `http://127.0.0.1:${(server.address() as { port: number }).port}/agent.exe`,
                sha256,
                sizeBytes: installer.length,
              },
            ],
          }),
        );
        return;
      }
      if (request.url === "/agent.exe") {
        response.writeHead(200, { "content-length": installer.length });
        response.end(installer);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const directory = temporaryDirectory();
    const manager = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "win32",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => `http://127.0.0.1:${port}/latest.json`,
    });
    try {
      const checked = await manager.check();
      expect(checked.state).toBe("available");
      expect(checked.availableVersion).toBe("0.2.0");

      const downloaded = await manager.download();
      expect(downloaded.state).toBe("ready");
      expect(downloaded.downloadProgress).toBe(1);
      const ready = manager.getReady();
      expect(ready).not.toBeNull();
      expect(fs.readFileSync(ready!.installerPath)).toEqual(installer);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails closed on a checksum mismatch and when no feed is configured", async () => {
    const directory = temporaryDirectory();
    const noFeed = new UpdateManager({
      currentVersion: "0.1.0",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => null,
    });
    expect((await noFeed.check()).state).toBe("error");
    expect((await noFeed.check()).error).toContain("更新源");

    const server = http.createServer((request, response) => {
      if (request.url === "/latest.json") {
        response.end(
          signedManifest({
            version: "0.2.0",
            files: [
              {
                platform: "linux",
                arch: "x64",
                url: `http://127.0.0.1:${(server.address() as { port: number }).port}/agent.bin`,
                sha256: "0".repeat(64),
              },
            ],
          }),
        );
        return;
      }
      response.end("tampered");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const manager = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "linux",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => `http://127.0.0.1:${port}/latest.json`,
    });
    try {
      expect((await manager.check()).state).toBe("available");
      const downloaded = await manager.download();
      expect(downloaded.state).toBe("error");
      expect(downloaded.error).toContain("SHA-256");
      expect(manager.getReady()).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps a verified download across a re-check and drops it when the manifest or file changes", async () => {
    const directory = temporaryDirectory();
    const installer = Buffer.from("verified-installer-bytes");
    const sha256 = createHash("sha256").update(installer).digest("hex");
    let manifestSha = sha256;
    let failFeed = false;
    const manager = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "win32",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "http://127.0.0.1:9/latest.json",
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/latest.json")) {
          if (failFeed) throw new Error("network down");
          return new Response(
            signedManifest({
              version: "0.2.0",
              files: [
                {
                  platform: "win32",
                  arch: "x64",
                  url: "http://127.0.0.1:9/agent.exe",
                  sha256: manifestSha,
                  sizeBytes: installer.length,
                },
              ],
            }),
          );
        }
        return new Response(installer, {
          headers: { "content-length": String(installer.length) },
        });
      },
    });

    expect((await manager.check()).state).toBe("available");
    expect((await manager.download()).state).toBe("ready");
    const ready = manager.getReady();
    expect(ready).not.toBeNull();
    expect(ready!.sizeBytes).toBe(installer.length);

    // A re-check that still matches the signed manifest keeps the download.
    const rechecked = await manager.check();
    expect(rechecked.state).toBe("ready");
    expect(rechecked.readyToInstall).toBe(true);
    expect(manager.getReady()?.installerPath).toBe(ready!.installerPath);

    // A failed re-check keeps the verified download installable.
    failFeed = true;
    const failed = await manager.check();
    expect(failed.state).toBe("error");
    expect(failed.readyToInstall).toBe(true);
    expect(manager.getReady()?.installerPath).toBe(ready!.installerPath);
    failFeed = false;

    // A manifest that points at a different file invalidates the download.
    manifestSha = "b".repeat(64);
    const changed = await manager.check();
    expect(changed.state).toBe("available");
    expect(changed.readyToInstall).toBe(false);
    expect(manager.getReady()).toBeNull();

    // A missing file is not offered for installation either.
    manifestSha = sha256;
    expect((await manager.check()).state).toBe("available");
    expect((await manager.download()).state).toBe("ready");
    fs.rmSync(manager.getReady()!.installerPath);
    const missing = await manager.check();
    expect(missing.state).toBe("available");
    expect(missing.readyToInstall).toBe(false);
    expect(manager.getReady()).toBeNull();

    // Neither is a file whose size no longer matches the verified download.
    expect((await manager.download()).state).toBe("ready");
    fs.writeFileSync(
      manager.getReady()!.installerPath,
      Buffer.concat([installer, Buffer.from("x")]),
    );
    const resized = await manager.check();
    expect(resized.state).toBe("available");
    expect(manager.getReady()).toBeNull();
  });

  it("follows GitHub-style redirects for the manifest and the installer, validating every hop", async () => {
    const directory = temporaryDirectory();
    const installer = Buffer.from("github-release-installer");
    const sha256 = createHash("sha256").update(installer).digest("hex");
    const latestFeed =
      "https://github.com/example/agent-in-box/releases/latest/download/update-manifest.json";
    const tagFeed =
      "https://github.com/example/agent-in-box/releases/download/v0.7.0/update-manifest.json";
    const tagInstaller =
      "https://github.com/example/agent-in-box/releases/download/v0.7.0/agent-in-box-0.7.0-windows-x64.exe";
    const cdnInstaller =
      "https://objects.githubusercontent.com/github-production-release-asset/signed";
    const requested: string[] = [];
    const manager = new UpdateManager({
      currentVersion: "0.6.0",
      platform: "win32",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => latestFeed,
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requested.push(url);
        // Redirects are inspected hop by hop instead of being followed blindly.
        expect(init?.redirect).toBe("manual");
        if (url === latestFeed) {
          return new Response(null, { status: 302, headers: { location: tagFeed } });
        }
        if (url === tagFeed) {
          return new Response(
            signedManifest({
              version: "0.7.0",
              files: [
                {
                  platform: "win32",
                  arch: "x64",
                  url: tagInstaller,
                  sha256,
                  sizeBytes: installer.length,
                  installArgs: ["--updated", "/S", "--force-run"],
                },
              ],
            }),
          );
        }
        if (url === tagInstaller) {
          return new Response(null, { status: 302, headers: { location: cdnInstaller } });
        }
        if (url === cdnInstaller) {
          return new Response(installer, {
            headers: { "content-length": String(installer.length) },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const checked = await manager.check();
    expect(checked.state).toBe("available");
    expect(checked.availableVersion).toBe("0.7.0");
    // The release manifest's installer arguments are carried through unchanged.
    expect(manager.getAvailable()?.installArgs).toEqual(["--updated", "/S", "--force-run"]);
    const downloaded = await manager.download();
    expect(downloaded.state).toBe("ready");
    expect(fs.readFileSync(manager.getReady()!.installerPath)).toEqual(installer);
    // latest → tag for the manifest; tag → CDN for the installer.
    expect(requested).toEqual([latestFeed, tagFeed, tagInstaller, cdnInstaller]);
  });

  it("rejects a redirect that leaves HTTPS and one that never settles", async () => {
    const directory = temporaryDirectory();
    const downgrade = new UpdateManager({
      currentVersion: "0.6.0",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "https://github.com/example/latest.json",
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://evil.example/latest.json" },
        }),
    });
    const rejected = await downgrade.check();
    expect(rejected.state).toBe("error");
    expect(rejected.error).toContain("不安全的地址");

    const looping = new UpdateManager({
      currentVersion: "0.6.0",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "https://github.com/example/latest.json",
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const hop = Number(new URL(url).searchParams.get("hop") ?? "0") + 1;
        return new Response(null, {
          status: 302,
          headers: { location: `https://github.com/example/latest.json?hop=${hop}` },
        });
      },
    });
    const looped = await looping.check();
    expect(looped.state).toBe("error");
    expect(looped.error).toContain("重定向次数过多");

    const missingLocation = new UpdateManager({
      currentVersion: "0.6.0",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "https://github.com/example/latest.json",
      fetchImpl: async () => new Response(null, { status: 302 }),
    });
    expect((await missingLocation.check()).error).toContain("缺少 Location");
  });

  it("reuses an already downloaded installer after a restart and fetches again when it no longer matches", async () => {
    const directory = temporaryDirectory();
    const installer = Buffer.from("reused-installer-bytes");
    const sha256 = createHash("sha256").update(installer).digest("hex");
    let downloads = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/latest.json")) {
        return new Response(
          signedManifest({
            version: "0.2.0",
            files: [
              {
                platform: "win32",
                arch: "x64",
                url: "http://127.0.0.1:9/agent.exe",
                sha256,
                sizeBytes: installer.length,
              },
            ],
          }),
        );
      }
      downloads += 1;
      return new Response(installer, {
        headers: { "content-length": String(installer.length) },
      });
    };
    const options = {
      currentVersion: "0.1.0",
      platform: "win32" as const,
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "http://127.0.0.1:9/latest.json",
      fetchImpl,
    };
    const first = new UpdateManager(options);
    expect((await first.check()).state).toBe("available");
    expect((await first.download()).state).toBe("ready");
    const installerPath = first.getReady()!.installerPath;
    expect(downloads).toBe(1);

    // A restarted app has no memory of the download, but the verified file is
    // still on disk and must not be fetched again.
    const restarted = new UpdateManager(options);
    expect((await restarted.check()).state).toBe("available");
    expect((await restarted.download()).state).toBe("ready");
    expect(downloads).toBe(1);
    expect(restarted.getReady()!.installerPath).toBe(installerPath);
    expect(restarted.getReady()!.sizeBytes).toBe(installer.length);
    expect(restarted.getReady()!.sha256).toBe(sha256);

    // Same size, different bytes: only the hash catches it, and the copy is replaced.
    fs.writeFileSync(installerPath, Buffer.from("reused-installer-byteX"));
    expect((await restarted.download()).state).toBe("ready");
    expect(downloads).toBe(2);
    expect(fs.readFileSync(installerPath)).toEqual(installer);

    // A truncated file fails the size check before any hashing.
    fs.writeFileSync(installerPath, installer.subarray(0, installer.length - 1));
    expect((await restarted.download()).state).toBe("ready");
    expect(downloads).toBe(3);
    expect(fs.readFileSync(installerPath)).toEqual(installer);
  });

  it("aborts an oversized update manifest without buffering it", async () => {
    const directory = temporaryDirectory();
    const chunk = new Uint8Array(64 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // 320 KiB crosses the 256 KiB manifest budget.
        for (let index = 0; index < 5; index += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    const streaming = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "linux",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "http://127.0.0.1:9/latest.json",
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });
    const streamed = await streaming.check();
    expect(streamed.state).toBe("error");
    expect(streamed.error).toContain("过大");

    const declared = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "linux",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "http://127.0.0.1:9/latest.json",
      fetchImpl: async () =>
        new Response("{}", { headers: { "content-length": String(1024 * 1024) } }),
    });
    const prechecked = await declared.check();
    expect(prechecked.state).toBe("error");
    expect(prechecked.error).toContain("过大");
  });

  it("explains network failures instead of surfacing bare fetch errors", async () => {
    const directory = temporaryDirectory();
    const cases = [
      [
        new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }),
        /无法解析更新源域名.*ENOTFOUND/,
      ],
      [
        new TypeError("fetch failed", { cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } }),
        /证书校验失败.*UNABLE_TO_VERIFY_LEAF_SIGNATURE/,
      ],
      [new DOMException("The operation was aborted due to timeout", "TimeoutError"), /连接超时/],
      [new Error("net::ERR_PROXY_CONNECTION_FAILED"), /代理连接失败.*ERR_PROXY_CONNECTION_FAILED/],
      [
        new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
        /无法连接更新源.*ECONNRESET/,
      ],
    ] as const;
    for (const [error, expected] of cases) {
      const manager = new UpdateManager({
        currentVersion: "0.1.0",
        platform: "linux",
        arch: "x64",
        directory,
        publicKey: testPublicKey,
        feedUrl: () => "https://updates.example.test/latest.json",
        fetchImpl: async () => {
          throw error;
        },
      });
      const status = await manager.check();
      expect(status.state).toBe("error");
      expect(status.error).toMatch(expected);
    }

    const downloadManager = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "linux",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "https://updates.example.test/latest.json",
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/latest.json")) {
          return new Response(
            signedManifest({
              version: "0.2.0",
              files: [
                {
                  platform: "linux",
                  arch: "x64",
                  url: "https://updates.example.test/agent.bin",
                  sha256: "a".repeat(64),
                },
              ],
            }),
          );
        }
        throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      },
    });
    expect((await downloadManager.check()).state).toBe("available");
    const downloaded = await downloadManager.download();
    expect(downloaded.state).toBe("error");
    expect(downloaded.error).toMatch(/无法连接更新源.*ECONNRESET/);
  });

  it("rejects unsigned manifests and refuses updates without a public key", async () => {
    const directory = temporaryDirectory();
    const unsigned = new UpdateManager({
      currentVersion: "0.1.0",
      platform: "linux",
      arch: "x64",
      directory,
      publicKey: testPublicKey,
      feedUrl: () => "https://updates.example.test/latest.json",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            manifest: {
              version: "0.2.0",
              files: [
                {
                  platform: "linux",
                  arch: "x64",
                  url: "https://updates.example.test/agent.bin",
                  sha256: "a".repeat(64),
                },
              ],
            },
            signature: "not-a-real-signature",
          }),
          { status: 200 },
        ),
    });
    const unsignedStatus = await unsigned.check();
    expect(unsignedStatus.state).toBe("error");
    expect(unsignedStatus.error).toContain("签名");

    const noKey = new UpdateManager({
      currentVersion: "0.1.0",
      directory,
      feedUrl: () => "https://updates.example.test/latest.json",
    });
    const noKeyStatus = await noKey.check();
    expect(noKeyStatus.state).toBe("error");
    expect(noKeyStatus.error).toContain("公钥");
  });
});

describe("update rollback files", () => {
  it("snapshots installed resources and restores them", async () => {
    const root = temporaryDirectory();
    const resources = path.join(root, "resources");
    fs.mkdirSync(path.join(resources, "control-plane"), { recursive: true });
    fs.writeFileSync(path.join(resources, "app.asar"), "v1");
    fs.writeFileSync(path.join(resources, "control-plane", "main.js"), "old");
    const snapshot = path.join(root, "backup", "resources");
    expect(await createRollbackSnapshot({ resourcesPath: resources, destination: snapshot })).toBe(
      true,
    );
    fs.writeFileSync(path.join(resources, "app.asar"), "v2");
    await restoreRollbackSnapshot({ source: snapshot, resourcesPath: resources });
    expect(fs.readFileSync(path.join(resources, "app.asar"), "utf8")).toBe("v1");
    expect(fs.readFileSync(path.join(resources, "control-plane", "main.js"), "utf8")).toBe("old");
  });

  it("keeps streamed rollback hashes compatible with the previous file digests", async () => {
    const root = temporaryDirectory();
    const resources = path.join(root, "resources");
    fs.mkdirSync(path.join(resources, "control-plane"), { recursive: true });
    fs.writeFileSync(path.join(resources, "control-plane", "main.js"), "old");
    fs.writeFileSync(path.join(resources, "update-public-key.pem"), "key");
    const snapshot = path.join(root, "backup", "resources");
    await createRollbackSnapshot({ resourcesPath: resources, destination: snapshot });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(snapshot, "rollback-manifest.json"), "utf8"),
    ) as {
      entries: Record<string, { files: number; bytes: number; sha256: string }>;
    };

    const singleFile = path.join(resources, "update-public-key.pem");
    const singleData = fs.readFileSync(singleFile);
    const singleHash = createHash("sha256")
      .update(`${path.basename(singleFile)}:${singleData.length}:`)
      .update(singleData)
      .digest("hex");
    expect(manifest.entries["update-public-key.pem"]).toEqual({
      files: 1,
      bytes: singleData.length,
      sha256: singleHash,
    });

    const nestedData = fs.readFileSync(path.join(resources, "control-plane", "main.js"));
    const nestedHash = createHash("sha256")
      .update(`${Buffer.byteLength("main.js")}:`)
      .update("main.js")
      .update(`:${nestedData.length}:`)
      .update(nestedData)
      .digest("hex");
    expect(manifest.entries["control-plane"]).toEqual({
      files: 1,
      bytes: nestedData.length,
      sha256: nestedHash,
    });
  });

  it("writes a versioned database Manifest and restores the verified backup", async () => {
    const root = temporaryDirectory();
    const { databasePath, backupPath } = await createTestBackup(root);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(backupPath, "manifest.json"), "utf8"),
    ) as {
      version: number;
      appVersion: string;
      files: Record<string, { sizeBytes: number; sha256: string }>;
    };
    const backupFile = path.join(backupPath, "agent-in-box.sqlite");
    expect(manifest.version).toBe(1);
    expect(manifest.appVersion).toBe("1.0.0");
    expect(manifest.files["agent-in-box.sqlite"]?.sizeBytes).toBe(fs.statSync(backupFile).size);
    expect(manifest.files["agent-in-box.sqlite"]?.sha256).toBe(
      createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex"),
    );

    writeDatabaseValues(databasePath, ["after"]);
    await restoreDatabase({ backupPath, databasePath });
    expect(readDatabaseValues(databasePath)).toEqual(["before"]);
  });

  it("refuses a truncated database backup without replacing the current database", async () => {
    const root = temporaryDirectory();
    const { databasePath, backupPath } = await createTestBackup(root);
    const backupFile = path.join(backupPath, "agent-in-box.sqlite");
    fs.truncateSync(backupFile, fs.statSync(backupFile).size - 16);
    writeDatabaseValues(databasePath, ["current"]);

    await expect(restoreDatabase({ backupPath, databasePath })).rejects.toThrow("大小校验失败");
    expect(readDatabaseValues(databasePath)).toEqual(["current"]);
  });

  it("refuses a tampered database backup without replacing the current database", async () => {
    const root = temporaryDirectory();
    const { databasePath, backupPath } = await createTestBackup(root);
    const backupFile = path.join(backupPath, "agent-in-box.sqlite");
    const contents = fs.readFileSync(backupFile);
    const offset = Math.floor(contents.length / 2);
    contents[offset] = contents[offset]! ^ 0xff;
    fs.writeFileSync(backupFile, contents);
    writeDatabaseValues(databasePath, ["current"]);

    await expect(restoreDatabase({ backupPath, databasePath })).rejects.toThrow("SHA-256 校验失败");
    expect(readDatabaseValues(databasePath)).toEqual(["current"]);
  });

  it("runs SQLite integrity validation after database checksum validation", async () => {
    const root = temporaryDirectory();
    const { databasePath, backupPath } = await createTestBackup(root);
    const backupFile = path.join(backupPath, "agent-in-box.sqlite");
    const corrupted = Buffer.from("checksums match, but this is not SQLite");
    fs.writeFileSync(backupFile, corrupted);
    const manifestPath = path.join(backupPath, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      files: Record<string, { sizeBytes: number; sha256: string }>;
    };
    manifest.files["agent-in-box.sqlite"] = {
      sizeBytes: corrupted.length,
      sha256: createHash("sha256").update(corrupted).digest("hex"),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    writeDatabaseValues(databasePath, ["current"]);
    const currentContents = fs.readFileSync(databasePath);

    await expect(restoreDatabase({ backupPath, databasePath })).rejects.toThrow();
    expect(fs.readFileSync(databasePath)).toEqual(currentContents);
    expect(readDatabaseValues(databasePath)).toEqual(["current"]);
  });

  it("refuses a backup with a missing WAL without replacing the current database", async () => {
    const root = temporaryDirectory();
    const { databasePath, backupPath } = await createWalTestBackup(root);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(backupPath, "manifest.json"), "utf8"),
    ) as { files: Record<string, unknown> };
    expect(manifest.files["agent-in-box.sqlite-wal"]).toBeDefined();
    fs.rmSync(path.join(backupPath, "agent-in-box.sqlite-wal"));
    writeDatabaseValues(databasePath, ["current"]);

    await expect(restoreDatabase({ backupPath, databasePath })).rejects.toThrow(
      "数据库备份不存在或不是普通文件",
    );
    expect(readDatabaseValues(databasePath)).toEqual(["current"]);
  });

  it("restores an intact WAL backup including its committed rows", async () => {
    const root = temporaryDirectory();
    const { databasePath, backupPath } = await createWalTestBackup(root);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(backupPath, "manifest.json"), "utf8"),
    ) as { files: Record<string, unknown> };
    expect(manifest.files["agent-in-box.sqlite-wal"]).toBeDefined();
    writeDatabaseValues(databasePath, ["current"]);

    await restoreDatabase({ backupPath, databasePath });
    expect(readDatabaseValues(databasePath)).toEqual(["wal-backup"]);
  });

  it("rejects an invalid SQLite database without publishing a backup", async () => {
    const root = temporaryDirectory();
    const databasePath = path.join(root, "data", "agent-in-box.sqlite");
    const backupPath = path.join(root, "backup", "database");
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.writeFileSync(databasePath, "not a sqlite database");

    await expect(
      backupDatabase({ databasePath, destination: backupPath, appVersion: "1.0.0" }),
    ).rejects.toThrow();
    expect(fs.existsSync(backupPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(backupPath))).toEqual([]);
    expect(fs.readFileSync(databasePath, "utf8")).toBe("not a sqlite database");
  });

  it("orders prereleases before the matching stable version", () => {
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0-rc.2")).toBe(-1);
    expect(compareVersions("1.0.0-beta.11", "1.0.0-beta.2")).toBe(1);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.0.0+build.5", "1.0.0+build.6")).toBe(0);
  });

  it("covers every installed runtime component and rejects a tampered snapshot", async () => {
    const root = temporaryDirectory();
    const resources = path.join(root, "resources");
    for (const directory of [
      "control-plane",
      "vm-supervisor",
      "guest-runtime",
      "router-runtime",
      "remote-worker-runtime",
    ]) {
      fs.mkdirSync(path.join(resources, directory), { recursive: true });
      fs.writeFileSync(path.join(resources, directory, "component"), "v1");
    }
    fs.writeFileSync(path.join(resources, "app.asar"), "v1");
    fs.writeFileSync(path.join(resources, "update-public-key.pem"), "key");
    const snapshot = path.join(root, "backup", "resources");
    expect(await createRollbackSnapshot({ resourcesPath: resources, destination: snapshot })).toBe(
      true,
    );
    for (const entry of [
      "vm-supervisor",
      "guest-runtime",
      "router-runtime",
      "remote-worker-runtime",
    ]) {
      expect(fs.existsSync(path.join(snapshot, entry, "component"))).toBe(true);
    }

    // Damage one snapshotted file; restore must verify everything before it
    // replaces any live component.
    fs.writeFileSync(path.join(snapshot, "vm-supervisor", "component"), "tampered");
    fs.writeFileSync(path.join(resources, "app.asar"), "v2");
    await expect(
      restoreRollbackSnapshot({ source: snapshot, resourcesPath: resources }),
    ).rejects.toThrow("校验失败");
    expect(fs.readFileSync(path.join(resources, "app.asar"), "utf8")).toBe("v2");
    expect(fs.readFileSync(path.join(resources, "vm-supervisor", "component"), "utf8")).toBe("v1");
  });

  it("restores an intact snapshot over modified components", async () => {
    const root = temporaryDirectory();
    const resources = path.join(root, "resources");
    fs.mkdirSync(path.join(resources, "vm-supervisor"), { recursive: true });
    fs.writeFileSync(path.join(resources, "app.asar"), "v1");
    fs.writeFileSync(path.join(resources, "vm-supervisor", "component"), "v1");
    const snapshot = path.join(root, "backup", "resources");
    expect(await createRollbackSnapshot({ resourcesPath: resources, destination: snapshot })).toBe(
      true,
    );
    fs.writeFileSync(path.join(resources, "app.asar"), "v2");
    fs.writeFileSync(path.join(resources, "vm-supervisor", "component"), "v2");
    await restoreRollbackSnapshot({ source: snapshot, resourcesPath: resources });
    expect(fs.readFileSync(path.join(resources, "app.asar"), "utf8")).toBe("v1");
    expect(fs.readFileSync(path.join(resources, "vm-supervisor", "component"), "utf8")).toBe("v1");
  });
});
