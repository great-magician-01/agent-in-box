import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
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
// /proc scans are bounded: at most this many direct children are summed and at
// most MAX_PROC_SCAN_ENTRIES pid entries are inspected per status write.
export const MAX_PROC_CHILDREN = 256;
const MAX_PROC_SCAN_ENTRIES = 4096;
// Telemetry is refreshed on every state transition and on this interval, so a
// long-running Worker without transitions still reports current memory.
const TELEMETRY_REFRESH_MS = 15 * 1000;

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
  for (const field of ["claudeBinary", "browserBinary"]) {
    if (raw[field] === undefined) continue;
    const value = raw[field];
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value !== value.trim() ||
      !path.isAbsolute(value) ||
      value.length > 4096 ||
      /[\0\r\n]/.test(value)
    ) {
      throw new Error(`${field} must be a non-empty absolute path when provided`);
    }
    config[field] = value;
  }
  if (raw.claudeVersion !== undefined) {
    if (
      typeof raw.claudeVersion !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(raw.claudeVersion.trim())
    ) {
      throw new Error("claudeVersion must be a safe version string when provided");
    }
    config.claudeVersion = raw.claudeVersion.trim();
  }
  config.bundleSha256 = raw.bundleSha256;
  config.port = raw.port;
  config.host = "127.0.0.1";
  return config;
}

export function buildWorkerEnv(config, baseEnv = process.env) {
  const home = baseEnv.HOME || os.homedir();
  const pathEntries = [path.dirname(config.nodePath)];
  if (home) pathEntries.push(path.join(home, ".local", "bin"));
  for (const entry of [
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
  ]) {
    if (!pathEntries.includes(entry)) pathEntries.push(entry);
  }
  const env = {
    HOME: home,
    ...(typeof baseEnv.USER === "string" && baseEnv.USER ? { USER: baseEnv.USER } : {}),
    ...(typeof baseEnv.LOGNAME === "string" && baseEnv.LOGNAME ? { LOGNAME: baseEnv.LOGNAME } : {}),
    PATH: pathEntries.join(path.delimiter),
    LANG: "C.UTF-8",
    AGENT_IN_BOX_WORKER_TOKEN_FILE: config.tokenFile,
    AGENT_IN_BOX_SESSION_ROOT: config.sessionRoot,
    AGENT_IN_BOX_PI_SCRIPT: config.piScriptPath,
    AGENT_IN_BOX_WORKER_HOST: "127.0.0.1",
    AGENT_IN_BOX_WORKER_PORT: String(config.port),
  };
  if (config.piVersion) env.AGENT_IN_BOX_PI_VERSION = config.piVersion;
  if (config.claudeBinary) env.AGENT_IN_BOX_CLAUDE_BINARY = config.claudeBinary;
  if (config.claudeVersion) env.AGENT_IN_BOX_CLAUDE_VERSION = config.claudeVersion;
  if (config.browserBinary) env.AGENT_IN_BOX_BROWSER_BINARY = config.browserBinary;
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

// Parses Linux /proc/meminfo content into host memory totals. Returns null
// when MemTotal or MemAvailable is missing or malformed.
export function parseHostMemInfo(content) {
  let totalKiB = null;
  let availableKiB = null;
  for (const rawLine of String(content).split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("MemTotal:") && !line.startsWith("MemAvailable:")) continue;
    const match = /^(MemTotal|MemAvailable):\s+(\d+)\s+kB$/.exec(line);
    if (!match) return null;
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    if (match[1] === "MemTotal") totalKiB = value;
    else availableKiB = value;
  }
  if (totalKiB === null || availableKiB === null || totalKiB <= 0) return null;
  const totalBytes = totalKiB * 1024;
  const availableBytes = Math.min(availableKiB, totalKiB) * 1024;
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes)) return null;
  return { totalBytes, availableBytes };
}

// Host memory is only reported on Linux; other platforms report null.
export function readHostMemory(options = {}) {
  if (options.meminfoPath === undefined && process.platform !== "linux") return null;
  const meminfoPath = options.meminfoPath ?? "/proc/meminfo";
  try {
    return parseHostMemInfo(readFileSync(meminfoPath, "utf8"));
  } catch {
    return null;
  }
}

function readProcRssBytes(procRoot, pid) {
  try {
    const status = readFileSync(path.join(procRoot, String(pid), "status"), "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    if (!match) return null;
    const rss = Number(match[1]) * 1024;
    return Number.isSafeInteger(rss) && rss >= 0 ? rss : null;
  } catch {
    return null;
  }
}

function readProcParentPid(procRoot, pidEntry) {
  try {
    const stat = readFileSync(path.join(procRoot, pidEntry, "stat"), "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    // Fields after ") " start with state, then ppid.
    const fields = stat
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isSafeInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

// Resident set size of pid plus its direct children, read from /proc. Returns
// null on non-Linux platforms or when the process itself cannot be read.
export function readWorkerRssBytes(pid, options = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (options.procRoot === undefined && process.platform !== "linux") return null;
  const procRoot = options.procRoot ?? "/proc";
  const rootRss = readProcRssBytes(procRoot, pid);
  if (rootRss === null) return null;

  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch {
    return rootRss;
  }
  let total = rootRss;
  let inspected = 0;
  let children = 0;
  for (const entry of entries) {
    if (children >= MAX_PROC_CHILDREN || inspected >= MAX_PROC_SCAN_ENTRIES) break;
    if (!/^\d+$/.test(entry)) continue;
    inspected += 1;
    const childPid = Number(entry);
    if (!Number.isSafeInteger(childPid) || childPid <= 0 || childPid === pid) continue;
    if (readProcParentPid(procRoot, entry) !== pid) continue;
    children += 1;
    const childRss = readProcRssBytes(procRoot, entry);
    if (childRss !== null) total += childRss;
  }
  return Number.isSafeInteger(total) ? total : null;
}

// Collects the nullable telemetry fields written to status.json. Readers are
// injectable so tests can exercise every shape without depending on the host.
export function collectResourceTelemetry(workerPid, options = {}) {
  const readMemory = options.readMemory ?? readHostMemory;
  const readRss = options.readWorkerRssBytes ?? readWorkerRssBytes;

  let memory = null;
  try {
    const raw = readMemory();
    if (
      raw &&
      typeof raw === "object" &&
      Number.isSafeInteger(raw.totalBytes) &&
      Number.isSafeInteger(raw.availableBytes) &&
      raw.totalBytes >= 0 &&
      raw.availableBytes >= 0
    ) {
      memory = { totalBytes: raw.totalBytes, availableBytes: raw.availableBytes };
    }
  } catch {
    memory = null;
  }

  let workerRssBytes = null;
  if (Number.isSafeInteger(workerPid) && workerPid > 0) {
    try {
      const rss = readRss(workerPid);
      if (Number.isSafeInteger(rss) && rss >= 0) workerRssBytes = rss;
    } catch {
      workerRssBytes = null;
    }
  }
  return { memory, workerRssBytes };
}

export function createSupervisorStatus(config, options = {}) {
  return {
    supervisorPid: options.supervisorPid ?? process.pid,
    workerPid: null,
    port: config.port,
    bundleSha256: config.bundleSha256,
    versionDir: config.versionDir,
    state: "starting",
    startedAt: options.startedAt ?? new Date().toISOString(),
    restartCount: 0,
    lastExitCode: null,
    lastError: null,
    memory: null,
    workerRssBytes: null,
  };
}

export function runSupervisor(config) {
  const status = createSupervisorStatus(config);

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
    // Refresh nullable telemetry on every state transition; never throws.
    Object.assign(status, collectResourceTelemetry(status.workerPid));
    writeStatusAtomic(config.statusPath, status);
  };

  // The timer never keeps the process alive on its own.
  const telemetryTimer = setInterval(() => {
    if (stopping) return;
    try {
      writeStatus(status.state);
    } catch {
      // A failed status write is non-fatal; the next transition retries.
    }
  }, TELEMETRY_REFRESH_MS);
  telemetryTimer.unref();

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
    clearInterval(telemetryTimer);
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
