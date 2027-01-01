import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorkerEnv, validateConfig } from "../remote/supervisor.mjs";
import { resolveClaudeBinary } from "./claude-code-engine";

const supervisorPath = path.resolve(__dirname, "..", "remote", "supervisor.mjs");
const temporaryDirectories: string[] = [];
const runningProcesses: ChildProcess[] = [];

afterEach(async () => {
  for (const child of runningProcesses.splice(0)) {
    await stopChildTree(child);
  }
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function stopChildTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }
  await Promise.race([
    new Promise<void>((resolve) => child.once("close", () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function makeSupervisorFixture(overrides: Record<string, unknown> = {}) {
  const root = makeTempDir("aib-sup-claude-");
  const tokenFile = path.join(root, "rpc.token");
  writeFileSync(tokenFile, "supervisor-token", { mode: 0o600 });
  const workerMainPath = path.join(root, "worker.cjs");
  const piScriptPath = path.join(root, "pi.js");
  writeFileSync(workerMainPath, "// fake worker entry\n");
  writeFileSync(piScriptPath, "// fake pi\n");
  const claudeBinary = path.join(root, "tools", "claude");
  const browserBinary = path.join(root, "tools", "chromium");
  mkdirSync(path.dirname(claudeBinary), { recursive: true });
  writeFileSync(claudeBinary, "#!/bin/sh\nexit 0\n");
  writeFileSync(browserBinary, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") {
    chmodSync(claudeBinary, 0o755);
    chmodSync(browserBinary, 0o755);
  }
  const config = {
    versionDir: root,
    nodePath: process.execPath,
    workerMainPath,
    piScriptPath,
    tokenFile,
    sessionRoot: path.join(root, "sessions"),
    port: 23456,
    bundleSha256: "c".repeat(64),
    statusPath: path.join(root, "run", "status.json"),
    logPath: path.join(root, "run", "worker.log"),
    ...overrides,
  };
  return { root, config, claudeBinary, browserBinary };
}

describe("supervisor controlled Claude/browser config and env", () => {
  it("validateConfig accepts validated optional fields and omits them by default", () => {
    const { config, claudeBinary, browserBinary } = makeSupervisorFixture();
    const base = validateConfig(config);
    expect(base.claudeBinary).toBeUndefined();
    expect(base.claudeVersion).toBeUndefined();
    expect(base.browserBinary).toBeUndefined();

    const withTools = validateConfig({
      ...config,
      claudeBinary,
      claudeVersion: "2.1.400-beta.1",
      browserBinary,
    });
    expect(withTools.claudeBinary).toBe(claudeBinary);
    expect(withTools.claudeVersion).toBe("2.1.400-beta.1");
    expect(withTools.browserBinary).toBe(browserBinary);
  });

  it("validateConfig rejects relative, padded or malformed Claude/browser fields", () => {
    const { root, config } = makeSupervisorFixture();
    const invalidOverrides: Record<string, unknown>[] = [
      { claudeBinary: "claude" },
      { claudeBinary: "relative/claude" },
      { claudeBinary: "" },
      { claudeBinary: "   " },
      { claudeBinary: 123 },
      { claudeBinary: " /tmp/claude " },
      { browserBinary: "chromium" },
      { browserBinary: "" },
      { browserBinary: `${path.resolve(root)}\nclaude` },
      { claudeVersion: "" },
      { claudeVersion: "   " },
      { claudeVersion: "2.1.358; id" },
      { claudeVersion: "2.1.358 (Claude Code)" },
      { claudeVersion: 123 },
      { claudeVersion: `2.${"1".repeat(80)}.0` },
    ];
    for (const override of invalidOverrides) {
      expect(() => validateConfig({ ...config, ...override }), JSON.stringify(override)).toThrow();
    }
  });

  it("buildWorkerEnv passes only config-controlled values and includes ~/.local/bin in PATH", () => {
    const { root, config, claudeBinary, browserBinary } = makeSupervisorFixture({
      claudeVersion: "2.1.401",
      claudeBinary: undefined,
    });
    const withTools = validateConfig({
      ...config,
      claudeBinary,
      claudeVersion: "2.1.401",
      browserBinary,
    });
    const home = path.join(root, "home");

    const env = buildWorkerEnv(withTools, {
      HOME: home,
      PATH: path.join(home, "untrusted-bin"),
      AGENT_IN_BOX_CLAUDE_VERSION: "0.0.0-should-not-win",
      SECRET_SSH_KEY: "never-leak",
    });
    expect(env.AGENT_IN_BOX_CLAUDE_BINARY).toBe(claudeBinary);
    expect(env.AGENT_IN_BOX_CLAUDE_VERSION).toBe("2.1.401");
    expect(env.AGENT_IN_BOX_BROWSER_BINARY).toBe(browserBinary);
    expect(env.SECRET_SSH_KEY).toBeUndefined();
    const entries = env.PATH!.split(path.delimiter);
    expect(entries[0]).toBe(path.dirname(String(config.nodePath)));
    expect(entries).toContain(path.join(home, ".local", "bin"));
    expect(entries).not.toContain(path.join(home, "untrusted-bin"));
    expect(entries).toContain("/usr/bin");

    // Without config fields, ambient supervisor env must NOT inject binaries or versions.
    const cleanFixture = makeSupervisorFixture();
    const cleanEnv = buildWorkerEnv(validateConfig(cleanFixture.config), {
      HOME: home,
      AGENT_IN_BOX_CLAUDE_BINARY: "/attacker/claude",
      AGENT_IN_BOX_CLAUDE_VERSION: "0.0.0",
      AGENT_IN_BOX_BROWSER_BINARY: "/attacker/browser",
    });
    expect("AGENT_IN_BOX_CLAUDE_BINARY" in cleanEnv).toBe(false);
    expect("AGENT_IN_BOX_CLAUDE_VERSION" in cleanEnv).toBe(false);
    expect("AGENT_IN_BOX_BROWSER_BINARY" in cleanEnv).toBe(false);

    // Config-controlled values win even when ambient env carries conflicting ones.
    const envWithConflictingAmbient = buildWorkerEnv(withTools, {
      HOME: home,
      AGENT_IN_BOX_CLAUDE_BINARY: "/attacker/claude",
      AGENT_IN_BOX_CLAUDE_VERSION: "0.0.0",
      AGENT_IN_BOX_BROWSER_BINARY: "/attacker/browser",
    });
    expect(envWithConflictingAmbient.AGENT_IN_BOX_CLAUDE_BINARY).toBe(claudeBinary);
    expect(envWithConflictingAmbient.AGENT_IN_BOX_CLAUDE_VERSION).toBe("2.1.401");
    expect(envWithConflictingAmbient.AGENT_IN_BOX_BROWSER_BINARY).toBe(browserBinary);
  });

  it("lets the real resolveClaudeBinary find ~/.local/bin/claude through supervisor PATH", () => {
    const { root, config } = makeSupervisorFixture();
    const home = path.join(root, "home");
    const localBin = path.join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const binaryName = process.platform === "win32" ? "claude.exe" : "claude";
    writeFileSync(path.join(localBin, binaryName), "#!/bin/sh\nexit 0\n");

    const env = buildWorkerEnv(validateConfig(config), { HOME: home, PATH: "/usr/bin:/bin" });
    expect(resolveClaudeBinary(env, process.platform)).toBe(path.join(localBin, binaryName));
  });
});

describe("real supervisor CLI -> worker process chain", () => {
  it("loads supervisor.json and passes controlled Claude/browser env to spawned worker", async () => {
    const home = makeTempDir("aib-sup-home-");
    const localBin = path.join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const claudeInLocalBin = path.join(localBin, "claude");
    writeFileSync(claudeInLocalBin, "#!/bin/sh\necho '2.1.402 (Claude Code)'\n");
    if (process.platform !== "win32") chmodSync(claudeInLocalBin, 0o755);

    const fixture = makeSupervisorFixture({
      claudeBinary: claudeInLocalBin,
      claudeVersion: "2.1.402",
    });
    const browserBinary = fixture.browserBinary;
    const config = {
      ...fixture.config,
      claudeBinary: claudeInLocalBin,
      claudeVersion: "2.1.402",
      browserBinary,
      port: await freePort(),
    };

    const envSnapshotPath = path.join(config.sessionRoot, "env-snapshot.json");
    writeFileSync(
      config.workerMainPath,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const out = path.join(process.env.AGENT_IN_BOX_SESSION_ROOT, "env-snapshot.json");',
        "fs.mkdirSync(path.dirname(out), { recursive: true });",
        "fs.writeFileSync(out, JSON.stringify({",
        "  claudeBinary: process.env.AGENT_IN_BOX_CLAUDE_BINARY ?? null,",
        "  claudeVersion: process.env.AGENT_IN_BOX_CLAUDE_VERSION ?? null,",
        "  browserBinary: process.env.AGENT_IN_BOX_BROWSER_BINARY ?? null,",
        "  PATH: process.env.PATH,",
        "  parentSecret: process.env.SUPERVISOR_PARENT_SECRET ?? null,",
        "}));",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );

    const configPath = path.join(fixture.root, "supervisor.json");
    writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

    // Simulate SSH's non-interactive shell env: restricted PATH, no ~/.local/bin,
    // and no AGENT_IN_BOX_* variables exported from the login shell.
    const supervisor = spawn(process.execPath, [supervisorPath, "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        HOME: home,
        PATH: `${process.env.PATH ?? ""}`,
        SUPERVISOR_PARENT_SECRET: "must-not-leak",
      },
      detached: process.platform !== "win32",
    });
    runningProcesses.push(supervisor);

    let supStderr = "";
    supervisor.stderr?.on("data", (chunk: Buffer) => {
      supStderr += chunk.toString("utf8");
    });

    const deadline = Date.now() + 12_000;
    let snapshot: Record<string, unknown> | null = null;
    while (Date.now() < deadline && !snapshot) {
      if (supervisor.exitCode !== null) {
        throw new Error(`Supervisor exited early (${supervisor.exitCode}): ${supStderr}`);
      }
      if (existsSync(envSnapshotPath)) {
        try {
          snapshot = JSON.parse(readFileSync(envSnapshotPath, "utf8")) as Record<string, unknown>;
        } catch {
          // Partial write; retry.
        }
      }
      if (!snapshot) await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(snapshot, `snapshot missing; stderr: ${supStderr}`).not.toBeNull();
    expect(snapshot).toMatchObject({
      claudeBinary: claudeInLocalBin,
      claudeVersion: "2.1.402",
      browserBinary,
      parentSecret: null,
    });
    expect(String(snapshot!.PATH).split(path.delimiter)).toContain(
      path.join(home, ".local", "bin"),
    );
    expect(
      resolveClaudeBinary({
        ...process.env,
        ...buildWorkerEnv(validateConfig(config), { HOME: home }),
      }),
    ).toBe(claudeInLocalBin);
  }, 20_000);
});
