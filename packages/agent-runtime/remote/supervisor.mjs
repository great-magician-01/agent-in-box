import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Remote Worker RPC supervisor. Keeps one Worker RPC process bound to 127.0.0.1,
// rotates logs, writes an atomic status JSON and restarts crashed Workers with
// bounded exponential backoff inside a sliding 5-minute window.

export const MAX_LOG_BYTES = 10 * 1024 * 1024;
export const RESTART_WINDOW_MS = 5 * 60 * 1000;
export const MAX_RESTARTS_PER_WINDOW = 8;

const PATH_FIELDS = [
  "versionDir",
  "nodePath",
  "workerMainPath",
  "piScriptPath",
  "tokenFile",
  "sessionRoot",
  "statusPath",
  "logPath",
];

export function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("supervisor config must be a JSON object");
  }
  const config = {};
  for (const field of PATH_FIELDS) {
    const value = raw[field];
    if (typeof value !== "string" || !value.trim() || !path.isAbsolute(value)) {
      throw new Error(`${field} must be a non-empty absolute path`);
    }
    config[field] = value;
  }
  if (typeof raw.bundleSha256 !== "string" || !raw.bundleSha256.trim()) {
    throw new Error("bundleSha256 must be a non-empty string");
  }
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    throw new Error("port must be an integer between 1 and 65535");
  }
  if (raw.host !== undefined) {
    const host = String(raw.host).trim();
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
      throw new Error("supervisor Worker RPC host must be loopback");
    }
  }

  let tokenStat;
  try {
    tokenStat = lstatSync(config.tokenFile);
  } catch {
    throw new Error("tokenFile does not exist or cannot be inspected");
  }
  if (
    !tokenStat.isFile() ||
    tokenStat.isSymbolicLink() ||
    tokenStat.size < 1 ||
    tokenStat.size > 4096
  ) {
    throw new Error("tokenFile must be a regular non-symlink file of 1..4096 bytes");
  }

  for (const field of ["workerMainPath", "piScriptPath"]) {
    let stat;
    try {
      stat = statSync(config[field]);
    } catch {
      throw new Error(`${field} does not exist`);
    }
    if (!stat.isFile()) throw new Error(`${field} must be a regular file`);
  }

  if (raw.piVersion !== undefined) {
    if (typeof raw.piVersion !== "string" || !raw.piVersion.trim()) {
      throw new Error("piVersion must be a non-empty string when provided");
    }
    config.piVersion = raw.piVersion.trim();
  }
  config.bundleSha256 = raw.bundleSha256;
  config.port = raw.port;
  config.host = "127.0.0.1";
  return config;
}

export function buildWorkerEnv(config, baseEnv = process.env) {
  const env = {
    HOME: baseEnv.HOME || os.homedir(),
    ...(typeof baseEnv.USER === "string" && baseEnv.USER ? { USER: baseEnv.USER } : {}),
    ...(typeof baseEnv.LOGNAME === "string" && baseEnv.LOGNAME ? { LOGNAME: baseEnv.LOGNAME } : {}),
    PATH:
      path.dirname(config.nodePath) +
      path.delimiter +
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: "C.UTF-8",
    AGENT_IN_BOX_WORKER_TOKEN_FILE: config.tokenFile,
    AGENT_IN_BOX_SESSION_ROOT: config.sessionRoot,
    AGENT_IN_BOX_PI_SCRIPT: config.piScriptPath,
    AGENT_IN_BOX_WORKER_HOST: "127.0.0.1",
    AGENT_IN_BOX_WORKER_PORT: String(config.port),
  };
  if (config.piVersion) env.AGENT_IN_BOX_PI_VERSION = config.piVersion;
  return env;
}

export function rotateLogIfNeeded(logPath, maxBytes = MAX_LOG_BYTES) {
  let info;
  try {
    info = statSync(logPath);
  } catch {
    return false;
  }
  if (info.size <= maxBytes) return false;
  const first = `${logPath}.1`;
  const second = `${logPath}.2`;
  rmSync(second, { force: true });
  if (existsSync(first)) renameSync(first, second);
  renameSync(logPath, first);
  return true;
}

export function pruneRestartTimes(times, now, windowMs = RESTART_WINDOW_MS) {
  return times.filter((time) => now - time < windowMs);
}

export function restartDelayMs(restartIndex) {
  return Math.min(30_000, 1_000 * 2 ** Math.max(0, restartIndex));
}

export function nextRestartPlan(history, now, options = {}) {
  const windowMs = options.windowMs ?? RESTART_WINDOW_MS;
  const maxRestarts = options.maxRestarts ?? MAX_RESTARTS_PER_WINDOW;
  const recent = pruneRestartTimes(history, now, windowMs);
  if (recent.length >= maxRestarts) {
    return { allowed: false, history: recent, delayMs: 0 };
  }
  const delayMs = restartDelayMs(recent.length);
  return { allowed: true, history: [...recent, now], delayMs };
}

export function writeStatusAtomic(statusPath, status) {
  const temporary = `${statusPath}.tmp.${process.pid}`;
  writeFileSync(temporary, JSON.stringify(status, null, 2), { mode: 0o600 });
  renameSync(temporary, statusPath);
}

export function readTokenFile(tokenFile) {
  return readFileSync(tokenFile, "utf8").trim();
}

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const entry = path.resolve(argv1);
  const self = path.resolve(fileURLToPath(metaUrl));
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

export function runSupervisor(config) {
  const status = {
    supervisorPid: process.pid,
    workerPid: null,
    port: config.port,
    bundleSha256: config.bundleSha256,
    versionDir: config.versionDir,
    state: "starting",
    startedAt: new Date().toISOString(),
    restartCount: 0,
    lastExitCode: null,
    lastError: null,
  };

  let child = null;
  let logFd = null;
  let stopping = false;
  let restartHistory = [];
  let restartTimer = null;
  let killTimer = null;
  let hardExitTimer = null;

  const writeStatus = (state, extra = {}) => {
    status.state = state;
    Object.assign(status, extra);
    writeStatusAtomic(config.statusPath, status);
  };

  const closeLogFd = () => {
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {
        // Already closed.
      }
      logFd = null;
    }
  };

  const signalChildGroup = (sig) => {
    if (!child || !child.pid) return;
    if (child.exitCode !== null || child.signalCode) return;
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        // Fall back to direct child signal.
      }
    } else {
      try {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => undefined);
        killer.unref();
      } catch {
        // Fall back to child.kill below.
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Child already exited.
    }
  };

  const scheduleHardExit = (code) => {
    if (hardExitTimer) return;
    hardExitTimer = setTimeout(() => {
      try {
        writeStatus("stopped", { workerPid: null });
      } catch {
        // Best-effort status write on forced shutdown.
      }
      process.exit(code);
    }, 10_000);
  };

  const spawnWorker = () => {
    if (stopping) {
      writeStatus("stopped", { workerPid: null });
      process.exit(0);
      return;
    }
    mkdirSync(config.sessionRoot, { recursive: true, mode: 0o700 });
    rotateLogIfNeeded(config.logPath);
    logFd = openSync(config.logPath, "a", 0o600);

    const proc = spawn(config.nodePath, [config.workerMainPath], {
      cwd: config.sessionRoot,
      detached: process.platform !== "win32",
      stdio: ["ignore", logFd, logFd],
      env: buildWorkerEnv(config),
    });
    child = proc;
    let handledExit = false;
    let spawnErrorMessage = null;

    proc.on("error", (error) => {
      spawnErrorMessage = error.message;
    });

    proc.on("spawn", () => {
      if (stopping || handledExit) return;
      writeStatus("running", { workerPid: proc.pid, lastError: null });
    });

    proc.once("exit", (code, signal) => {
      if (handledExit) return;
      handledExit = true;
      closeLogFd();
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      status.workerPid = null;
      status.lastExitCode = code ?? null;
      if (spawnErrorMessage) {
        status.lastError = spawnErrorMessage;
      } else if (code === 0 && !stopping) {
        status.lastError = null;
      } else if (signal) {
        status.lastError = `Worker exited on signal ${signal}`;
      } else if (code !== null) {
        status.lastError = `Worker exited with code ${code}`;
      }

      if (stopping) {
        try {
          writeStatus("stopped", { workerPid: null });
        } finally {
          process.exit(0);
        }
        return;
      }

      const now = Date.now();
      const plan = nextRestartPlan(restartHistory, now);
      restartHistory = plan.history;
      if (!plan.allowed) {
        writeStatus("failed", { workerPid: null });
        process.exit(1);
        return;
      }
      status.restartCount += 1;
      writeStatus("restarting", { workerPid: null });
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnWorker();
      }, plan.delayMs);
    });
  };

  const onStopSignal = () => {
    if (stopping) return;
    stopping = true;
    try {
      writeStatus("stopping", {
        workerPid: child && child.exitCode === null && !child.signalCode ? child.pid : null,
      });
    } catch {
      // Keep shutting down even if status write fails.
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    scheduleHardExit(0);
    if (!child || child.exitCode !== null || child.signalCode) {
      writeStatus("stopped", { workerPid: null });
      process.exit(0);
      return;
    }
    signalChildGroup("SIGTERM");
    killTimer = setTimeout(() => signalChildGroup("SIGKILL"), 8_000);
    killTimer.unref();
  };

  mkdirSync(config.sessionRoot, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(config.logPath), { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(config.statusPath), { recursive: true, mode: 0o700 });
  writeStatus("starting");

  process.on("SIGTERM", onStopSignal);
  process.on("SIGINT", onStopSignal);
  spawnWorker();
}

function main() {
  const argv = process.argv.slice(2);
  const flagIndex = argv.indexOf("--config");
  const configPath = flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
  if (!configPath || !path.isAbsolute(configPath)) {
    console.error("supervisor requires --config <absolute path>");
    process.exit(2);
    return;
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    console.error(
      `Invalid supervisor config JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
    return;
  }
  let config;
  try {
    config = validateConfig(raw);
  } catch (error) {
    console.error(
      `Invalid supervisor config: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
    return;
  }
  runSupervisor(config);
}

if (isDirectRun(import.meta.url)) {
  main();
}
