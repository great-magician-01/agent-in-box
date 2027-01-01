import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WorkerRpcClient,
} from "@agent-in-box/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../persistence/database.service";
import type { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { ModelBrokerService } from "../models/model-broker.service";
import type { SshConnectionManager } from "./ssh-connection-manager";
import type { SshProfileService, SshProfileRow } from "./ssh-profile.service";
import type {
  InstalledRuntimeInfo,
  SshPreflightInfo,
  SshRemoteRuntimeInstaller,
} from "./ssh-remote-runtime-installer";
import type { SshTunnelService } from "./ssh-tunnel.service";
import type { ExecResult } from "./ssh-transport-utils";
import {
  SshTargetRuntimeService,
  buildSshWorkerToolProbeCommand,
  hasSameWorkerLaunchEnvironment,
  parseSshWorkerToolProbe,
} from "./ssh-target-runtime.service";

const STATE_ROOT = "/home/remote/.agent-in-box";
const CONFIG_PATH = `${STATE_ROOT}/supervisor.json`;
const STATUS_PATH = `${STATE_ROOT}/status.json`;
const BUNDLE_SHA = "d".repeat(64);
const REMOTE_WORKER_PORT = 23123;

interface ExecResponse {
  code: number;
  stdout: string;
  stderr: string;
}

interface FakeSshHarness {
  files: Map<string, Buffer>;
  modes: Map<string, number>;
  commands: string[];
  probeCommands: string[];
  startCommands: string[];
  killedPids: number[];
  aliveSupervisorPid: number | null;
  configAtStart: Record<string, unknown> | null;
  toolProbeResponse: ExecResponse;
}

function defaultToolProbeStdout(): string {
  return [
    "__AIB_CLAUDE_BIN__=/home/remote/.local/bin/claude",
    "__AIB_CLAUDE_VERSION__=2.1.400 (Claude Code)",
    "__AIB_BROWSER_BIN__=/usr/bin/chromium",
    "",
  ].join("\n");
}

function createFakeSshHarness(): FakeSshHarness {
  return {
    files: new Map(),
    modes: new Map(),
    commands: [],
    probeCommands: [],
    startCommands: [],
    killedPids: [],
    aliveSupervisorPid: null,
    configAtStart: null,
    toolProbeResponse: { code: 0, stdout: defaultToolProbeStdout(), stderr: "" },
  };
}

function makeSftpWrapper(harness: FakeSshHarness) {
  return {
    writeFile(
      filePath: string,
      data: string | Buffer,
      attrs: { mode?: number } | undefined,
      cb: (err?: Error | null) => void,
    ) {
      harness.files.set(filePath, Buffer.from(data));
      if (attrs?.mode !== undefined) harness.modes.set(filePath, attrs.mode);
      cb(null);
    },
    setstat(_filePath: string, _attrs: { mode?: number }, cb: (err?: Error | null) => void) {
      cb(null);
    },
    ext_openssh_rename(from: string, to: string, cb: (err?: Error | null) => void) {
      const value = harness.files.get(from);
      if (value === undefined) {
        cb(new Error("ENOENT"));
        return;
      }
      harness.files.set(to, value);
      harness.files.delete(from);
      const mode = harness.modes.get(from);
      if (mode !== undefined) harness.modes.set(to, mode);
      cb(null);
    },
    rename(from: string, to: string, cb: (err?: Error | null) => void) {
      this.ext_openssh_rename(from, to, cb);
    },
    lstat(filePath: string, cb: (err: Error | null, stats?: unknown) => void) {
      if (!harness.files.has(filePath)) {
        cb(Object.assign(new Error("ENOENT"), { code: 2 }));
        return;
      }
      cb(null, {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      });
    },
    createReadStream(filePath: string) {
      const stream = new PassThrough();
      // Guard against unhandled error events; callers attach their own listener.
      stream.on("error", () => undefined);
      queueMicrotask(() => {
        const data = harness.files.get(filePath);
        if (data !== undefined) stream.end(data);
        else stream.destroy(new Error(`ENOENT: ${filePath}`));
      });
      return stream;
    },
    end() {
      // no-op
    },
  };
}

function makeFakeClient(harness: FakeSshHarness) {
  const sftp = makeSftpWrapper(harness);
  const runCommand = (command: string): ExecResponse => {
    harness.commands.push(command);

    if (command.includes("__AIB_CLAUDE_BIN__=") && command.includes("command -v claude")) {
      harness.probeCommands.push(command);
      return harness.toolProbeResponse;
    }

    const procMatch = /\/proc\/(\d+)\/cmdline/.exec(command);
    if (procMatch) {
      const pid = Number(procMatch[1]);
      const matches = harness.aliveSupervisorPid !== null && pid === harness.aliveSupervisorPid;
      return { code: 0, stdout: matches ? "MATCH" : "", stderr: "" };
    }

    const termMatch = /kill -(?:TERM|KILL) (\d+)/.exec(command);
    if (termMatch && command.startsWith("kill ")) {
      const pid = Number(termMatch[1]);
      harness.killedPids.push(pid);
      if (pid === harness.aliveSupervisorPid) harness.aliveSupervisorPid = null;
      return { code: 0, stdout: "", stderr: "" };
    }

    if (command.includes("kill -0 ")) {
      const pidMatch = /kill -0 (\d+)/.exec(command);
      const alive =
        pidMatch !== null &&
        harness.aliveSupervisorPid !== null &&
        Number(pidMatch[1]) === harness.aliveSupervisorPid;
      return { code: 0, stdout: alive ? "1" : "", stderr: "" };
    }

    if (command.includes("--config") && command.includes("supervisor.mjs")) {
      harness.startCommands.push(command);
      const configArg = /--config '([^']+)'/.exec(command)?.[1];
      const rawConfig = configArg ? harness.files.get(configArg) : undefined;
      harness.configAtStart = rawConfig
        ? (JSON.parse(rawConfig.toString("utf8")) as Record<string, unknown>)
        : null;
      harness.aliveSupervisorPid = 515_151;
      return { code: 0, stdout: "515151\n", stderr: "" };
    }

    return { code: 0, stdout: "", stderr: "" };
  };

  return {
    sftp(cb: (err: Error | null, sftp?: unknown) => void) {
      queueMicrotask(() => cb(null, sftp));
    },
    exec(command: string, _options: unknown, cb: (err: Error | null, channel?: unknown) => void) {
      const channel = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
        close: () => void;
        write: () => boolean;
        end: () => void;
      };
      channel.stderr = new EventEmitter();
      channel.close = () => undefined;
      channel.write = () => true;
      channel.end = () => {
        queueMicrotask(() => {
          const result = runCommand(command);
          if (result.stdout) channel.emit("data", Buffer.from(result.stdout, "utf8"));
          if (result.stderr) channel.stderr.emit("data", Buffer.from(result.stderr, "utf8"));
          channel.emit("close", result.code, null);
        });
      };
      queueMicrotask(() => cb(null, channel));
    },
  };
}

const activeServices: SshTargetRuntimeService[] = [];
const activeContexts: TestContext[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const service of activeServices.splice(0)) {
    try {
      service.onModuleDestroy();
    } catch {
      // ignore cleanup errors
    }
  }
  for (const ctx of activeContexts.splice(0)) {
    await ctx.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeInstalled(stateRoot = STATE_ROOT): InstalledRuntimeInfo {
  const versionDir = `${stateRoot}/bundles/${BUNDLE_SHA}`;
  return {
    versionDir,
    bundleSha256: BUNDLE_SHA,
    nodeBin: `${versionDir}/node/bin/node`,
    piScript: `${versionDir}/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`,
    workerMain: `${versionDir}/worker/dist/worker-rpc-main.js`,
    supervisor: `${versionDir}/remote/supervisor.mjs`,
    execRunner: `${versionDir}/remote/exec-runner.mjs`,
    verifyEvidence: `${versionDir}/remote/verify-evidence.mjs`,
  };
}

function makePreflight(): SshPreflightInfo {
  return {
    homeDir: "/home/remote",
    unameS: "Linux",
    unameM: "x86_64",
    bashPath: "/usr/bin/bash",
    shPath: "/bin/sh",
    tarPath: "/usr/bin/tar",
    nohupPath: "/usr/bin/nohup",
    libcRaw: "glibc 2.39",
    libc: "glibc",
    hasSha256sum: true,
    shellPath: "/usr/bin/bash",
  };
}

async function setupService(options: { harness?: FakeSshHarness } = {}) {
  const ctx = await createTestContext();
  activeContexts.push(ctx);
  const now = new Date().toISOString();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({
      target_kind: "ssh",
      power_state: "stopped",
      guest_health: "unknown",
      provisioning_state: "none",
    })
    .where("id", "=", ctx.vmId)
    .execute();
  await ctx.app.db
    .insertInto("ssh_target_configs")
    .values({
      vm_id: ctx.vmId,
      profile_id: null,
      host: "192.0.2.55",
      port: 22,
      username: "remote",
      default_workspace_path: "/home/remote/workspace",
      additional_allowed_roots_json: "[]",
      max_tool_calls: 500,
      max_duration_ms: 1_800_000,
      max_transfer_bytes: 1024,
      desired_state: "connected",
      remote_runtime_root: STATE_ROOT,
      remote_worker_port: REMOTE_WORKER_PORT,
      created_at: now,
      updated_at: now,
    })
    .execute();

  const harness = options.harness ?? createFakeSshHarness();
  const fakeClient = makeFakeClient(harness);
  const installed = makeInstalled();

  const connections = {
    openDedicatedForTarget: vi.fn(async () => ({
      client: fakeClient,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:fake",
      connectAddress: "192.0.2.55",
    })),
    closeOpsForTarget: vi.fn(async () => undefined),
    exec: vi.fn<(targetId: string, command: string) => Promise<ExecResult>>(async () => ({
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    })),
  };
  const installer = {
    preflight: vi.fn(async () => makePreflight()),
    assertSupported: vi.fn(),
    ensureInstalled: vi.fn(async () => installed),
    ensureRemoteDirs: vi.fn(async () => undefined),
  };
  const tunnels = {
    open: vi.fn(async () => ({
      localWorkerPort: 19871,
      remoteModelPort: 19872,
      remoteWorkspacePort: 19873,
      close: async () => undefined,
    })),
    close: vi.fn(async () => undefined),
  };
  const profiles = {
    onChange: vi.fn(() => () => undefined),
  };

  const service = new SshTargetRuntimeService(
    ctx.app.db,
    {} as DatabaseService,
    { reconcileVm: vi.fn(async () => []) } as unknown as TaskService,
    profiles as unknown as SshProfileService,
    connections as unknown as SshConnectionManager,
    installer as unknown as SshRemoteRuntimeInstaller,
    tunnels as unknown as SshTunnelService,
    { port: 19874 } as ModelBrokerService,
    {
      workspaceBrokerLocalPortOverride: 19875,
      modelBrokerLocalPortOverride: 19874,
    },
  );
  activeServices.push(service);

  const profileRow = {
    id: "profile-startup",
    host: "192.0.2.55",
    port: 22,
    username: "remote",
    default_workspace_path: "/home/remote/workspace",
  } as unknown as SshProfileRow;
  vi.spyOn(service, "profileForTarget").mockResolvedValue(profileRow);

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("ok", { status: 200 })),
  );
  vi.spyOn(WorkerRpcClient.prototype, "handshake").mockResolvedValue({
    compatible: true,
    protocolVersion: "0.2.0",
    engineType: "pi-rpc",
    engineVersion: PI_ENGINE_VERSION,
    sessionVersion: PI_SESSION_FORMAT_VERSION,
    features: ["workspace_broker"],
  } as Awaited<ReturnType<WorkerRpcClient["handshake"]>>);

  return { ctx, service, harness, connections, installed };
}

function resolvePosixShell(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          process.env.ProgramFiles
            ? path.join(process.env.ProgramFiles, "Git", "usr", "bin", "sh.exe")
            : "",
          process.env.ProgramFiles
            ? path.join(process.env.ProgramFiles, "Git", "bin", "sh.exe")
            : "",
          "sh",
        ]
      : ["/bin/sh", "sh"];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes(path.sep) || candidate.includes("/")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const check = spawnSync(candidate, ["-c", "exit 0"], { stdio: "ignore" });
    if (check.status === 0) return candidate;
  }
  return null;
}

const posixShell = resolvePosixShell();

describe("SSH worker tool probe command and parser", () => {
  it("parses only safe POSIX paths and a semver-like Claude version", () => {
    expect(
      parseSshWorkerToolProbe(
        [
          "__AIB_CLAUDE_BIN__=/home/u/.local/bin/claude\r",
          "__AIB_CLAUDE_VERSION__=2.1.399 (Claude Code)\r",
          "__AIB_BROWSER_BIN__=/usr/bin/google-chrome\r",
          "",
        ].join("\n"),
      ),
    ).toEqual({
      claudeBinary: "/home/u/.local/bin/claude",
      claudeVersion: "2.1.399",
      browserBinary: "/usr/bin/google-chrome",
    });

    expect(
      parseSshWorkerToolProbe(
        [
          "__AIB_CLAUDE_BIN__=relative/claude",
          "__AIB_CLAUDE_VERSION__=2.1.399",
          "__AIB_BROWSER_BIN__=/home/u/../etc/chromium",
        ].join("\n"),
      ),
    ).toEqual({});
    expect(
      parseSshWorkerToolProbe(
        "__AIB_CLAUDE_BIN__=/tmp/claude\n__AIB_CLAUDE_VERSION__=garbage without semver\n",
      ),
    ).toEqual({ claudeBinary: "/tmp/claude" });
    expect(parseSshWorkerToolProbe("__AIB_CLAUDE_BIN__/x\n")).toEqual({});
  });

  it("compares only worker launch-relevant config fields for supervisor reuse", () => {
    const base = {
      versionDir: "/v/1",
      nodePath: "/v/1/node",
      workerMainPath: "/v/1/main.js",
      piScriptPath: "/v/1/pi.js",
      tokenFile: "/state/rpc-token",
      sessionRoot: "/state/sessions",
      claudeBinary: "/home/u/.local/bin/claude",
      claudeVersion: "2.1.399",
      browserBinary: "/usr/bin/chromium",
      statusPath: "/state/status.json",
    };
    expect(hasSameWorkerLaunchEnvironment({ ...base, port: 1 }, { ...base, port: 2 })).toBe(true);
    expect(hasSameWorkerLaunchEnvironment({ ...base, claudeVersion: "2.1.398" }, base)).toBe(false);
    expect(hasSameWorkerLaunchEnvironment(base, { ...base, browserBinary: "/other" })).toBe(false);
    expect(hasSameWorkerLaunchEnvironment(null, base)).toBe(false);
  });

  it.skipIf(!posixShell)(
    "finds claude and browser in ~/.local/bin under a real POSIX shell with restricted PATH",
    () => {
      const home = mkdtempSync(path.join(os.tmpdir(), "aib-tool-home-"));
      tempDirs.push(home);
      const runProbe = () =>
        spawnSync(posixShell!, ["-c", buildSshWorkerToolProbeCommand()], {
          env: { HOME: home, PATH: "/usr/bin:/bin" },
          encoding: "utf8",
        });
      // The probe pins the system PATH entries, so tools preinstalled on the
      // host (e.g. /usr/bin/chromium on CI runners) legitimately show up. Record
      // what the host resolves before planting anything in the fake HOME.
      const baselineResult = runProbe();
      expect(baselineResult.status).toBe(0);
      const baseline = parseSshWorkerToolProbe(baselineResult.stdout);

      const localBin = path.join(home, ".local", "bin");
      mkdirSync(localBin, { recursive: true });
      writeFileSync(
        path.join(localBin, "claude"),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "2.1.397 (Claude Code)\\n"; exit 0; fi\nexit 0\n',
        { mode: 0o755 },
      );
      writeFileSync(path.join(localBin, "chromium"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      chmodSync(path.join(localBin, "claude"), 0o755);
      chmodSync(path.join(localBin, "chromium"), 0o755);

      const result = runProbe();
      expect(result.status).toBe(0);
      const parsed = parseSshWorkerToolProbe(result.stdout);
      expect(parsed.claudeVersion).toBe("2.1.397");
      expect(parsed.claudeBinary?.replace(/\\/g, "/")).toMatch(/\/\.local\/bin\/claude$/);
      expect(parsed.browserBinary?.replace(/\\/g, "/")).toMatch(/\/\.local\/bin\/chromium$/);

      // Missing optional tools still exit 0 (SSH connect proceeds) and the
      // result falls back to the host baseline.
      rmSync(localBin, { recursive: true, force: true });
      const emptyResult = runProbe();
      expect(emptyResult.status).toBe(0);
      expect(parseSshWorkerToolProbe(emptyResult.stdout)).toEqual(baseline);
    },
  );
});

describe("SshTargetRuntimeService startup chain for Claude/browser tools", () => {
  it("writes controlled tool paths into supervisor.json and launches it via SSH", async () => {
    vi.stubEnv("AGENT_IN_BOX_CLAUDE_BINARY", "C:\\host-only\\claude.exe");
    vi.stubEnv("AGENT_IN_BOX_BROWSER_BINARY", "C:\\host-only\\chrome.exe");
    const { ctx, service, harness, installed } = await setupService();

    const info = await service.start(ctx.vmId);
    expect(info.connectionPhase).toBe("connected");

    expect(harness.probeCommands).toHaveLength(1);
    expect(harness.probeCommands[0]).toContain("$HOME/.local/bin");
    expect(harness.probeCommands[0]).toContain(".local/bin/claude");

    expect(harness.startCommands).toHaveLength(1);
    expect(harness.startCommands[0]).toContain(installed.nodeBin);
    expect(harness.startCommands[0]).toContain(installed.supervisor);
    expect(harness.startCommands[0]).toContain(`--config '${CONFIG_PATH}'`);
    expect(harness.configAtStart).not.toBeNull();

    const rawConfig = harness.files.get(CONFIG_PATH)!.toString("utf8");
    const config = JSON.parse(rawConfig) as Record<string, unknown>;
    expect(config).toEqual(harness.configAtStart);
    expect(Object.keys(config).sort()).toEqual(
      [
        "bundleSha256",
        "claudeBinary",
        "claudeVersion",
        "browserBinary",
        "logPath",
        "nodePath",
        "piScriptPath",
        "port",
        "sessionRoot",
        "statusPath",
        "tokenFile",
        "versionDir",
        "workerMainPath",
      ].sort(),
    );
    expect(config.claudeBinary).toBe("/home/remote/.local/bin/claude");
    expect(config.claudeVersion).toBe("2.1.400");
    expect(config.browserBinary).toBe("/usr/bin/chromium");
    expect(rawConfig).not.toContain("host-only");
    expect(harness.modes.get(CONFIG_PATH)).toBe(0o600);
    expect(harness.killedPids).toEqual([]);
  });

  it("keeps an optional tool-probe failure non-fatal and omits Claude fields", async () => {
    const { ctx, service, harness } = await setupService();
    harness.toolProbeResponse = { code: 0, stdout: "", stderr: "" };

    const info = await service.start(ctx.vmId);
    expect(info.connectionPhase).toBe("connected");
    expect(harness.startCommands).toHaveLength(1);
    const config = JSON.parse(harness.files.get(CONFIG_PATH)!.toString("utf8")) as Record<
      string,
      unknown
    >;
    expect("claudeBinary" in config).toBe(false);
    expect("claudeVersion" in config).toBe(false);
    expect("browserBinary" in config).toBe(false);
  });

  it("reuses a running supervisor when its launch environment config matches", async () => {
    const { ctx, service, harness } = await setupService();
    harness.aliveSupervisorPid = 4242;
    harness.files.set(
      STATUS_PATH,
      Buffer.from(
        JSON.stringify({
          supervisorPid: 4242,
          versionDir: `${STATE_ROOT}/bundles/${BUNDLE_SHA}`,
          bundleSha256: BUNDLE_SHA,
          port: REMOTE_WORKER_PORT,
          state: "running",
        }),
      ),
    );
    harness.files.set(
      CONFIG_PATH,
      Buffer.from(
        JSON.stringify({
          versionDir: `${STATE_ROOT}/bundles/${BUNDLE_SHA}`,
          nodePath: `${STATE_ROOT}/bundles/${BUNDLE_SHA}/node/bin/node`,
          workerMainPath: `${STATE_ROOT}/bundles/${BUNDLE_SHA}/worker/dist/worker-rpc-main.js`,
          piScriptPath: `${STATE_ROOT}/bundles/${BUNDLE_SHA}/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`,
          tokenFile: `${STATE_ROOT}/rpc-token`,
          sessionRoot: `${STATE_ROOT}/sessions`,
          port: REMOTE_WORKER_PORT,
          bundleSha256: BUNDLE_SHA,
          statusPath: STATUS_PATH,
          logPath: `${STATE_ROOT}/logs/worker.log`,
          claudeBinary: "/home/remote/.local/bin/claude",
          claudeVersion: "2.1.400",
          browserBinary: "/usr/bin/chromium",
        }),
      ),
    );

    const info = await service.start(ctx.vmId);
    expect(info.connectionPhase).toBe("connected");
    expect(harness.killedPids).toEqual([]);
    expect(harness.startCommands).toEqual([]);
    expect(harness.aliveSupervisorPid).toBe(4242);
  });

  it("restarts a verified running supervisor when Claude/browser launch config changed", async () => {
    const { ctx, service, harness } = await setupService();
    harness.aliveSupervisorPid = 4242;
    harness.files.set(
      STATUS_PATH,
      Buffer.from(
        JSON.stringify({
          supervisorPid: 4242,
          versionDir: `${STATE_ROOT}/bundles/${BUNDLE_SHA}`,
          bundleSha256: BUNDLE_SHA,
          port: REMOTE_WORKER_PORT,
          state: "running",
        }),
      ),
    );
    // Old config predates tool discovery (no claudeBinary/browserBinary).
    harness.files.set(
      CONFIG_PATH,
      Buffer.from(
        JSON.stringify({
          versionDir: `${STATE_ROOT}/bundles/${BUNDLE_SHA}`,
          nodePath: `${STATE_ROOT}/bundles/${BUNDLE_SHA}/node/bin/node`,
          workerMainPath: `${STATE_ROOT}/bundles/${BUNDLE_SHA}/worker/dist/worker-rpc-main.js`,
          piScriptPath: `${STATE_ROOT}/bundles/${BUNDLE_SHA}/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`,
          tokenFile: `${STATE_ROOT}/rpc-token`,
          sessionRoot: `${STATE_ROOT}/sessions`,
          port: REMOTE_WORKER_PORT,
          bundleSha256: BUNDLE_SHA,
          statusPath: STATUS_PATH,
          logPath: `${STATE_ROOT}/logs/worker.log`,
        }),
      ),
    );

    const info = await service.start(ctx.vmId);
    expect(info.connectionPhase).toBe("connected");
    expect(harness.killedPids).toContain(4242);
    expect(harness.startCommands).toHaveLength(1);
    expect(harness.configAtStart).toMatchObject({
      claudeBinary: "/home/remote/.local/bin/claude",
      claudeVersion: "2.1.400",
      browserBinary: "/usr/bin/chromium",
    });
  });

  it("exec bridge prepends ~/.local/bin to remote PATH for browser and preflight probes", async () => {
    const { ctx, service, connections } = await setupService();
    connections.exec.mockResolvedValueOnce({
      code: 0,
      signal: null,
      stdout: "/home/remote/.local/bin/chromium\n",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    const result = await service.exec(ctx.vmId, "command -v chromium");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("chromium");
    const commandArg = connections.exec.mock.calls.at(-1)?.[1] as string;
    expect(commandArg).toMatch(/^export PATH="\$\{HOME:\+\$HOME\/\.local\/bin:\}/);
    expect(commandArg.endsWith("command -v chromium")).toBe(true);

    if (posixShell) {
      const run = spawnSync(posixShell, ["-c", commandArg], {
        env: { HOME: "/tmp/aib-nonexistent-home", PATH: "" },
        encoding: "utf8",
      });
      // Syntax must be valid POSIX sh and never fall back to cwd via empty PATH segment.
      expect(run.stderr).toBe("");
    }
  });
});
