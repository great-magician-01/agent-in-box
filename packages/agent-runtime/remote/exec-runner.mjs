import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Remote command runner. Host runs: <node> exec-runner.mjs --shell <shellPath>
// First stdin line is a JSON request { command, cwd, timeoutMs, env? }.
// Subsequent non-whitespace stdin bytes or stdin EOF close the remote process group.
// Stdout is NDJSON: started -> data* -> exit (or error before exit).

export const MAX_FIRST_LINE_BYTES = 256 * 1024;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 900_000;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

const BLOCKED_ENV_KEYS = new Set(["LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "ENV", "PATH"]);
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export function posixQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function clampTimeoutMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(numeric)));
}

export function parseFirstLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error("First stdin line is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("First stdin line must be a JSON object");
  }
  if (typeof parsed.command !== "string" || !parsed.command.trim()) {
    throw new Error("command must be a non-empty string");
  }
  if (typeof parsed.cwd !== "string" || !parsed.cwd.trim()) {
    throw new Error("cwd must be a non-empty string");
  }
  if (typeof parsed.timeoutMs !== "number" || !Number.isFinite(parsed.timeoutMs)) {
    throw new Error("timeoutMs must be a finite number");
  }
  if (
    parsed.env !== undefined &&
    (typeof parsed.env !== "object" || parsed.env === null || Array.isArray(parsed.env))
  ) {
    throw new Error("env must be an object of string values");
  }
  return {
    command: parsed.command,
    cwd: parsed.cwd,
    timeoutMs: clampTimeoutMs(parsed.timeoutMs),
    env: parsed.env ?? {},
  };
}

export function buildCleanEnv(extraEnv = {}, baseEnv = process.env) {
  const env = {
    HOME: baseEnv.HOME || os.homedir(),
    PATH: baseEnv.PATH || DEFAULT_PATH,
    LANG: "C.UTF-8",
    PAGER: "cat",
    GIT_PAGER: "cat",
    SYSTEMD_PAGER: "cat",
    LESS: "FRX",
  };
  if (extraEnv && typeof extraEnv === "object" && !Array.isArray(extraEnv)) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!SAFE_ENV_KEY.test(key) || BLOCKED_ENV_KEYS.has(key)) continue;
      if (typeof value !== "string" || value.length > 32_768) continue;
      env[key] = value;
    }
  }
  return env;
}

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const entry = path.resolve(argv1);
  const self = path.resolve(fileURLToPath(metaUrl));
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

function main() {
  const argv = process.argv.slice(2);
  const shellFlagIndex = argv.indexOf("--shell");
  const shellPath =
    shellFlagIndex >= 0 && argv[shellFlagIndex + 1] ? argv[shellFlagIndex + 1] : "/bin/sh";

  let firstBuf = Buffer.alloc(0);
  let lineSeen = false;
  let earlyDone = false;

  const exitEarly = (message, code = 2) => {
    if (earlyDone) return;
    earlyDone = true;
    process.stdin.off("data", onFirstData);
    process.stdin.off("end", onEarlyEnd);
    process.stdin.off("close", onEarlyEnd);
    process.stdin.off("error", onEarlyEnd);
    try {
      process.stdin.pause();
    } catch {
      // Ignore pause errors.
    }
    const payload = JSON.stringify({ type: "error", error: { message: String(message) } }) + "\n";
    const timer = setTimeout(() => process.exit(code), 1_000);
    process.stdout.write(payload, () => {
      clearTimeout(timer);
      process.exit(code);
    });
  };

  const onEarlyEnd = () => {
    if (!lineSeen && !earlyDone) {
      exitEarly("stdin closed before the JSON request line", 2);
    }
  };

  const onFirstData = (chunk) => {
    if (lineSeen || earlyDone) return;
    firstBuf = Buffer.concat([firstBuf, chunk]);
    const newline = firstBuf.indexOf(0x0a);
    if (newline === -1) {
      if (firstBuf.byteLength > MAX_FIRST_LINE_BYTES) {
        exitEarly("First JSON line exceeds the 256 KiB limit", 2);
      }
      return;
    }
    if (newline > MAX_FIRST_LINE_BYTES) {
      exitEarly("First JSON line exceeds the 256 KiB limit", 2);
      return;
    }
    lineSeen = true;
    const rawLine = firstBuf.subarray(0, newline).toString("utf8");
    const remainder = firstBuf.subarray(newline + 1);
    process.stdin.off("end", onEarlyEnd);
    process.stdin.off("close", onEarlyEnd);
    process.stdin.off("error", onEarlyEnd);
    startCommand(rawLine, remainder, shellPath, exitEarly);
  };

  process.stdin.on("data", onFirstData);
  process.stdin.on("end", onEarlyEnd);
  process.stdin.on("close", onEarlyEnd);
  process.stdin.on("error", onEarlyEnd);
  process.stdin.resume();
}

function startCommand(rawLine, remainder, shellPath, exitEarly) {
  let request;
  try {
    request = parseFirstLine(rawLine);
  } catch (error) {
    exitEarly(error instanceof Error ? error.message : String(error), 2);
    return;
  }

  let child;
  try {
    child = spawn(shellPath, ["-s"], {
      cwd: request.cwd,
      env: buildCleanEnv(request.env),
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    exitEarly(
      `Failed to spawn shell: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
    return;
  }

  let childClosed = false;
  let exitWritten = false;
  let timedOut = false;
  let aborted = false;
  let killTimer = null;
  let timeoutTimer = null;
  let errorFallbackTimer = null;
  let stdioDrainTimer = null;
  let hardExitTimer = null;
  let streamsPaused = false;

  const writeNdjson = (record) => {
    const ok = process.stdout.write(JSON.stringify(record) + "\n");
    if (!ok && !streamsPaused && childClosed === false) {
      streamsPaused = true;
      child.stdout?.pause();
      child.stderr?.pause();
      process.stdout.once("drain", () => {
        streamsPaused = false;
        if (!childClosed) {
          child.stdout?.resume();
          child.stderr?.resume();
        }
      });
    }
  };

  const signalGroup = (sig) => {
    if (childClosed || !child.pid) return;
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        // Fall back to direct child signal below.
      }
    } else {
      // Windows has no process groups or POSIX signals for console shells; kill
      // the whole process tree so grandchildren never hold pipes open.
      try {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => undefined);
        killer.unref();
      } catch {
        // Fall through to child.kill below.
      }
      if (sig !== "SIGKILL") {
        try {
          child.kill(sig);
        } catch {
          // Ignore termination errors on an exiting process.
        }
      }
      return;
    }
    try {
      child.kill(sig);
    } catch {
      // Process already exited.
    }
  };

  const terminateGroup = () => {
    if (childClosed) return;
    signalGroup("SIGTERM");
    if (!killTimer) {
      killTimer = setTimeout(() => signalGroup("SIGKILL"), 3_000);
      killTimer.unref();
    }
  };

  child.on("error", (error) => {
    writeNdjson({ type: "error", error: { message: error.message } });
    if (!child.pid && !errorFallbackTimer) {
      errorFallbackTimer = setTimeout(() => finishClose(null, null), 1_500);
      errorFallbackTimer.unref();
    }
  });

  child.stdin.on("error", () => undefined);

  if (child.pid) writeNdjson({ type: "started", pid: child.pid });

  child.stdout.on("data", (chunk) => {
    writeNdjson({
      type: "data",
      stream: "stdout",
      data: Buffer.from(chunk).toString("base64"),
    });
  });
  child.stderr.on("data", (chunk) => {
    writeNdjson({
      type: "data",
      stream: "stderr",
      data: Buffer.from(chunk).toString("base64"),
    });
  });

  const script =
    `cd ${posixQuote(request.cwd)} || exit 126\n` +
    request.command +
    (request.command.endsWith("\n") ? "" : "\n");
  child.stdin.end(script);

  const onAbortInput = () => {
    if (childClosed || aborted) return;
    aborted = true;
    terminateGroup();
  };
  const onStdinData = (chunk) => {
    if (childClosed) return;
    if (/[^\s]/.test(chunk.toString("utf8"))) onAbortInput();
  };
  const onStdinEnd = () => {
    onAbortInput();
  };

  const onProcessSignal = () => {
    if (!aborted) {
      aborted = true;
      terminateGroup();
    }
    if (!hardExitTimer) {
      hardExitTimer = setTimeout(() => process.exit(1), 10_000);
      hardExitTimer.unref();
    }
  };
  const watchedSignals = ["SIGTERM", "SIGINT", "SIGHUP"];

  function finishClose(code, signal) {
    if (exitWritten) return;
    exitWritten = true;
    childClosed = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    if (errorFallbackTimer) clearTimeout(errorFallbackTimer);
    if (stdioDrainTimer) clearTimeout(stdioDrainTimer);
    if (hardExitTimer) clearTimeout(hardExitTimer);
    process.stdin.off("data", onStdinData);
    process.stdin.off("end", onStdinEnd);
    process.stdin.off("close", onStdinEnd);
    process.stdin.off("error", onStdinEnd);
    try {
      process.stdin.pause();
    } catch {
      // Ignore pause errors.
    }
    for (const sig of watchedSignals) {
      try {
        process.off(sig, onProcessSignal);
      } catch {
        // Ignore unsupported signals.
      }
    }

    const record = {
      type: "exit",
      code: code ?? null,
      signal: signal ?? null,
      exitCode: typeof code === "number" ? code : signal ? 128 : null,
      timedOut,
      aborted,
    };
    const line = JSON.stringify(record) + "\n";
    let exited = false;
    const leave = () => {
      if (exited) return;
      exited = true;
      clearTimeout(flushFallback);
      process.exit(0);
    };
    const flushFallback = setTimeout(leave, 2_000);
    process.stdout.write(line, leave);
  }

  timeoutTimer = setTimeout(() => {
    if (childClosed) return;
    timedOut = true;
    terminateGroup();
  }, request.timeoutMs);
  timeoutTimer.unref();

  child.on("exit", () => {
    // If an escaped background grandchild keeps stdout/stderr open after the
    // shell exits, bound how long we wait for pipe EOF before closing readers.
    if (!stdioDrainTimer) {
      stdioDrainTimer = setTimeout(() => {
        if (childClosed) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 2_000);
      stdioDrainTimer.unref();
    }
  });

  child.on("close", (code, signal) => {
    finishClose(code, signal);
  });

  process.stdin.on("data", onStdinData);
  process.stdin.on("end", onStdinEnd);
  process.stdin.on("close", onStdinEnd);
  process.stdin.on("error", onStdinEnd);
  process.stdin.resume();
  for (const sig of watchedSignals) {
    try {
      process.on(sig, onProcessSignal);
    } catch {
      // Ignore signals unsupported on this platform.
    }
  }

  if (remainder.length > 0 && /[^\s]/.test(remainder.toString("utf8"))) {
    onAbortInput();
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
