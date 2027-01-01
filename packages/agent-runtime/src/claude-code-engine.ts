import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type WorkerEngine,
  type WorkerEngineEvent,
  type WorkerInlineImage,
  type WorkerInput,
  type WorkerLocalSinkSpec,
  type WorkerModelBrokerSpec,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
  type WorkerTurnContext,
} from "./index";

export const CLAUDE_CODE_ENGINE_VERSION = "2.1.358" as const;
export const CLAUDE_CODE_SESSION_FORMAT_VERSION = "1" as const;

const DIRECT_ONLY_ERROR = "Claude Code 适配器目前只支持直连（云端离线）会话";
const OFFLINE_MCP_SERVER_NAME = "offline";
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_ABORT_TIMEOUT_MS = 5000;
const DEFAULT_INIT_TIMEOUT_MS = 10_000;
/** Eager CLIs emit init on startup; the real CLI 2.1.358 emits it after the first user message. */
const INIT_STARTUP_GRACE_MS = 1500;
const KILL_WAIT_TIMEOUT_MS = 5000;
const RESULT_ERROR_EXCERPT_LIMIT = 200;
const STDERR_ERROR_LIMIT = 300;
const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const WINDOWS_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERNAME",
  "USERDOMAIN",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
];
const POSIX_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
];

export interface ClaudeCodeEngineOptions {
  sessionRoot: string;
  /** Resolved Claude Code executable; defaults to resolveClaudeBinary(process.env). */
  claudeBinary?: string;
  /** Test hook: arguments placed before the generated CLI arguments. */
  argsPrefix?: readonly string[];
  /** Built-in offline stdio MCP server script exposed to the CLI. */
  offlineMcpServerPath?: string;
  /** Node executable used to launch the offline MCP server. */
  nodeBinary?: string;
  /** Extra environment variables merged after the sanitized session environment. */
  env?: NodeJS.ProcessEnv;
  engineVersion?: string;
  sessionVersion?: string;
  /** How long abort waits for the CLI to confirm an interrupted turn before killing it. */
  abortTimeoutMs?: number;
  /** How long a (re)started CLI process may take to emit its init record. */
  initTimeoutMs?: number;
}

interface QueuedInput {
  kind: "steer" | "followUp";
  content: Array<Record<string, unknown>>;
}

interface ActiveCliTurn {
  id: number;
  kind: "prompt" | "steer" | "followUp";
  hostTurn: WorkerTurnContext | null;
}

interface AbortState {
  id: string;
  cliTurnId: number;
  hostTurn: WorkerTurnContext | null;
  done: boolean;
  resolve: () => void;
  finished: Promise<void>;
}

interface ClaudeSession {
  process: ClaudeCodeProcess | null;
  /** Fails the session if a lazily started CLI never emits init after the first message. */
  initWatchdog: NodeJS.Timeout | null;
  /** Whether the current CLI process has already delivered its init record. */
  initialized: boolean;
  /** Timestamp of the first user message written to the current CLI process, if any. */
  initFirstMessageAt: number | null;
  spec: WorkerSessionSpec;
  /** Engine-side session handle id. It never changes, even across restarts. */
  handleId: string;
  /** CLI --session-id; changes whenever the CLI process is restarted. */
  cliSessionId: string;
  workerId: string;
  directory: string;
  homeDirectory: string;
  configDirectory: string;
  tempDirectory: string;
  mcpConfigPath: string;
  settingsPath: string;
  workspacePath: string;
  closing: boolean;
  failed: boolean;
  currentTurn: WorkerTurnContext | null;
  activeCliTurn: ActiveCliTurn | null;
  nextCliTurnId: number;
  /** Held steer/followUp inputs, executed in arrival order as CLI turns of the current host turn. */
  held: QueuedInput[];
  abortState: AbortState | null;
  restarting: Promise<void> | null;
  /** Detached process kill still in flight; cleanupSession awaits it. */
  killInFlight: Promise<void> | null;
  toolNames: Map<string, string>;
  textBuffer: string;
  lastAssistantText: string;
  listeners: Set<(event: WorkerEngineEvent) => void>;
}

interface ClaudeSessionManifest {
  format: "agent-in-box.claude-code-session";
  version: 1;
  workerId: string;
  sessionId: string;
  engineType: "claude-code";
  engineVersion: string;
  sessionVersion: string;
  workspacePath: string;
  createdAt: string;
}

type ClaudeProcessEvent =
  | { kind: "record"; record: Record<string, unknown> }
  | { kind: "protocol_error"; message: string }
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; expected: boolean }
  | { kind: "error"; message: string };

interface ClaudeProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface InitWaitResult {
  record: Record<string, unknown> | null;
  replay: ClaudeProcessEvent[];
  detach: () => void;
}

/**
 * Claude Code print-mode subprocess speaking newline-delimited JSON on stdin
 * and stdout. Unlike Pi's RPC protocol this stream is push-based: every
 * assistant/user/system/result record is mapped to WorkerEngineEvent.
 */
class ClaudeCodeProcess {
  private child: ChildProcess | null = null;
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
  private readonly listeners = new Set<(event: ClaudeProcessEvent) => void>();
  private closing = false;
  private exited = false;
  private stderrBuffer = "";
  private stderrTailValue: string[] = [];

  constructor(private readonly options: ClaudeProcessOptions) {}

  get stderrTail(): readonly string[] {
    return this.stderrTailValue;
  }

  get hasExited(): boolean {
    return this.exited;
  }

  async start(): Promise<void> {
    if (this.child) throw new Error("Claude Code process already started");
    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        child.off("error", onError);
        resolve();
      };
      const onError = (error: Error): void => {
        child.off("spawn", onSpawn);
        reject(error);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    child.on("error", (error) => {
      this.emit({ kind: "error", message: error.message });
    });
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.emit({ kind: "exit", code, signal, expected: this.closing });
    });
    child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));
  }

  onEvent(listener: (event: ClaudeProcessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ClaudeProcessEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuffer += this.decoder.write(chunk);
    while (true) {
      const index = this.stderrBuffer.indexOf("\n");
      if (index < 0) break;
      const line = this.stderrBuffer.slice(0, index).trim();
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
      if (!line) continue;
      this.stderrTailValue.push(line.slice(0, 500));
      if (this.stderrTailValue.length > 10) this.stderrTailValue.shift();
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_BUFFER_BYTES) {
      const message = "Claude Code 输出超过最大单行长度";
      this.emit({ kind: "protocol_error", message });
      this.buffer = "";
      this.kill("SIGKILL");
      return;
    }
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      this.emit({ kind: "record", record: parsed });
    }
  }

  async writeLine(record: Record<string, unknown>): Promise<void> {
    const child = this.child;
    if (
      !child ||
      this.exited ||
      !child.stdin ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      throw new Error("Claude Code 会话已关闭，无法发送消息");
    }
    const line = `${JSON.stringify(record)}\n`;
    await new Promise<void>((resolve, reject) => {
      child.stdin!.write(line, (error) => (error ? reject(error) : resolve()));
    });
  }

  kill(signal: "SIGTERM" | "SIGKILL"): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const fallback = (): void => {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    if (process.platform === "win32") {
      const taskkill = resolveWindowsTaskkill();
      if (!child.pid || !taskkill) {
        fallback();
        return;
      }
      const killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", fallback);
      killer.on("close", (code) => {
        if (code !== 0) fallback();
      });
      return;
    }
    if (child.pid) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fall back to the direct child below.
      }
    }
    fallback();
  }

  /**
   * Kills the whole process tree and waits for the direct child to exit. A
   * timeout returns silently instead of throwing: callers treat the stop as
   * best effort and never claim a confirmed CLI shutdown.
   */
  async killTreeAndWait(timeoutMs: number): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });
    this.kill("SIGKILL");
    await Promise.race([exited, delay(timeoutMs)]);
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.closing = true;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });
    const stillRunning = (): boolean => child.exitCode === null && child.signalCode === null;
    child.stdin?.end();
    await Promise.race([exited, delay(3000)]);
    let sentTerm = false;
    if (stillRunning()) {
      sentTerm = true;
      this.kill("SIGTERM");
      await Promise.race([exited, delay(3000)]);
    }
    if (stillRunning()) {
      if (sentTerm) await Promise.race([exited, delay(1000)]);
    }
    if (stillRunning()) {
      this.kill("SIGKILL");
      await Promise.race([exited, delay(2000)]);
    }
    if (stillRunning()) throw new Error("Claude Code 进程在 SIGKILL 后仍未退出");
    this.child = null;
  }
}

/**
 * Claude Code backed Worker engine. Only direct (cloud-offline) sessions are
 * supported: the CLI talks to a loopback model proxy with a session token, runs
 * its native tools inside the dedicated system user, and reports completion or
 * decisions through the local offline stdio MCP bridge.
 */
export class ClaudeCodeEngine implements WorkerEngine {
  readonly type = "claude-code";
  readonly engineVersion: string;
  readonly sessionVersion: string;
  private readonly sessions = new Map<string, ClaudeSession>();
  private readonly abortTimeoutMs: number;
  private readonly initTimeoutMs: number;

  constructor(private readonly options: ClaudeCodeEngineOptions) {
    this.engineVersion = options.engineVersion ?? CLAUDE_CODE_ENGINE_VERSION;
    this.sessionVersion = options.sessionVersion ?? CLAUDE_CODE_SESSION_FORMAT_VERSION;
    this.abortTimeoutMs = positiveDuration(options.abortTimeoutMs, DEFAULT_ABORT_TIMEOUT_MS);
    this.initTimeoutMs = positiveDuration(options.initTimeoutMs, DEFAULT_INIT_TIMEOUT_MS);
  }

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.assertCompatible(spec);
    const session = await this.prepareSession(spec, null);
    try {
      await this.launchProcess(session, null);
      return this.registerSession(session, false);
    } catch (error) {
      await this.abortLaunch(session);
      await rm(session.mcpConfigPath, { force: true }).catch(() => undefined);
      await rm(session.settingsPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private assertCompatible(spec: WorkerSessionSpec): void {
    if (spec.engineType !== this.type) {
      throw new Error(`Unsupported Worker engine: ${spec.engineType}`);
    }
    if (spec.engineVersion && spec.engineVersion !== this.engineVersion) {
      throw new Error(
        `Incompatible Claude Code engine version ${spec.engineVersion}; required ${this.engineVersion}`,
      );
    }
    if (spec.sessionVersion && spec.sessionVersion !== this.sessionVersion) {
      throw new Error(
        `Incompatible Claude Code session format ${spec.sessionVersion}; required ${this.sessionVersion}`,
      );
    }
    this.assertDirectSession(spec);
  }

  private assertDirectSession(spec: WorkerSessionSpec): void {
    if (
      !spec.offline ||
      !spec.localSink ||
      !spec.modelBroker ||
      spec.computerUse ||
      spec.workspaceBroker ||
      spec.pluginDevelopment
    ) {
      throw new Error(DIRECT_ONLY_ERROR);
    }
    const broker = spec.modelBroker;
    if (broker.api !== "anthropic-messages") {
      throw new Error("Claude Code 适配器只支持 Anthropic Messages 协议的模型代理");
    }
    let brokerUrl: URL;
    try {
      brokerUrl = new URL(broker.baseUrl);
    } catch {
      throw new Error("Claude Code 适配器的模型代理地址无效");
    }
    const brokerHost = normalizeHost(brokerUrl.hostname);
    if (
      (brokerUrl.protocol !== "http:" && brokerUrl.protocol !== "https:") ||
      !LOOPBACK_HOSTS.has(brokerHost) ||
      brokerUrl.username ||
      brokerUrl.password
    ) {
      throw new Error("Claude Code 适配器的模型代理必须使用本机回环地址");
    }
    if (
      !broker.token ||
      broker.token.length > 4096 ||
      !broker.model ||
      broker.model.length > 200 ||
      !broker.provider
    ) {
      throw new Error("Claude Code 会话的模型代理配置无效");
    }
    const sink = spec.localSink;
    // The local sink token is this session's RPC bearer token. Like the
    // offline Pi engine it is exposed to the CLI process (env and MCP config)
    // for the lifetime of the session and is never journaled or logged.
    let sinkUrl: URL;
    try {
      sinkUrl = new URL(sink.baseUrl);
    } catch {
      throw new Error("Claude Code 会话的本地离线 sink 配置无效");
    }
    const sinkHost = normalizeHost(sinkUrl.hostname);
    if (
      (sinkUrl.protocol !== "http:" && sinkUrl.protocol !== "https:") ||
      !LOOPBACK_HOSTS.has(sinkHost) ||
      sinkUrl.username ||
      sinkUrl.password ||
      !sink.token
    ) {
      throw new Error("Claude Code 会话的本地离线 sink 配置无效");
    }
    assertSafeId(spec.workerId, "workerId");
    if (!path.isAbsolute(spec.workspacePath)) {
      throw new Error("Claude Code 会话工作目录必须是绝对路径");
    }
  }

  private async prepareSession(
    spec: WorkerSessionSpec,
    resumeRef: string | null,
  ): Promise<ClaudeSession> {
    const workerId = spec.workerId;
    const directory = path.join(this.options.sessionRoot, workerId);
    const homeDirectory = path.join(directory, "home");
    const configDirectory = path.join(directory, "claude");
    const tempDirectory = path.join(directory, "tmp");
    const mcpConfigPath = path.join(directory, "mcp-offline.json");
    const settingsPath = path.join(directory, "claude-offline-settings.json");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await mkdir(homeDirectory, { recursive: true, mode: 0o700 });
    await mkdir(configDirectory, { recursive: true, mode: 0o700 });
    await mkdir(tempDirectory, { recursive: true, mode: 0o700 });

    let cliSessionId: string;
    if (resumeRef) {
      if (!UUID_PATTERN.test(resumeRef)) {
        throw new Error("Claude Code 会话归档引用无效");
      }
      const manifest = await this.readManifest(path.join(directory, "session.json"));
      if (
        !manifest ||
        manifest.workerId !== workerId ||
        manifest.sessionId !== resumeRef ||
        manifest.engineType !== this.type
      ) {
        throw new Error("Claude Code 会话归档不存在或不可恢复");
      }
      if (
        manifest.engineVersion !== this.engineVersion ||
        manifest.sessionVersion !== this.sessionVersion
      ) {
        throw new Error("Claude Code 会话归档版本不兼容");
      }
      const transcript = await findTranscriptFile(configDirectory, resumeRef);
      if (!transcript) throw new Error("Claude Code 会话归档不存在或不可恢复");
      cliSessionId = resumeRef;
    } else {
      cliSessionId = randomUUID();
    }

    return {
      process: null,
      initWatchdog: null,
      initialized: false,
      initFirstMessageAt: null,
      spec,
      handleId: cliSessionId,
      cliSessionId,
      workerId,
      directory,
      homeDirectory,
      configDirectory,
      tempDirectory,
      mcpConfigPath,
      settingsPath,
      workspacePath: spec.workspacePath,
      closing: false,
      failed: false,
      currentTurn: null,
      activeCliTurn: null,
      nextCliTurnId: 0,
      held: [],
      abortState: null,
      restarting: null,
      killInFlight: null,
      toolNames: new Map(),
      textBuffer: "",
      lastAssistantText: "",
      listeners: new Set(),
    };
  }

  private resolveBinaryOrThrow(): string {
    const configured = envValue(process.env, "AGENT_IN_BOX_CLAUDE_BINARY")?.trim();
    const binary = this.options.claudeBinary ?? resolveClaudeBinary(process.env);
    if (!binary) {
      if (configured) {
        throw new Error(`AGENT_IN_BOX_CLAUDE_BINARY 必须是存在文件的绝对路径：${configured}`);
      }
      throw new Error(
        "未找到 Claude Code 可执行文件；请安装 Claude Code 或设置 AGENT_IN_BOX_CLAUDE_BINARY",
      );
    }
    if (!path.isAbsolute(binary) || !isRegularFile(binary)) {
      throw new Error(`Claude Code 可执行文件无效：${binary} 必须是存在文件的绝对路径`);
    }
    return binary;
  }

  private async launchProcess(session: ClaudeSession, resumeRef: string | null): Promise<void> {
    const spec = session.spec;
    const broker = spec.modelBroker as WorkerModelBrokerSpec;
    const sink = spec.localSink as WorkerLocalSinkSpec;
    const binary = this.resolveBinaryOrThrow();
    const mcpServerPath =
      this.options.offlineMcpServerPath ??
      path.join(__dirname, "..", "extensions", "offline-mcp-server.js");
    if (!isRegularFile(mcpServerPath)) {
      throw new Error(`缺少离线 MCP 服务脚本：${mcpServerPath}`);
    }
    // Permission enforcement depends on the PreToolUse hook running through the
    // same offline bridge script. If Node or the script is unusable we refuse
    // to start rather than falling back to an unprotected/bypassed session.
    const nodeBinary = this.options.nodeBinary ?? process.execPath;
    if (!nodeBinary || !path.isAbsolute(nodeBinary) || !isRegularFile(nodeBinary)) {
      throw new Error(
        `Claude Code 权限防线不可用：Node 可执行文件无效（${nodeBinary}），拒绝无保护启动`,
      );
    }
    await writeJsonPrivate(session.mcpConfigPath, {
      mcpServers: {
        [OFFLINE_MCP_SERVER_NAME]: {
          command: nodeBinary,
          args: [mcpServerPath],
          env: {
            AGENT_IN_BOX_LOCAL_SINK_URL: sink.baseUrl,
            AGENT_IN_BOX_LOCAL_SINK_TOKEN: sink.token,
            AGENT_IN_BOX_WORKER_ID: session.workerId,
          },
        },
      },
    });
    await writeJsonPrivate(session.settingsPath, {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: `${quoteHookArg(nodeBinary)} --no-warnings ${quoteHookArg(mcpServerPath)} --permission-hook`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    });

    const args = [
      ...(this.options.argsPrefix ?? []),
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--strict-mcp-config",
      "--mcp-config",
      session.mcpConfigPath,
      "--system-prompt",
      spec.systemPrompt,
      "--model",
      broker.model,
      ...(resumeRef ? ["--resume", resumeRef] : ["--session-id", session.cliSessionId]),
      "--permission-mode",
      "manual",
      "--permission-prompts",
      "none",
      "--setting-sources",
      "",
      "--settings",
      session.settingsPath,
    ];
    const env = buildClaudeEnvironment({
      baseEnv: process.env,
      ...(this.options.env ? { extraEnv: this.options.env } : {}),
      homeDirectory: session.homeDirectory,
      configDirectory: session.configDirectory,
      tempDirectory: session.tempDirectory,
      broker,
      sink,
      workerId: session.workerId,
    });
    const proc = new ClaudeCodeProcess({
      command: binary,
      args,
      cwd: session.workspacePath,
      env,
    });
    let init: InitWaitResult | null = null;
    try {
      await proc.start();
      init = await waitForInitRecord(proc, Math.min(this.initTimeoutMs, INIT_STARTUP_GRACE_MS));
      if (init.record) {
        const validation = validateInitRecord(init.record, session.cliSessionId);
        if (validation) throw new Error(validation);
      }
      this.resetProcessState(session);
      session.initialized = init.record !== null;
      session.process = proc;
      init.detach();
      proc.onEvent((event) => this.handleProcessEvent(session, proc, event));
      // Lazy CLI processes emit init on their first user message, which may be
      // minutes after startSession returns. The watchdog only starts when that
      // first user message is written, never at process launch.
      for (const event of init.replay) this.handleProcessEvent(session, proc, event);
      await this.writeManifest(session);
    } catch (error) {
      if (init) init.detach();
      if (session.process === proc) session.process = null;
      await proc.killTreeAndWait(this.abortTimeoutMs).catch(() => undefined);
      throw error;
    }
  }

  private armInitWatchdog(session: ClaudeSession, process: ClaudeCodeProcess): void {
    this.clearInitWatchdog(session);
    session.initWatchdog = setTimeout(() => {
      session.initWatchdog = null;
      if (session.process !== process || session.initialized || session.closing) return;
      this.failActiveSession(session, `等待 Claude Code 初始化超时（${this.initTimeoutMs}ms）`);
      session.process = null;
      void process.killTreeAndWait(this.abortTimeoutMs).catch(() => undefined);
    }, this.initTimeoutMs);
  }

  /**
   * Arms the init timeout on the first user message written to this process.
   * Later steer/follow-up messages reuse the same deadline. Returns true only
   * when this call started the timer, so a failed write can undo just its own arm.
   */
  private trackFirstUserMessage(session: ClaudeSession, process: ClaudeCodeProcess): boolean {
    if (session.initialized || session.closing || session.failed) return false;
    if (session.initFirstMessageAt !== null) return false;
    session.initFirstMessageAt = Date.now();
    this.armInitWatchdog(session, process);
    return true;
  }

  private cancelUnsentFirstMessage(
    session: ClaudeSession,
    process: ClaudeCodeProcess,
    startedWatchdog: boolean,
  ): void {
    if (!startedWatchdog) return;
    if (session.process !== process || session.initialized) return;
    session.initFirstMessageAt = null;
    this.clearInitWatchdog(session);
  }

  private clearInitWatchdog(session: ClaudeSession): void {
    if (!session.initWatchdog) return;
    clearTimeout(session.initWatchdog);
    session.initWatchdog = null;
  }

  private resetProcessState(session: ClaudeSession): void {
    this.clearInitWatchdog(session);
    session.initialized = false;
    session.initFirstMessageAt = null;
    session.toolNames = new Map();
    session.textBuffer = "";
    session.activeCliTurn = null;
    session.abortState = null;
  }

  private async abortLaunch(session: ClaudeSession): Promise<void> {
    const proc = session.process;
    session.process = null;
    if (proc) {
      await proc.killTreeAndWait(this.abortTimeoutMs).catch(() => undefined);
    }
  }

  /** Lazily rebuilds a killed CLI process with a fresh CLI session id. */
  private async ensureProcess(session: ClaudeSession): Promise<void> {
    if (session.failed) throw new Error("Claude Code 会话已失败");
    if (session.process && !session.process.hasExited) return;
    if (session.restarting) {
      await session.restarting;
      return;
    }
    const previous = session.process;
    session.process = null;
    const restart = (async () => {
      try {
        if (previous) await previous.killTreeAndWait(this.abortTimeoutMs).catch(() => undefined);
        // The killed CLI session may contain dangling tool_use blocks, so the
        // replacement process always uses a brand-new CLI session id and never
        // --resume the old one.
        session.cliSessionId = randomUUID();
        this.resetProcessState(session);
        await this.launchProcess(session, null);
      } catch (error) {
        session.failed = true;
        session.process = null;
        const message = redactSecrets(errorMessage(error));
        const turn = session.currentTurn ?? undefined;
        this.emit(session, {
          type: "session_failed",
          message,
          ...(turn ? { turn } : {}),
        });
        throw error;
      } finally {
        session.restarting = null;
      }
    })();
    session.restarting = restart;
    await restart;
  }

  private async writeManifest(session: ClaudeSession): Promise<void> {
    const manifest: ClaudeSessionManifest = {
      format: "agent-in-box.claude-code-session",
      version: 1,
      workerId: session.workerId,
      sessionId: session.cliSessionId,
      engineType: "claude-code",
      engineVersion: this.engineVersion,
      sessionVersion: this.sessionVersion,
      workspacePath: session.workspacePath,
      createdAt: new Date().toISOString(),
    };
    await writeJsonPrivate(path.join(session.directory, "session.json"), manifest);
  }

  private async readManifest(file: string): Promise<ClaudeSessionManifest | null> {
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(content) as unknown;
      if (
        !isRecord(parsed) ||
        parsed.format !== "agent-in-box.claude-code-session" ||
        parsed.version !== 1
      ) {
        return null;
      }
      return parsed as unknown as ClaudeSessionManifest;
    } catch {
      return null;
    }
  }

  private registerSession(session: ClaudeSession, replace: boolean): WorkerSessionHandle {
    const existing = this.sessions.get(session.handleId);
    if (existing && !replace) {
      throw new Error(`Claude Code session already registered: ${session.handleId}`);
    }
    if (existing) {
      existing.closing = true;
      this.clearInitWatchdog(existing);
      const oldProcess = existing.process;
      existing.process = null;
      if (oldProcess) void oldProcess.close().catch(() => undefined);
    }
    this.sessions.set(session.handleId, session);
    return {
      sessionId: session.handleId,
      archiveRef: session.cliSessionId,
      engineVersion: this.engineVersion,
      sessionVersion: this.sessionVersion,
    };
  }

  private getSession(sessionId: string): ClaudeSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown Claude Code Worker session: ${sessionId}`);
    return session;
  }

  private emit(session: ClaudeSession, event: WorkerEngineEvent): void {
    for (const listener of [...session.listeners]) listener(event);
  }

  private handleProcessEvent(
    session: ClaudeSession,
    process: ClaudeCodeProcess,
    event: ClaudeProcessEvent,
  ): void {
    // Events from a detached (killed or replaced) process must never reach the
    // host as session_ended/session_failed.
    if (session.process !== process) return;
    if (event.kind === "record") {
      if (isInitRecord(event.record)) {
        session.initialized = true;
        this.clearInitWatchdog(session);
      }
      const type = typeof event.record.type === "string" ? event.record.type : "";
      if (type === "control_request" && isRecord(event.record.request)) {
        if (
          event.record.request.subtype === "can_use_tool" &&
          typeof event.record.request_id === "string"
        ) {
          // Defense in depth: --permission-prompts none should prevent any
          // interactive prompt, but if one ever arrives, deny it explicitly
          // instead of auto-approving or leaving the CLI hanging.
          void process
            .writeLine({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: event.record.request_id,
                response: {
                  behavior: "deny",
                  message: "Claude Code 权限请求未获离线权限防线显式放行，已拒绝。",
                },
              },
            })
            .catch(() => undefined);
        }
        return;
      }
      if (type === "result") {
        this.handleResultRecord(session, event.record);
        return;
      }
      const turn = session.activeCliTurn?.hostTurn ?? undefined;
      const mapped = this.mapRecord(session, event.record);
      if (mapped.some((item) => item.type === "session_failed")) {
        const permissionModeViolation = mapped.some(
          (item) => item.type === "session_failed" && item.message.includes("权限模式"),
        );
        session.failed = true;
        session.activeCliTurn = null;
        session.currentTurn = null;
        session.held = [];
        if (permissionModeViolation) {
          // Never let a CLI that reports an unprotected permission mode keep
          // running tools after reporting session_failed.
          this.clearInitWatchdog(session);
          session.process = null;
          for (const item of mapped) {
            this.emit(session, item.turn || !turn ? item : { ...item, turn });
          }
          session.killInFlight = process
            .killTreeAndWait(this.abortTimeoutMs)
            .catch(() => undefined);
          return;
        }
      }
      for (const item of mapped) {
        const withTurn = item.turn || !turn ? item : { ...item, turn };
        this.emit(session, withTurn);
      }
      return;
    }
    if (event.kind === "protocol_error" || event.kind === "error") {
      this.clearInitWatchdog(session);
      if (session.abortState) return;
      const turn = session.activeCliTurn?.hostTurn ?? undefined;
      session.failed = true;
      session.activeCliTurn = null;
      session.currentTurn = null;
      session.held = [];
      this.emit(session, {
        type: "session_failed",
        message: redactSecrets(event.message),
        ...(turn ? { turn } : {}),
      });
      return;
    }
    this.clearInitWatchdog(session);
    if (session.abortState) {
      this.completeAbortOnProcessEnd(session, process);
      return;
    }
    const turn = session.activeCliTurn?.hostTurn ?? undefined;
    session.activeCliTurn = null;
    session.currentTurn = null;
    session.held = [];
    if (event.expected || session.closing) {
      this.emit(session, {
        type: "session_ended",
        reason: "completed",
        ...(turn ? { turn } : {}),
      });
      return;
    }
    if (!session.failed) {
      session.failed = true;
      const detail = redactSecrets(process.stderrTail.slice(-3).join(" | ")).slice(
        0,
        STDERR_ERROR_LIMIT,
      );
      this.emit(session, {
        type: "session_failed",
        message: `Claude Code 进程意外退出（code=${String(event.code)}, signal=${String(event.signal)}${detail ? `：${detail}` : ""}）`,
        ...(turn ? { turn } : {}),
      });
    }
    this.emit(session, {
      type: "session_ended",
      reason: "failed",
      ...(turn ? { turn } : {}),
    });
  }

  private completeAbortOnProcessEnd(session: ClaudeSession, process: ClaudeCodeProcess): boolean {
    const abort = session.abortState;
    if (!abort || abort.done) return false;
    this.clearInitWatchdog(session);
    if (session.process === process) session.process = null;
    session.abortState = null;
    session.activeCliTurn = null;
    session.currentTurn = null;
    session.held = [];
    const turn = abort.hostTurn;
    this.emit(session, { type: "turn_finished", ...(turn ? { turn } : {}) });
    abort.done = true;
    abort.resolve();
    return true;
  }

  private handleResultRecord(session: ClaudeSession, record: Record<string, unknown>): void {
    if (typeof record.result === "string" && record.result.trim()) {
      session.lastAssistantText = record.result.slice(0, 4000);
    } else if (session.textBuffer.trim()) {
      session.lastAssistantText = session.textBuffer.trim().slice(0, 2000);
    }
    session.textBuffer = "";
    const cliTurn = session.activeCliTurn;
    const denialEvents = mapPermissionDenials(record);
    if (!cliTurn) {
      if (record.is_error === true) {
        session.failed = true;
        this.emit(session, { type: "session_failed", message: claudeResultError(record) });
      }
      return;
    }
    const hostTurn = cliTurn.hostTurn;
    const withTurn = (event: WorkerEngineEvent): WorkerEngineEvent =>
      hostTurn && !event.turn ? { ...event, turn: hostTurn } : event;
    const abort = session.abortState;
    if (abort && !abort.done && abort.cliTurnId === cliTurn.id) {
      // The aborted turn always ends with exactly one turn_finished, from the
      // CLI result or from the kill path. Its error result is not a failure.
      session.abortState = null;
      session.activeCliTurn = null;
      session.currentTurn = null;
      session.held = [];
      for (const item of denialEvents) this.emit(session, withTurn(item));
      this.emit(session, { type: "turn_finished", ...(hostTurn ? { turn: hostTurn } : {}) });
      abort.done = true;
      abort.resolve();
      return;
    }
    if (record.is_error === true) {
      session.failed = true;
      session.activeCliTurn = null;
      session.currentTurn = null;
      session.held = [];
      for (const item of denialEvents) this.emit(session, withTurn(item));
      this.emit(session, {
        type: "session_failed",
        message: claudeResultError(record),
        ...(hostTurn ? { turn: hostTurn } : {}),
      });
      return;
    }
    if (hostTurn) {
      // Steer and follow-up inputs both run as additional CLI turns of the same
      // host turn, in arrival order. Only the last result ends the host turn.
      const next = session.held.shift();
      if (next) {
        const nextTurn: ActiveCliTurn = {
          id: ++session.nextCliTurnId,
          kind: next.kind,
          hostTurn,
        };
        session.activeCliTurn = nextTurn;
        session.currentTurn = hostTurn;
        for (const item of denialEvents) this.emit(session, withTurn(item));
        this.writeHeldTurn(session, next, nextTurn);
        return;
      }
      session.currentTurn = null;
      session.activeCliTurn = null;
      for (const item of denialEvents) this.emit(session, withTurn(item));
      this.emit(session, { type: "turn_finished", turn: hostTurn });
      return;
    }
    // A host prompt without a turn identity ends with one turnless turn_finished.
    session.activeCliTurn = null;
    session.currentTurn = null;
    for (const item of denialEvents) this.emit(session, item);
    this.emit(session, { type: "turn_finished" });
  }

  private writeHeldTurn(session: ClaudeSession, queued: QueuedInput, cliTurn: ActiveCliTurn): void {
    const process = session.process;
    if (!process) {
      this.failActiveSession(session, "Claude Code 进程不可用");
      return;
    }
    const startedWatchdog = this.trackFirstUserMessage(session, process);
    void process
      .writeLine({ type: "user", message: { role: "user", content: queued.content } })
      .catch((error: unknown) => {
        if (session.process !== process) return;
        if (session.activeCliTurn?.id !== cliTurn.id) return;
        this.cancelUnsentFirstMessage(session, process, startedWatchdog);
        this.failActiveSession(session, `无法向 Claude Code 发送消息：${errorMessage(error)}`);
      });
  }

  private failActiveSession(session: ClaudeSession, message: string): void {
    this.clearInitWatchdog(session);
    const turn = session.activeCliTurn?.hostTurn ?? session.currentTurn ?? undefined;
    session.failed = true;
    session.activeCliTurn = null;
    session.currentTurn = null;
    session.held = [];
    this.emit(session, {
      type: "session_failed",
      message: redactSecrets(message),
      ...(turn ? { turn } : {}),
    });
  }

  private mapRecord(session: ClaudeSession, record: Record<string, unknown>): WorkerEngineEvent[] {
    const type = typeof record.type === "string" ? record.type : "";
    if (type === "stream_event") {
      const streamEvent = record.event;
      if (!isRecord(streamEvent) || streamEvent.type !== "content_block_delta") return [];
      const delta = streamEvent.delta;
      if (
        !isRecord(delta) ||
        delta.type !== "text_delta" ||
        typeof delta.text !== "string" ||
        delta.text.length === 0
      ) {
        return [];
      }
      session.textBuffer = `${session.textBuffer}${delta.text}`.slice(-100_000);
      return [{ type: "text_delta", delta: delta.text }];
    }
    if (type === "assistant") {
      const message = record.message;
      if (!isRecord(message) || !Array.isArray(message.content)) return [];
      const events: WorkerEngineEvent[] = [];
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "tool_use") continue;
        const toolName = typeof block.name === "string" && block.name ? block.name : "tool";
        const id = typeof block.id === "string" ? block.id : "";
        if (id) {
          if (session.toolNames.has(id)) continue;
          session.toolNames.set(id, toolName);
        }
        events.push({ type: "tool_started", toolName, input: block.input ?? {} });
      }
      return events;
    }
    if (type === "user") {
      const message = record.message;
      if (!isRecord(message) || !Array.isArray(message.content)) return [];
      const events: WorkerEngineEvent[] = [];
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const toolName = (toolUseId && session.toolNames.get(toolUseId)) || "tool";
        if (toolUseId) session.toolNames.delete(toolUseId);
        events.push({
          type: "tool_finished",
          toolName,
          output: block.content,
          isError: block.is_error === true,
        });
      }
      return events;
    }
    if (type === "system") {
      if (record.subtype === "init") {
        const error = validateInitRecord(record, session.cliSessionId);
        if (error) {
          session.failed = true;
          return [{ type: "session_failed", message: redactSecrets(error) }];
        }
      }
      return [];
    }
    return [];
  }

  private async buildUserContent(input: WorkerInput): Promise<Array<Record<string, unknown>>> {
    const blocks: Array<Record<string, unknown>> = [];
    if (typeof input.text === "string" && input.text.length > 0) {
      blocks.push({ type: "text", text: input.text });
    }
    for (const attachment of input.attachments ?? []) {
      if (typeof attachment !== "string" || !path.isAbsolute(attachment)) {
        throw new Error("Worker 图片附件必须是目标机内的绝对路径");
      }
      const mimeType = IMAGE_MIME_TYPES[path.extname(attachment).toLowerCase()];
      if (!mimeType) throw new Error(`不支持的 Worker 图片附件：${attachment}`);
      const data = await readFile(attachment);
      if (data.byteLength > 20 * 1024 * 1024) {
        throw new Error(`Worker 图片附件超过 20 MiB：${attachment}`);
      }
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: mimeType, data: data.toString("base64") },
      });
    }
    for (const image of input.images ?? []) {
      validateInlineImage(image);
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: image.mimeType, data: image.data },
      });
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: input.text });
    return blocks;
  }

  async prompt(sessionId: string, input: WorkerInput): Promise<void> {
    const session = this.getSession(sessionId);
    if (session.failed) throw new Error("Claude Code 会话已失败");
    if (this.hasActiveWork(session)) {
      throw new Error("The previous Worker turn has not finished");
    }
    const content = await this.buildUserContent(input);
    if (session.failed) throw new Error("Claude Code 会话已失败");
    if (this.hasActiveWork(session)) {
      throw new Error("The previous Worker turn has not finished");
    }
    await this.ensureProcess(session);
    if (this.hasActiveWork(session)) {
      throw new Error("The previous Worker turn has not finished");
    }
    const process = session.process;
    if (!process) throw new Error("Claude Code 进程不可用");
    const hostTurn = input.turn ?? null;
    const cliTurn: ActiveCliTurn = {
      id: ++session.nextCliTurnId,
      kind: "prompt",
      hostTurn,
    };
    session.currentTurn = hostTurn;
    session.activeCliTurn = cliTurn;
    const startedWatchdog = this.trackFirstUserMessage(session, process);
    try {
      await process.writeLine({
        type: "user",
        message: { role: "user", content },
      });
    } catch (error) {
      this.cancelUnsentFirstMessage(session, process, startedWatchdog);
      if (session.activeCliTurn?.id === cliTurn.id) session.activeCliTurn = null;
      session.currentTurn = null;
      throw error;
    }
  }

  private hasActiveWork(session: ClaudeSession): boolean {
    return (
      session.currentTurn !== null || session.activeCliTurn !== null || session.held.length > 0
    );
  }

  async steer(sessionId: string, input: WorkerInput): Promise<"queued" | "handled"> {
    return this.enqueueMessage(sessionId, input, "steer");
  }

  async followUp(sessionId: string, input: WorkerInput): Promise<"queued" | "handled"> {
    return this.enqueueMessage(sessionId, input, "followUp");
  }

  private async enqueueMessage(
    sessionId: string,
    input: WorkerInput,
    kind: "steer" | "followUp",
  ): Promise<"queued" | "handled"> {
    const session = this.getSession(sessionId);
    const label = kind === "steer" ? "steer 指令" : "follow-up 消息";
    const idleError = (): Error => new Error(`当前没有进行中的 Worker 回合，无法接受 ${label}`);
    const abortingError = (): Error => new Error(`Claude Code 回合正在中止，无法接受 ${label}`);
    if (session.failed) throw new Error("Claude Code 会话已失败");
    if (!session.currentTurn) throw idleError();
    if (session.abortState) throw abortingError();
    assertExpectedTurn(session.currentTurn, input.turn);
    const content = await this.buildUserContent(input);
    if (session.failed) throw new Error("Claude Code 会话已失败");
    if (!session.currentTurn) throw idleError();
    if (session.abortState) throw abortingError();
    assertExpectedTurn(session.currentTurn, input.turn);
    session.held.push({ kind, content });
    return "queued";
  }

  async abort(sessionId: string, expectedTurn?: WorkerTurnContext): Promise<void> {
    const session = this.getSession(sessionId);
    const activeAbort = session.abortState;
    if (activeAbort) {
      if (
        expectedTurn &&
        (!activeAbort.hostTurn || !sameTurn(activeAbort.hostTurn, expectedTurn))
      ) {
        throw new Error("Worker turn identity does not match the active execution");
      }
      session.held = [];
      await activeAbort.finished;
      return;
    }
    assertExpectedTurn(session.currentTurn, expectedTurn);
    session.held = [];
    if (session.failed) return;
    const process = session.process;
    const cliTurn = session.activeCliTurn;
    if (!process || process.hasExited || !cliTurn) return;
    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const abort: AbortState = {
      id: randomUUID(),
      cliTurnId: cliTurn.id,
      hostTurn: cliTurn.hostTurn,
      done: false,
      resolve: resolveFinished,
      finished,
    };
    session.abortState = abort;
    try {
      await process.writeLine({
        type: "control_request",
        request_id: `interrupt-${abort.id}`,
        request: { subtype: "interrupt" },
      });
    } catch {
      if (session.abortState === abort && !abort.done) {
        await this.abortByKill(session, process, abort);
      }
      return;
    }
    const timedOut = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(true), this.abortTimeoutMs);
      void finished.then(() => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (timedOut && session.abortState === abort && !abort.done) {
      await this.abortByKill(session, process, abort);
    }
  }

  private async abortByKill(
    session: ClaudeSession,
    process: ClaudeCodeProcess,
    abort: AbortState,
  ): Promise<void> {
    if (abort.done) return;
    this.clearInitWatchdog(session);
    // Detach the process before killing it so late records or the exit event
    // are ignored and never surface as session_failed/session_ended.
    if (session.process === process) session.process = null;
    session.activeCliTurn = null;
    session.currentTurn = null;
    session.held = [];
    try {
      await process.killTreeAndWait(this.abortTimeoutMs);
    } catch {
      // Best effort: abort must resolve once the stop was requested.
    }
    if (session.abortState === abort) session.abortState = null;
    const turn = abort.hostTurn;
    this.emit(session, { type: "turn_finished", ...(turn ? { turn } : {}) });
    if (!abort.done) {
      abort.done = true;
      abort.resolve();
    }
  }

  private async cleanupSession(session: ClaudeSession): Promise<void> {
    this.clearInitWatchdog(session);
    const abort = session.abortState;
    if (abort && !abort.done) {
      abort.done = true;
      abort.resolve();
    }
    session.abortState = null;
    session.held = [];
    const process = session.process;
    try {
      if (process) await process.close();
    } finally {
      try {
        if (process) await process.killTreeAndWait(KILL_WAIT_TIMEOUT_MS);
      } catch {
        // Best effort: the MCP config must still be removed below.
      }
      session.process = null;
      await rm(session.mcpConfigPath, { force: true }).catch(() => undefined);
      await rm(session.settingsPath, { force: true }).catch(() => undefined);
    }
    if (session.killInFlight) {
      await session.killInFlight;
      session.killInFlight = null;
    }
  }

  async close(sessionId: string): Promise<void> {
    const session = this.getSession(sessionId);
    session.closing = true;
    this.sessions.delete(sessionId);
    session.listeners.clear();
    await this.cleanupSession(session);
  }

  subscribe(sessionId: string, listener: (event: WorkerEngineEvent) => void): () => void {
    const session = this.getSession(sessionId);
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  async archive(sessionId: string): Promise<{ archiveRef: string; summary: string }> {
    const session = this.getSession(sessionId);
    session.closing = true;
    this.sessions.delete(sessionId);
    session.listeners.clear();
    await this.cleanupSession(session);
    const transcript = await findTranscriptFile(session.configDirectory, session.cliSessionId);
    if (!transcript) {
      throw new Error("Claude Code 会话没有可恢复的会话记录；拒绝归档");
    }
    const summary =
      session.lastAssistantText.trim().length > 0
        ? session.lastAssistantText.trim().slice(0, 2000)
        : `Claude Code Worker 会话 ${sessionId} 已归档，没有可用的助手文本摘要。`;
    return { archiveRef: session.cliSessionId, summary };
  }

  async resume(
    archiveRef: string,
    spec?: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: "native" | "summary" }> {
    // Engine-level native resume stays available, but the control plane
    // currently rejects resuming offline Workers (resume.ts
    // assertResumableProfile), so the host never reaches this path for them.
    if (!spec) throw new Error("恢复 Claude Code 会话需要提供会话配置");
    this.assertCompatible(spec);
    const session = await this.prepareSession(spec, archiveRef);
    try {
      await this.launchProcess(session, archiveRef);
    } catch (error) {
      await this.abortLaunch(session);
      await rm(session.mcpConfigPath, { force: true }).catch(() => undefined);
      await rm(session.settingsPath, { force: true }).catch(() => undefined);
      throw error;
    }
    const handle = this.registerSession(session, true);
    return { ...handle, mode: "native" };
  }

  async dispose(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) session.closing = true;
    this.sessions.clear();
    await Promise.all(
      sessions.map(async (session) => {
        session.listeners.clear();
        await this.cleanupSession(session).catch(() => undefined);
      }),
    );
  }
}

/** Resolves the real Claude Code executable instead of an unusable Windows npm shim. */
export function resolveClaudeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const configured = envValue(env, "AGENT_IN_BOX_CLAUDE_BINARY")?.trim();
  if (configured) {
    if (!isAbsoluteForPlatform(configured, platform)) return null;
    if (platform === "win32" && /\.(cmd|bat)$/i.test(configured)) {
      const resolved = resolveWindowsShim(path.win32.dirname(configured), configured);
      return resolved && path.win32.isAbsolute(resolved) && isRegularFile(resolved)
        ? resolved
        : null;
    }
    return isRegularFile(configured) ? configured : null;
  }
  const pathValue = envValue(env, "PATH") ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  for (const rawEntry of pathValue.split(delimiter)) {
    const directory = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!directory) continue;
    if (platform === "win32") {
      const exe = path.win32.join(directory, "claude.exe");
      if (isRegularFile(exe)) return exe;
      for (const shimName of ["claude.cmd", "claude.bat"]) {
        const shim = path.win32.join(directory, shimName);
        if (!isRegularFile(shim)) continue;
        const resolved = resolveWindowsShim(directory, shim);
        if (resolved) return resolved;
      }
    } else {
      const binary = path.posix.join(directory, "claude");
      if (isRegularFile(binary)) return binary;
    }
  }
  return null;
}

function resolveWindowsShim(directory: string, shimPath: string): string | null {
  try {
    const content = readFileSync(shimPath, "utf8");
    const normalized = content.replace(/%~?dp0%?/gi, `${directory}\\`);
    const quoted = /"([^"\r\n]*claude\.exe)"/i.exec(normalized);
    const bare = /([^\s"\r\n]*claude\.exe)/i.exec(normalized);
    for (const match of [quoted?.[1], bare?.[1]]) {
      if (!match) continue;
      const candidate = path.win32.isAbsolute(match)
        ? path.win32.normalize(match)
        : path.resolve(directory, match);
      if (isRegularFile(candidate)) return candidate;
    }
  } catch {
    // Fall through to the conventional npm layout.
  }
  const fallback = path.join(
    directory,
    "node_modules",
    "@anthropic-ai",
    "claude-code",
    "bin",
    "claude.exe",
  );
  return isRegularFile(fallback) ? fallback : null;
}

function resolveWindowsTaskkill(env: NodeJS.ProcessEnv = process.env): string | null {
  const systemRoot = envValue(env, "SystemRoot") ?? envValue(env, "WINDIR");
  const roots = [systemRoot, "C:\\Windows"].filter(
    (root): root is string => typeof root === "string" && root.trim().length > 0,
  );
  for (const root of roots) {
    const candidate = path.win32.join(root, "System32", "taskkill.exe");
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
}

async function waitForInitRecord(
  proc: ClaudeCodeProcess,
  timeoutMs: number,
): Promise<InitWaitResult> {
  const replay: ClaudeProcessEvent[] = [];
  let settled = false;
  let resolveInit!: (record: Record<string, unknown> | null) => void;
  let rejectInit!: (error: Error) => void;
  const promise = new Promise<Record<string, unknown> | null>((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
  });
  const stderrDetail = (): string => {
    const detail = redactSecrets(proc.stderrTail.slice(-3).join(" | ")).slice(
      0,
      STDERR_ERROR_LIMIT,
    );
    return detail ? `：${detail}` : "";
  };
  const detach = proc.onEvent((event) => {
    if (settled) {
      replay.push(event);
      return;
    }
    if (event.kind === "record") {
      if (isInitRecord(event.record)) {
        settled = true;
        resolveInit(event.record);
        return;
      }
      replay.push(event);
      return;
    }
    if (event.kind === "exit") {
      settled = true;
      rejectInit(
        new Error(
          `Claude Code 在初始化完成前退出（code=${String(event.code)}, signal=${String(event.signal)}${stderrDetail()}）`,
        ),
      );
      return;
    }
    if (event.kind === "error") {
      settled = true;
      rejectInit(new Error(`Claude Code 初始化失败：${redactSecrets(event.message)}`));
      return;
    }
    settled = true;
    rejectInit(new Error(redactSecrets(event.message)));
  });
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    resolveInit(null);
  }, timeoutMs);
  try {
    const record = await promise;
    clearTimeout(timer);
    return { record, replay, detach };
  } catch (error) {
    clearTimeout(timer);
    detach();
    throw error;
  }
}

function validateInitRecord(
  record: Record<string, unknown>,
  expectedSessionId: string,
): string | null {
  const reported = typeof record.session_id === "string" ? record.session_id : "";
  if (reported !== expectedSessionId) {
    return `Claude Code 返回了不匹配的会话标识：${reported || "(空)"}`;
  }
  const permissionMode = typeof record.permissionMode === "string" ? record.permissionMode : "";
  if (permissionMode !== "default" && permissionMode !== "manual") {
    return `Claude Code 权限模式不安全（permissionMode=${permissionMode || "(空)"}），禁止绕过权限防线运行`;
  }
  const servers = Array.isArray(record.mcp_servers) ? record.mcp_servers : [];
  const server = servers.find((entry) => isRecord(entry) && entry.name === OFFLINE_MCP_SERVER_NAME);
  if (!isRecord(server)) {
    return "Claude Code 未报告离线 MCP 服务（offline）";
  }
  if (typeof server.status !== "string" || !server.status) {
    return "Claude Code 未报告离线 MCP 服务状态";
  }
  if (server.status !== "connected") {
    return `Claude Code 离线 MCP 服务连接失败：${server.status}`;
  }
  return null;
}

function isInitRecord(record: Record<string, unknown>): boolean {
  return record.type === "system" && record.subtype === "init";
}

function buildClaudeEnvironment(input: {
  baseEnv: NodeJS.ProcessEnv;
  extraEnv?: NodeJS.ProcessEnv;
  homeDirectory: string;
  configDirectory: string;
  tempDirectory: string;
  broker: WorkerModelBrokerSpec;
  sink: WorkerLocalSinkSpec;
  workerId: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowed = process.platform === "win32" ? WINDOWS_ENV_KEYS : POSIX_ENV_KEYS;
  for (const key of allowed) {
    const value = envValue(input.baseEnv, key);
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: input.homeDirectory,
    USERPROFILE: input.homeDirectory,
    CLAUDE_CONFIG_DIR: input.configDirectory,
    TMPDIR: input.tempDirectory,
    TEMP: input.tempDirectory,
    TMP: input.tempDirectory,
    ANTHROPIC_BASE_URL: input.broker.baseUrl,
    ANTHROPIC_API_KEY: input.broker.token,
    AGENT_IN_BOX_LOCAL_SINK_URL: input.sink.baseUrl,
    AGENT_IN_BOX_LOCAL_SINK_TOKEN: input.sink.token,
    AGENT_IN_BOX_WORKER_ID: input.workerId,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_BUG_COMMAND: "1",
  });
  if (input.extraEnv) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

async function findTranscriptFile(
  configDirectory: string,
  sessionId: string,
): Promise<string | null> {
  const projects = path.join(configDirectory, "projects");
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(projects, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projects, entry.name, `${sessionId}.jsonl`);
    try {
      const info = await lstat(candidate);
      if (info.isFile() && !info.isSymbolicLink()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function mapPermissionDenials(record: Record<string, unknown>): WorkerEngineEvent[] {
  const raw = record.permission_denials;
  if (!Array.isArray(raw)) return [];
  const events: WorkerEngineEvent[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const name =
      (typeof entry.tool_name === "string" && entry.tool_name) ||
      (typeof entry.name === "string" && entry.name) ||
      "tool";
    events.push({ type: "tool_finished", toolName: name, output: entry, isError: true });
  }
  return events;
}

function claudeResultError(record: Record<string, unknown>): string {
  if (typeof record.result === "string" && record.result.trim()) {
    const excerpt = redactSecrets(record.result.trim()).slice(0, RESULT_ERROR_EXCERPT_LIMIT);
    return `Claude Code 回合失败：${excerpt}`;
  }
  const subtype = typeof record.subtype === "string" ? record.subtype : "error";
  return `Claude Code 回合失败（${subtype}）`;
}

function redactSecrets(text: string): string {
  return text
    .replace(/(x-api-key["']?\s*[:=]\s*)["']?[^\s,;"']+/gi, "$1[redacted]")
    .replace(/(ANTHROPIC_API_KEY\s*[:=]\s*)["']?[^\s,;"']+/gi, "$1[redacted]")
    .replace(/(AGENT_IN_BOX_LOCAL_SINK_TOKEN\s*[:=]\s*)["']?[^\s,;"']+/gi, "$1[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[redacted]")
    .replace(/\baib_[A-Za-z0-9._~+/=-]+/gi, "aib_[redacted]")
    .replace(/\b[0-9a-fA-F]{32,}\b/g, "[redacted]");
}

function validateInlineImage(image: WorkerInlineImage): void {
  if (
    !image ||
    !["image/png", "image/jpeg", "image/webp"].includes(image.mimeType) ||
    typeof image.data !== "string"
  ) {
    throw new Error("不支持的 Worker 内联图片类型");
  }
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > 12 * 1024 * 1024) {
    throw new Error("Worker 内联图片必须在 1 字节到 12 MiB 之间");
  }
}

function assertExpectedTurn(
  current: WorkerTurnContext | null,
  expected: WorkerTurnContext | undefined,
): void {
  if (!expected) return;
  if (!current || !sameTurn(current, expected)) {
    throw new Error("Worker turn identity does not match the active execution");
  }
}

function sameTurn(left: WorkerTurnContext, right: WorkerTurnContext): boolean {
  return (
    left.turnId === right.turnId &&
    left.taskId === right.taskId &&
    left.executionAttempt === right.executionAttempt
  );
}

function assertSafeId(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return undefined;
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? path.win32.isAbsolute(value) : path.posix.isAbsolute(value);
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveDuration(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeJsonPrivate(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

function quoteHookArg(value: string): string {
  if (process.platform === "win32") return `"${value.replace(/"/g, '\\"')}"`;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
