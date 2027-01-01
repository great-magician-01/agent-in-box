import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { rm as rmAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  buildCleanEnv,
  clampTimeoutMs,
  parseFirstLine,
  posixQuote,
} from "../remote/exec-runner.mjs";
import {
  isWithinAllowedRoots,
  matchProcessEntries,
  validatePayload,
} from "../remote/verify-evidence.mjs";
import {
  MAX_PROC_CHILDREN,
  MAX_RESTARTS_PER_WINDOW,
  buildWorkerEnv,
  collectResourceTelemetry,
  createSupervisorStatus,
  nextRestartPlan,
  parseHostMemInfo,
  readHostMemory,
  readWorkerRssBytes,
  restartDelayMs,
  rotateLogIfNeeded,
  validateConfig,
  writeStatusAtomic,
} from "../remote/supervisor.mjs";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execRunnerPath = path.join(packageDir, "remote", "exec-runner.mjs");
const verifyEvidencePath = path.join(packageDir, "remote", "verify-evidence.mjs");
const supervisorPath = path.join(packageDir, "remote", "supervisor.mjs");

const gitShCandidates = [
  process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "Git", "bin", "sh.exe") : "",
  process.env["ProgramFiles(x86)"]
    ? path.join(process.env["ProgramFiles(x86)"], "Git", "bin", "sh.exe")
    : "",
  "C:\\Program Files\\Git\\bin\\sh.exe",
  "C:\\Program Files (x86)\\Git\\bin\\sh.exe",
].filter(Boolean);
const posixSh =
  process.platform !== "win32"
    ? "/bin/sh"
    : (gitShCandidates.find((candidate) => existsSync(candidate)) ?? null);

const tempDirs: string[] = [];
const runningChildren: ChildProcess[] = [];

afterEach(async () => {
  for (const child of runningChildren.splice(0)) {
    await killTreeAndWait(child);
  }
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) =>
        rmAsync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(
          () => undefined,
        ),
      ),
  );
});

function makeTempDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `aib-remote-${label}-`));
  tempDirs.push(dir);
  return dir;
}

async function killTreeAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Group may already be gone.
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already dead.
    }
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function killWindowsWorkerByPid(pid: number | null | undefined): void {
  if (!pid || process.platform !== "win32") return;
  spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
}

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runNode(
  script: string,
  args: string[],
  options: { input?: string; timeoutMs?: number } = {},
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    const timeoutMs = options.timeoutMs ?? 15_000;
    const timer = setTimeout(() => {
      void killTreeAndWait(child).then(() => {
        reject(new Error(`Timed out running ${script}: ${stderr}\n${stdout}`));
      });
    }, timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.on("error", () => undefined);
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });
}

type JsonRecord = Record<string, unknown>;

interface RunnerRunResult {
  runnerCode: number | null;
  records: JsonRecord[];
  rawStdout: string;
  stderr: string;
}

/** Drives exec-runner with a request line and keeps stdin open until exit or an action fires. */
function driveExecRunner(options: {
  shellPath: string;
  payload?: unknown;
  rawInput?: string;
  onRecord?: (
    record: JsonRecord,
    controls: { send: (text: string) => void; endStdin: () => void },
  ) => void;
  timeoutMs?: number;
}): Promise<RunnerRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [execRunnerPath, "--shell", options.shellPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    runningChildren.push(child);
    let rawStdout = "";
    let lineBuffer = "";
    let stderr = "";
    const records: JsonRecord[] = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.stdin.off("error", noop);
    };
    const noop = () => undefined;
    child.stdin.on("error", noop);

    const finish = (result: RunnerRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      const idx = runningChildren.indexOf(child);
      if (idx >= 0) runningChildren.splice(idx, 1);
      try {
        child.stdin.end();
      } catch {
        // Already ended.
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      void killTreeAndWait(child).then(() => {
        reject(new Error(`exec-runner timed out. stderr=${stderr} stdout=${rawStdout}`));
      });
    }, options.timeoutMs ?? 15_000);

    const controls = {
      send: (text: string) => {
        if (!child.stdin.writableEnded) child.stdin.write(text);
      },
      endStdin: () => {
        if (!child.stdin.writableEnded) child.stdin.end();
      },
    };

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      rawStdout += text;
      lineBuffer += text;
      let newline = lineBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = lineBuffer.slice(0, newline).trim();
        lineBuffer = lineBuffer.slice(newline + 1);
        if (line) {
          const record = JSON.parse(line) as JsonRecord;
          records.push(record);
          options.onRecord?.(record, controls);
          if (record.type === "exit" || (record.type === "error" && !options.payload)) {
            // For exit records close stdin so runner's post-exit lifecycle is clean.
            controls.endStdin();
          }
        }
        newline = lineBuffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("close", (code) => {
      if (lineBuffer.trim()) {
        try {
          records.push(JSON.parse(lineBuffer.trim()) as JsonRecord);
        } catch {
          // Ignore non-JSON tail.
        }
      }
      finish({ runnerCode: code, records, rawStdout, stderr });
    });

    const input =
      options.rawInput !== undefined
        ? options.rawInput
        : JSON.stringify(options.payload ?? {}) + "\n";
    child.stdin.write(input);
    if (options.rawInput !== undefined && options.rawInput.endsWith("\n")) {
      // Keep stdin open for normal commands; callers using rawInput ending in \n for
      // invalid JSON will get runner's exit(2) before close.
    }
  });
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("exec-runner pure helpers", () => {
  it("posixQuote escapes single quotes safely", () => {
    expect(posixQuote("abc")).toBe("'abc'");
    expect(posixQuote("/tmp/a b")).toBe("'/tmp/a b'");
    expect(posixQuote("it's")).toBe("'it'\\''s'");
  });

  it("posixQuote round-trips through a real POSIX shell", () => {
    if (!posixSh) return;
    const value = `/tmp/dir with spaces/it's "quoted"`;
    const result = spawnSync(posixSh, ["-c", `printf '%s' ${posixQuote(value)}`], {
      encoding: "utf8",
    });
    expect(result.stdout).toBe(value);
  });

  it("clamps timeout and parses/validates first line", () => {
    expect(clampTimeoutMs(100)).toBe(MIN_TIMEOUT_MS);
    expect(clampTimeoutMs(10_000_000)).toBe(MAX_TIMEOUT_MS);
    expect(clampTimeoutMs(5000)).toBe(5000);
    expect(clampTimeoutMs(Number.NaN)).toBe(DEFAULT_TIMEOUT_MS);

    expect(parseFirstLine(JSON.stringify({ command: "ls", cwd: "/tmp", timeoutMs: 2000 }))).toEqual(
      { command: "ls", cwd: "/tmp", timeoutMs: 2000, env: {} },
    );

    for (const bad of [
      "not-json{",
      JSON.stringify({ cwd: "/tmp", timeoutMs: 1000 }),
      JSON.stringify({ command: "ls", timeoutMs: 1000 }),
      JSON.stringify({ command: "ls", cwd: "/tmp" }),
      JSON.stringify({ command: "ls", cwd: "/tmp", timeoutMs: "5000" }),
      JSON.stringify({ command: "ls", cwd: "/tmp", timeoutMs: 1000, env: [] }),
    ]) {
      expect(() => parseFirstLine(bad)).toThrow();
    }
  });

  it("buildCleanEnv strips secrets, unsafe names and loader/shell injection vars", () => {
    const env = buildCleanEnv(
      {
        FOO: "bar",
        LD_PRELOAD: "/tmp/evil.so",
        LD_LIBRARY_PATH: "/tmp",
        BASH_ENV: "/tmp/evil.sh",
        ENV: "/tmp/evil.sh",
        PATH: "/attacker/bin",
        "BAD KEY": "1",
        "1BAD": "1",
        COUNT: 5,
      },
      { HOME: "/home/test", PATH: "/safe/bin", SECRET_TOKEN: "leak-me" },
    );
    expect(env).toMatchObject({
      HOME: "/home/test",
      PATH: "/safe/bin",
      LANG: "C.UTF-8",
      PAGER: "cat",
      GIT_PAGER: "cat",
      SYSTEMD_PAGER: "cat",
      LESS: "FRX",
      FOO: "bar",
    });
    for (const blocked of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "BASH_ENV",
      "ENV",
      "SECRET_TOKEN",
      "BAD KEY",
      "1BAD",
      "COUNT",
    ]) {
      expect(blocked in env).toBe(false);
    }
  });
});

describe("exec-runner subprocess protocol", () => {
  it("streams stdout/stderr NDJSON, preserves order, passes safe env and exits with child code", async () => {
    if (!posixSh) return;
    const cwd = makeTempDir("exec-ok").replace(/\\/g, "/");
    const result = await driveExecRunner({
      shellPath: posixSh,
      payload: {
        command: "printf 'out1\\n'; printf 'err1\\n' >&2; printf '%s\\n' \"$AIB_SAFE_VAR\"; exit 3",
        cwd,
        timeoutMs: 30_000,
        env: { AIB_SAFE_VAR: "clean-env-ok", LD_PRELOAD: "/evil.so" },
      },
    });

    expect(result.runnerCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.records[0]).toMatchObject({ type: "started" });
    expect(result.records[0]?.pid).toEqual(expect.any(Number));

    const exitRecords = result.records.filter((r) => r.type === "exit");
    expect(exitRecords).toHaveLength(1);
    expect(exitRecords[0]).toMatchObject({
      type: "exit",
      code: 3,
      exitCode: 3,
      timedOut: false,
      aborted: false,
    });
    const startedIndex = result.records.findIndex((r) => r.type === "started");
    const firstDataIndex = result.records.findIndex((r) => r.type === "data");
    const exitIndex = result.records.findIndex((r) => r.type === "exit");
    expect(startedIndex).toBeLessThan(firstDataIndex);
    expect(firstDataIndex).toBeLessThan(exitIndex);

    const outText = result.records
      .filter((r) => r.type === "data" && r.stream === "stdout")
      .map((r) => Buffer.from(String(r.data), "base64").toString("utf8"))
      .join("");
    const errText = result.records
      .filter((r) => r.type === "data" && r.stream === "stderr")
      .map((r) => Buffer.from(String(r.data), "base64").toString("utf8"))
      .join("");
    expect(outText).toContain("out1\n");
    expect(outText).toContain("clean-env-ok\n");
    expect(errText).toBe("err1\n");
  });

  it("fails with NDJSON error and exit code 2 on invalid first line or missing fields", async () => {
    if (!posixSh) return;
    const cwd = makeTempDir("exec-bad").replace(/\\/g, "/");
    const invalidJson = await driveExecRunner({
      shellPath: posixSh,
      rawInput: "{not-json}\n",
    });
    expect(invalidJson.runnerCode).toBe(2);
    expect(invalidJson.records.some((r) => r.type === "error")).toBe(true);
    expect(invalidJson.records.some((r) => r.type === "exit")).toBe(false);

    const missingFields = await driveExecRunner({
      shellPath: posixSh,
      payload: { cwd, timeoutMs: 5000 },
    });
    expect(missingFields.runnerCode).toBe(2);
    expect(missingFields.records[0]?.type).toBe("error");
  });

  it("rejects a first JSON line larger than 256 KiB", async () => {
    if (!posixSh) return;
    const result = await driveExecRunner({
      shellPath: posixSh,
      rawInput: " ".repeat(300 * 1024),
      timeoutMs: 10_000,
    });
    expect(result.runnerCode).toBe(2);
    expect(result.records.some((r) => r.type === "error")).toBe(true);
  });

  it("times out and kills the command process group reporting timedOut", async () => {
    if (!posixSh) return;
    const cwd = makeTempDir("exec-timeout").replace(/\\/g, "/");
    // Bounded sleep even on Windows so an unkillable grandchild can never spin
    // CPU forever after the runner exits.
    const command = process.platform === "win32" ? "sleep 5" : "sleep 30 & wait";
    const result = await driveExecRunner({
      shellPath: posixSh,
      payload: { command, cwd, timeoutMs: 1000 },
      timeoutMs: 20_000,
    });
    expect(result.runnerCode).toBe(0);
    const exit = result.records.find((r) => r.type === "exit");
    expect(exit).toBeDefined();
    expect(exit?.timedOut).toBe(true);
    expect(exit?.aborted).toBe(false);
  }, 25_000);

  it("aborts the running command when subsequent stdin receives abort text or EOF", async () => {
    if (!posixSh) return;
    const cwd = makeTempDir("exec-abort").replace(/\\/g, "/");
    const command = process.platform === "win32" ? "sleep 5" : "sleep 30";

    const viaText = await driveExecRunner({
      shellPath: posixSh,
      payload: { command, cwd, timeoutMs: 120_000 },
      timeoutMs: 20_000,
      onRecord(record, controls) {
        if (record.type === "started") {
          setTimeout(() => controls.send("abort\n"), 50);
        }
      },
    });
    expect(viaText.runnerCode).toBe(0);
    expect(viaText.records.find((r) => r.type === "exit")).toMatchObject({
      type: "exit",
      aborted: true,
      timedOut: false,
    });

    const viaEof = await driveExecRunner({
      shellPath: posixSh,
      payload: { command, cwd, timeoutMs: 120_000 },
      timeoutMs: 20_000,
      onRecord(record, controls) {
        if (record.type === "started") {
          setTimeout(() => controls.endStdin(), 50);
        }
      },
    });
    expect(viaEof.runnerCode).toBe(0);
    expect(viaEof.records.find((r) => r.type === "exit")).toMatchObject({
      type: "exit",
      aborted: true,
      timedOut: false,
    });
  }, 30_000);
});

describe("verify-evidence", () => {
  it("validatePayload enforces item limits and process name pattern", () => {
    const valid = validatePayload({
      allowedRoots: [tmpdir()],
      files: [{ id: "f1", path: path.join(tmpdir(), "a.txt") }],
      processes: [{ id: "p1", name: "my-daemon_1.0:x+z" }],
    });
    expect(valid.files).toHaveLength(1);
    expect(valid.processes[0]?.name).toBe("my-daemon_1.0:x+z");

    expect(() =>
      validatePayload({
        allowedRoots: [tmpdir()],
        files: Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, path: "/tmp/x" })),
      }),
    ).toThrow();
    expect(() =>
      validatePayload({
        allowedRoots: [tmpdir()],
        processes: Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, name: "node" })),
      }),
    ).toThrow();
    for (const name of ["bad name", "", "a".repeat(101), "name;rm"]) {
      expect(() =>
        validatePayload({
          allowedRoots: [tmpdir()],
          processes: [{ id: "p1", name }],
        }),
      ).toThrow();
    }
  });

  it("isWithinAllowedRoots and matchProcessEntries behave correctly", () => {
    const root = path.resolve("/srv/work");
    expect(isWithinAllowedRoots(root, [root])).toBe(true);
    expect(isWithinAllowedRoots(path.join(root, "sub", "f.txt"), [root])).toBe(true);
    expect(isWithinAllowedRoots(path.resolve(root, "..", "outside.txt"), [root])).toBe(false);
    expect(isWithinAllowedRoots(path.resolve(`${root}-sibling`, "x"), [root])).toBe(false);

    const matches = matchProcessEntries(
      [
        { pid: 42, comm: "agentd", exe: "/usr/bin/agentd" },
        { pid: 17, comm: "renamed", exe: "/opt/bin/agentd" },
        { pid: 42, comm: "agentd", exe: "/usr/bin/agentd" },
        { pid: 99, comm: "unrelated", exe: "/bin/other" },
      ],
      ["agentd", "absent"],
    );
    expect(matches).toEqual([
      { name: "agentd", pids: [17, 42] },
      { name: "absent", pids: [] },
    ]);
  });

  it("verifies real files, rejects escapes and never prints file contents", async () => {
    const root = makeTempDir("evidence-root");
    const outsideDir = makeTempDir("evidence-outside");
    const secretContent = "SECRET-CONTENT-DO-NOT-PRINT-42\n";
    const insideFile = path.join(root, "result.txt");
    writeFileSync(insideFile, secretContent);
    mkdirSync(path.join(root, "subdir"));
    const outsideFile = path.join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, "outside");

    let linkPath: string | null = null;
    try {
      const candidate = path.join(root, "escape-link.txt");
      symlinkSync(outsideFile, candidate, "file");
      linkPath = candidate;
    } catch {
      linkPath = null;
    }

    const files: Array<{ id: string; path: string }> = [
      { id: "ok", path: insideFile },
      { id: "outside", path: outsideFile },
      { id: "dir", path: path.join(root, "subdir") },
      { id: "missing", path: path.join(root, "missing.txt") },
    ];
    if (linkPath) files.push({ id: "symlink-escape", path: linkPath });

    const payload = {
      allowedRoots: [root],
      files,
      processes: [{ id: "missing-proc", name: "no-such-proc-xyz-9999" }],
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    const result = await runNode(verifyEvidencePath, [encoded]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n").filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(1);
    expect(result.stdout).not.toContain("SECRET-CONTENT-DO-NOT-PRINT-42");
    const parsed = JSON.parse(lines[0]!) as {
      ok: boolean;
      files: Array<Record<string, unknown>>;
      processes: Array<{ id: string; name: string; pids: number[] }>;
    };
    expect(parsed.ok).toBe(true);
    const byId = Object.fromEntries(parsed.files.map((item) => [item.id, item]));

    expect(byId.ok).toEqual({
      id: "ok",
      ok: true,
      realPath: await realpath(insideFile),
      sizeBytes: Buffer.byteLength(secretContent),
      sha256: createHash("sha256").update(secretContent).digest("hex"),
    });
    expect(byId.outside).toMatchObject({ id: "outside", ok: false });
    expect(byId.dir).toMatchObject({ id: "dir", ok: false });
    expect(byId.missing).toEqual({ id: "missing", ok: false, error: "not_found" });
    if (linkPath) {
      expect(byId["symlink-escape"]).toMatchObject({ ok: false });
    }
    expect(parsed.processes).toEqual([
      { id: "missing-proc", name: "no-such-proc-xyz-9999", pids: [] },
    ]);
  });

  it("matches real /proc processes on Linux", async () => {
    if (process.platform !== "linux") return;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
      stdio: "ignore",
    });
    runningChildren.push(child);
    await delay(200);
    try {
      const payload = {
        allowedRoots: [tmpdir()],
        files: [],
        processes: [{ id: "node-child", name: "node" }],
      };
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
      const result = await runNode(verifyEvidencePath, [encoded]);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        processes: Array<{ pids: number[] }>;
      };
      expect(parsed.processes[0]?.pids).toContain(child.pid);
    } finally {
      await killTreeAndWait(child);
    }
  });

  it("rejects malformed base64/JSON payloads with exit code 2", async () => {
    const badBase64 = await runNode(verifyEvidencePath, ["!!!not-base64!!!"]);
    expect(badBase64.code).toBe(2);
    expect(JSON.parse(badBase64.stdout.trim())).toMatchObject({ ok: false });

    const badJson = await runNode(verifyEvidencePath, [
      Buffer.from("{broken", "utf8").toString("base64"),
    ]);
    expect(badJson.code).toBe(2);
    expect(JSON.parse(badJson.stdout.trim())).toMatchObject({ ok: false });
  });
});

async function realpath(target: string): Promise<string> {
  // Use the native resolver to match fs.promises.realpath used by verify-evidence:
  // the JS implementation keeps 8.3 short-path segments (e.g. RUNNER~1) on Windows.
  return realpathSync.native(target);
}

describe("supervisor helpers", () => {
  function makeSupervisorFixture() {
    const root = makeTempDir("sup-cfg");
    const tokenFile = path.join(root, "worker.token");
    writeFileSync(tokenFile, "test-worker-token", { mode: 0o600 });
    const workerMainPath = path.join(root, "worker-main.js");
    writeFileSync(workerMainPath, "setInterval(() => {}, 1000);\n");
    const piScriptPath = path.join(root, "pi.js");
    writeFileSync(piScriptPath, "// dummy pi script\n");
    const config = {
      versionDir: path.join(root, "versions", "v1"),
      nodePath: process.execPath,
      workerMainPath,
      piScriptPath,
      tokenFile,
      sessionRoot: path.join(root, "session"),
      port: 17699,
      bundleSha256: "a".repeat(64),
      statusPath: path.join(root, "run", "status.json"),
      logPath: path.join(root, "run", "worker.log"),
    };
    return { root, config };
  }

  it("validateConfig accepts valid config and rejects unsafe values", () => {
    const { root, config } = makeSupervisorFixture();
    const validated = validateConfig(config);
    expect(validated.port).toBe(17699);
    expect(validated.host).toBe("127.0.0.1");

    const invalidOverrides: Array<Record<string, unknown>> = [
      { sessionRoot: "relative/path" },
      { logPath: "" },
      { bundleSha256: "" },
      { port: 0 },
      { port: 65536 },
      { port: 12.5 },
      { port: "7612" },
      { host: "0.0.0.0" },
      { host: "192.168.1.50" },
      { workerMainPath: path.join(root, "does-not-exist.js") },
      { piScriptPath: path.join(root, "no-pi.js") },
      { tokenFile: path.join(root, "missing.token") },
    ];
    for (const override of invalidOverrides) {
      expect(() => validateConfig({ ...config, ...override })).toThrow();
    }

    writeFileSync(config.tokenFile, "");
    expect(() => validateConfig(config)).toThrow();
    writeFileSync(config.tokenFile, "x".repeat(5000));
    expect(() => validateConfig(config)).toThrow();

    // Symlinked token file must be rejected.
    try {
      const linkFile = path.join(root, "link.token");
      symlinkSync(config.tokenFile, linkFile);
      expect(() => validateConfig({ ...config, tokenFile: linkFile })).toThrow();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  });

  it("buildWorkerEnv passes only clean allowlisted environment and loopback host", () => {
    const { config } = makeSupervisorFixture();
    const validated = validateConfig(config);
    const env = buildWorkerEnv(validated, {
      HOME: "/home/remote",
      USER: "remote",
      LOGNAME: "remote",
      SECRET_SSH_KEY: "never-pass",
      AGENT_IN_BOX_PI_VERSION: "99.99.99",
    });
    expect(env).toMatchObject({
      HOME: "/home/remote",
      USER: "remote",
      LOGNAME: "remote",
      LANG: "C.UTF-8",
      AGENT_IN_BOX_WORKER_TOKEN_FILE: config.tokenFile,
      AGENT_IN_BOX_SESSION_ROOT: config.sessionRoot,
      AGENT_IN_BOX_PI_SCRIPT: config.piScriptPath,
      AGENT_IN_BOX_WORKER_HOST: "127.0.0.1",
      AGENT_IN_BOX_WORKER_PORT: String(config.port),
    });
    expect(env.PATH?.startsWith(path.dirname(config.nodePath))).toBe(true);
    expect("SECRET_SSH_KEY" in env).toBe(false);
    expect("AGENT_IN_BOX_PI_VERSION" in env).toBe(false);

    const withVersion = buildWorkerEnv({ ...validated, piVersion: "1.5.1" });
    expect(withVersion.AGENT_IN_BOX_PI_VERSION).toBe("1.5.1");
  });

  it("rotates bounded log files and computes restart backoff within window", () => {
    const dir = makeTempDir("sup-rotate");
    const logFile = path.join(dir, "worker.log");
    writeFileSync(logFile, "small");
    expect(rotateLogIfNeeded(logFile, 100)).toBe(false);
    expect(existsSync(`${logFile}.1`)).toBe(false);

    writeFileSync(logFile, "x".repeat(200));
    expect(rotateLogIfNeeded(logFile, 100)).toBe(true);
    expect(readFileSync(`${logFile}.1`, "utf8")).toHaveLength(200);

    writeFileSync(logFile, "y".repeat(150));
    expect(rotateLogIfNeeded(logFile, 100)).toBe(true);
    expect(readFileSync(`${logFile}.2`, "utf8")).toHaveLength(200);
    expect(readFileSync(`${logFile}.1`, "utf8")).toHaveLength(150);

    writeFileSync(logFile, "z".repeat(120));
    expect(rotateLogIfNeeded(logFile, 100)).toBe(true);
    expect(readFileSync(`${logFile}.2`, "utf8")).toHaveLength(150);
    expect(readFileSync(`${logFile}.1`, "utf8")).toHaveLength(120);
    expect(existsSync(`${logFile}.3`)).toBe(false);

    expect(restartDelayMs(0)).toBe(1000);
    expect(restartDelayMs(1)).toBe(2000);
    expect(restartDelayMs(2)).toBe(4000);
    expect(restartDelayMs(20)).toBe(30_000);

    let history: number[] = [];
    const baseNow = 1_000_000;
    for (let i = 0; i < MAX_RESTARTS_PER_WINDOW; i += 1) {
      const plan = nextRestartPlan(history, baseNow + i * 1000);
      expect(plan.allowed).toBe(true);
      expect(plan.delayMs).toBe(restartDelayMs(i));
      history = plan.history;
    }
    const ninth = nextRestartPlan(history, baseNow + 9_000);
    expect(ninth.allowed).toBe(false);
    const afterWindow = nextRestartPlan(history, baseNow + 6 * 60 * 1000);
    expect(afterWindow.allowed).toBe(true);
  });

  it("writeStatusAtomic writes valid JSON without leftover temp files", () => {
    const dir = makeTempDir("sup-status");
    const statusPath = path.join(dir, "status.json");
    writeStatusAtomic(statusPath, { state: "running", workerPid: 123 });
    expect(JSON.parse(readFileSync(statusPath, "utf8"))).toEqual({
      state: "running",
      workerPid: 123,
    });
    expect(readdirSync(dir)).toEqual(["status.json"]);
  });

  it("createSupervisorStatus adds nullable memory fields and keeps existing fields", () => {
    const { config } = makeSupervisorFixture();
    const status = createSupervisorStatus(validateConfig(config), {
      supervisorPid: 4242,
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(status).toEqual({
      supervisorPid: 4242,
      workerPid: null,
      port: config.port,
      bundleSha256: "a".repeat(64),
      versionDir: config.versionDir,
      state: "starting",
      startedAt: "2026-01-01T00:00:00.000Z",
      restartCount: 0,
      lastExitCode: null,
      lastError: null,
      memory: null,
      workerRssBytes: null,
    });
  });

  it("parses /proc/meminfo and reports null when unavailable", () => {
    expect(
      parseHostMemInfo(
        "MemTotal:        4096000 kB\nMemFree: 200000 kB\nMemAvailable: 3072000 kB\n",
      ),
    ).toEqual({
      totalBytes: 4096000 * 1024,
      availableBytes: 3072000 * 1024,
    });
    expect(parseHostMemInfo("MemTotal: 100 kB\nMemAvailable: 200 kB\n")).toEqual({
      totalBytes: 100 * 1024,
      availableBytes: 100 * 1024,
    });
    expect(parseHostMemInfo("MemTotal: 4096000 kB\nMemFree: 200000 kB\n")).toBeNull();
    expect(parseHostMemInfo("MemTotal: nope kB\nMemAvailable: 100 kB\n")).toBeNull();
    expect(parseHostMemInfo("MemTotal: 100 kB\nMemAvailable: -5 kB\n")).toBeNull();
    expect(parseHostMemInfo("")).toBeNull();

    const hostMemory = readHostMemory();
    if (process.platform === "linux") {
      expect(hostMemory).not.toBeNull();
      expect(hostMemory?.totalBytes).toBeGreaterThan(0);
      expect(hostMemory?.availableBytes).toBeGreaterThanOrEqual(0);
      expect(hostMemory?.availableBytes).toBeLessThanOrEqual(hostMemory?.totalBytes ?? 0);
    } else {
      expect(hostMemory).toBeNull();
    }
  });

  it("sums worker and direct child RSS from /proc with a bounded child scan", () => {
    if (process.platform !== "linux") {
      expect(readWorkerRssBytes(process.pid)).toBeNull();
    } else {
      const ownRss = readWorkerRssBytes(process.pid);
      expect(ownRss).not.toBeNull();
      expect(ownRss).toBeGreaterThan(0);
    }
    expect(readWorkerRssBytes(0)).toBeNull();
    expect(readWorkerRssBytes(1.5)).toBeNull();

    const procRoot = makeTempDir("sup-proc");
    mkdirSync(path.join(procRoot, "100"), { recursive: true });
    writeFileSync(path.join(procRoot, "100", "status"), "Name:\tnode\nVmRSS:\t  100 kB\n");
    writeFileSync(path.join(procRoot, "100", "stat"), "100 (node) S 1 100 100 0 -1\n");
    const childCount = MAX_PROC_CHILDREN + 20;
    for (let index = 0; index < childCount; index += 1) {
      const childPid = 200 + index;
      mkdirSync(path.join(procRoot, String(childPid)), { recursive: true });
      writeFileSync(
        path.join(procRoot, String(childPid), "status"),
        "Name:\tworker\nVmRSS:\t   10 kB\n",
      );
      writeFileSync(
        path.join(procRoot, String(childPid), "stat"),
        `${childPid} (worker) S 100 1 1 0 -1\n`,
      );
    }
    // Unrelated process with a different parent must be excluded.
    mkdirSync(path.join(procRoot, "900"), { recursive: true });
    writeFileSync(path.join(procRoot, "900", "status"), "Name:\tother\nVmRSS:\t 5000 kB\n");
    writeFileSync(path.join(procRoot, "900", "stat"), "900 (other) S 1 1 1 0 -1\n");

    const expected = 100 * 1024 + Math.min(childCount, MAX_PROC_CHILDREN) * 10 * 1024;
    expect(readWorkerRssBytes(100, { procRoot })).toBe(expected);
    expect(readWorkerRssBytes(999, { procRoot })).toBeNull();
  });

  it("collectResourceTelemetry normalizes nullable field shapes", () => {
    const memory = { totalBytes: 2048, availableBytes: 1024 };
    expect(
      collectResourceTelemetry(321, {
        readMemory: () => memory,
        readWorkerRssBytes: (pid) => (pid === 321 ? 4096 : null),
      }),
    ).toEqual({ memory, workerRssBytes: 4096 });

    expect(
      collectResourceTelemetry(null, {
        readMemory: () => memory,
        readWorkerRssBytes: () => 4096,
      }),
    ).toEqual({ memory, workerRssBytes: null });

    expect(
      collectResourceTelemetry(321, {
        readMemory: () => null,
        readWorkerRssBytes: () => null,
      }),
    ).toEqual({ memory: null, workerRssBytes: null });

    expect(
      collectResourceTelemetry(321, {
        readMemory: () => {
          throw new Error("boom");
        },
        readWorkerRssBytes: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual({ memory: null, workerRssBytes: null });

    expect(
      collectResourceTelemetry(321, {
        readMemory: () => ({ totalBytes: 1.5, availableBytes: Number.NaN }),
        readWorkerRssBytes: () => -1,
      }),
    ).toEqual({ memory: null, workerRssBytes: null });
  });
});

describe("supervisor subprocess lifecycle", () => {
  it("spawns fake worker, writes running status/log redirection, survives one crash restart, and stops cleanly", async () => {
    const root = makeTempDir("sup-e2e");
    const sessionRoot = path.join(root, "session");
    mkdirSync(sessionRoot, { recursive: true });
    const tokenFile = path.join(root, "worker.token");
    writeFileSync(tokenFile, "supervisor-token-value", { mode: 0o600 });
    const piScriptPath = path.join(root, "pi.js");
    writeFileSync(piScriptPath, "// fake pi\n");

    // Fake worker:
    // - appends a JSON line to spawns.jsonl with env facts
    // - prints to stdout so supervisor's logFd redirection captures it
    // - exits(7) once if crash-once.flag exists, otherwise stays alive
    const workerMainPath = path.join(root, "fake-worker.cjs");
    writeFileSync(
      workerMainPath,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const root = process.env.AGENT_IN_BOX_SESSION_ROOT;",
        'fs.appendFileSync(path.join(root, "spawns.jsonl"), JSON.stringify({ pid: process.pid, port: process.env.AGENT_IN_BOX_WORKER_PORT, host: process.env.AGENT_IN_BOX_WORKER_HOST, hasToken: !!process.env.AGENT_IN_BOX_WORKER_TOKEN_FILE, leakedSecret: !!process.env.SUPERVISOR_TEST_SECRET }) + "\\n");',
        'console.log("worker-stdout-" + process.pid);',
        'const flag = path.join(root, "crash-once.flag");',
        "if (fs.existsSync(flag)) { fs.unlinkSync(flag); process.exit(7); }",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );

    const statusPath = path.join(root, "run", "status.json");
    const logPath = path.join(root, "run", "worker.log");
    const port = await getFreePort();
    const config = {
      versionDir: root,
      nodePath: process.execPath,
      workerMainPath,
      piScriptPath,
      tokenFile,
      sessionRoot,
      port,
      bundleSha256: "b".repeat(64),
      statusPath,
      logPath,
    };
    const configPath = path.join(root, "supervisor-config.json");
    writeFileSync(configPath, JSON.stringify(config));
    writeFileSync(path.join(sessionRoot, "crash-once.flag"), "1");

    const supervisor = spawn(process.execPath, [supervisorPath, "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SUPERVISOR_TEST_SECRET: "parent-only-secret" },
      detached: process.platform !== "win32",
    });
    runningChildren.push(supervisor);
    let supStdout = "";
    let supStderr = "";
    supervisor.stdout.on("data", (chunk) => {
      supStdout += chunk.toString("utf8");
    });
    supervisor.stderr.on("data", (chunk) => {
      supStderr += chunk.toString("utf8");
    });

    const exitState: { exit: { code: number | null } | null } = { exit: null };
    supervisor.once("close", (code) => {
      exitState.exit = { code };
    });

    const readStatus = (): Record<string, unknown> | null => {
      try {
        return JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
      } catch {
        return null;
      }
    };

    const waitFor = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 20_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (exitState.exit) {
          throw new Error(
            `Supervisor exited early (${exitState.exit.code}) waiting for ${label}: ${supStderr}\n${supStdout}`,
          );
        }
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for ${label}: ${JSON.stringify(readStatus())}\n${supStderr}`,
          );
        }
        await delay(100);
      }
    };

    try {
      // First worker crashes once; supervisor must enter restarting and restart it.
      await waitFor(() => {
        const status = readStatus();
        return status?.state === "restarting" && status.restartCount === 1;
      }, "restarting state");

      // Then second worker stays alive and status becomes running with a live pid.
      await waitFor(() => {
        const status = readStatus();
        return (
          status?.state === "running" &&
          typeof status.workerPid === "number" &&
          status.workerPid > 0
        );
      }, "running state after restart");

      const runningStatus = readStatus()!;
      const workerPid = runningStatus.workerPid as number;
      expect(runningStatus).toMatchObject({
        supervisorPid: supervisor.pid,
        port,
        bundleSha256: config.bundleSha256,
        versionDir: root,
        restartCount: 1,
      });
      if (process.platform === "linux") {
        expect(runningStatus.memory).toMatchObject({
          totalBytes: expect.any(Number),
          availableBytes: expect.any(Number),
        });
        expect(runningStatus.workerRssBytes).toEqual(expect.any(Number));
        expect(runningStatus.workerRssBytes as number).toBeGreaterThan(0);
      } else {
        expect(runningStatus.memory).toBeNull();
        expect(runningStatus.workerRssBytes).toBeNull();
      }

      const readSpawns = (): Array<Record<string, unknown>> => {
        try {
          const raw = readFileSync(path.join(sessionRoot, "spawns.jsonl"), "utf8").trim();
          if (!raw) return [];
          return raw.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
        } catch {
          return [];
        }
      };
      await waitFor(() => {
        const list = readSpawns();
        return list.length >= 2 && list[list.length - 1]?.pid === workerPid;
      }, "second worker spawn marker");

      const spawns = readSpawns();
      expect(spawns.length).toBeGreaterThanOrEqual(2);
      expect(spawns[0]).toMatchObject({
        port: String(port),
        host: "127.0.0.1",
        hasToken: true,
        leakedSecret: false,
      });
      expect(spawns.at(-1)?.pid).toBe(workerPid);

      await waitFor(
        () =>
          existsSync(logPath) &&
          readFileSync(logPath, "utf8").includes(`worker-stdout-${workerPid}`),
        "worker stdout in rotated log",
      );

      if (process.platform !== "win32") {
        supervisor.kill("SIGTERM");
        await waitFor(() => exitState.exit !== null, "supervisor exit after SIGTERM", 12_000);
        expect(exitState.exit?.code).toBe(0);
        expect(readStatus()).toMatchObject({ state: "stopped", workerPid: null });
      } else {
        // Windows SIGTERM force-terminates without JS signal delivery.
        killWindowsWorkerByPid(workerPid);
        killWindowsWorkerByPid(supervisor.pid);
        await killTreeAndWait(supervisor);
      }
    } finally {
      killWindowsWorkerByPid(readStatus()?.workerPid as number | undefined);
      await killTreeAndWait(supervisor);
    }
  }, 45_000);
});
