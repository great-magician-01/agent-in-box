import { mkdir, mkdtemp, readFile, rm, access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_CODE_ENGINE_VERSION,
  CLAUDE_CODE_SESSION_FORMAT_VERSION,
  ClaudeCodeEngine,
  resolveClaudeBinary,
  type ClaudeCodeEngineOptions,
  type WorkerEngineEvent,
  type WorkerSessionSpec,
} from "./index";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.mjs", import.meta.url));
const offlineMcpServerPath = fileURLToPath(
  new URL("../extensions/offline-mcp-server.js", import.meta.url),
);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type EventCollector = {
  events: WorkerEngineEvent[];
  waitFor(predicate: (events: WorkerEngineEvent[]) => boolean, timeoutMs?: number): Promise<void>;
  stop(): void;
};

async function waitForJson<T>(
  file: string,
  predicate: (value: T) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  const started = Date.now();
  let last: unknown;
  while (true) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as T;
      if (predicate(parsed)) return parsed;
      last = parsed;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${file}: ${JSON.stringify(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface CommandRecord {
  type: string;
  text?: string;
  subtype?: string;
  behavior?: string;
}

async function readCommands(file: string): Promise<CommandRecord[]> {
  try {
    const raw = await readFile(file, "utf8");
    return raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CommandRecord);
  } catch {
    return [];
  }
}

async function userTexts(file: string): Promise<string[]> {
  return (await readCommands(file))
    .filter((record) => record.type === "user")
    .map((record) => record.text ?? "");
}

function collect(engine: ClaudeCodeEngine, sessionId: string): EventCollector {
  const events: WorkerEngineEvent[] = [];
  const waiters = new Set<() => void>();
  const unsubscribe = engine.subscribe(sessionId, (event) => {
    events.push(event);
    for (const waiter of [...waiters]) waiter();
  });
  return {
    events,
    waitFor(predicate, timeoutMs = 15_000) {
      return new Promise<void>((resolve, reject) => {
        const check = (): void => {
          if (!predicate(events)) return;
          cleanup();
          resolve();
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `timed out waiting for events; received: ${events.map((e) => e.type).join(",")}`,
            ),
          );
        }, timeoutMs);
        waiters.add(check);
        check();
      });
    },
    stop() {
      unsubscribe();
    },
  };
}

function turnFinished(events: WorkerEngineEvent[]) {
  return events.filter(
    (event): event is Extract<WorkerEngineEvent, { type: "turn_finished" }> =>
      event.type === "turn_finished",
  );
}

function sessionFailures(events: WorkerEngineEvent[]) {
  return events.filter(
    (event): event is Extract<WorkerEngineEvent, { type: "session_failed" }> =>
      event.type === "session_failed",
  );
}

function internalCliProcess(
  engine: ClaudeCodeEngine,
  sessionId: string,
): { killTreeAndWait: (timeoutMs: number) => Promise<void> } | null {
  return (
    (
      engine as unknown as {
        sessions: Map<
          string,
          { process: { killTreeAndWait: (timeoutMs: number) => Promise<void> } | null }
        >;
      }
    ).sessions.get(sessionId)?.process ?? null
  );
}

describe("ClaudeCodeEngine", () => {
  let root: string;
  let workspace: string;
  let sessionRoot: string;
  let argsLog: string;
  let envLog: string;
  let commandLog: string;
  let engine: ClaudeCodeEngine;
  const previousSecret = process.env.AIB_TEST_HOST_SECRET;

  function baseSpec(workerId = "worker-1"): WorkerSessionSpec {
    return {
      workerId,
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: workspace,
      engineType: "claude-code",
      systemPrompt: "You are a test worker.",
      capabilities: ["offline"],
      mcpEnabled: false,
      offline: { budgetMs: 60_000 },
      modelBroker: {
        baseUrl: "http://127.0.0.1:17890",
        token: "proxy-token",
        provider: "mock",
        model: "test-model",
        api: "anthropic-messages",
      },
      localSink: { baseUrl: "http://127.0.0.1:17612", token: "sink-token" },
    };
  }

  function makeEngine(
    extraEnv: NodeJS.ProcessEnv = {},
    extraOptions: Partial<ClaudeCodeEngineOptions> = {},
  ): ClaudeCodeEngine {
    return new ClaudeCodeEngine({
      sessionRoot,
      claudeBinary: process.execPath,
      argsPrefix: [fakeClaude],
      offlineMcpServerPath,
      env: {
        FAKE_CLAUDE_ARGS_LOG: argsLog,
        FAKE_CLAUDE_ENV_LOG: envLog,
        FAKE_CLAUDE_COMMAND_LOG: commandLog,
        FAKE_CLAUDE_SLOW_MS: "300",
        ...extraEnv,
      },
      ...extraOptions,
    });
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-claude-engine-"));
    workspace = path.join(root, "workspace");
    sessionRoot = path.join(root, "workers");
    await mkdir(workspace, { recursive: true });
    argsLog = path.join(root, "claude-args.json");
    envLog = path.join(root, "claude-env.json");
    commandLog = path.join(root, "claude-commands.jsonl");
    process.env.AIB_TEST_HOST_SECRET = "host-secret-value";
    engine = makeEngine();
  });

  afterEach(async () => {
    await engine.dispose();
    if (previousSecret === undefined) delete process.env.AIB_TEST_HOST_SECRET;
    else process.env.AIB_TEST_HOST_SECRET = previousSecret;
    await rm(root, { recursive: true, force: true });
  });

  const directOnly = "Claude Code 适配器目前只支持直连（云端离线）会话";

  it("only accepts direct offline sessions with loopback proxy and sink", async () => {
    const offlineMissing = baseSpec();
    delete offlineMissing.offline;
    await expect(engine.startSession(offlineMissing)).rejects.toThrow(directOnly);

    const sinkMissing = baseSpec();
    delete sinkMissing.localSink;
    await expect(engine.startSession(sinkMissing)).rejects.toThrow(directOnly);

    const brokerMissing = baseSpec();
    delete brokerMissing.modelBroker;
    await expect(engine.startSession(brokerMissing)).rejects.toThrow(directOnly);

    await expect(
      engine.startSession({
        ...baseSpec(),
        computerUse: { baseUrl: "http://127.0.0.1:1234", token: "cua" },
      }),
    ).rejects.toThrow(directOnly);

    await expect(
      engine.startSession({
        ...baseSpec(),
        workspaceBroker: { baseUrl: "http://127.0.0.1:1234", token: "ws" },
      }),
    ).rejects.toThrow(directOnly);

    await expect(
      engine.startSession({
        ...baseSpec(),
        modelBroker: { ...baseSpec().modelBroker!, api: "openai-completions" },
      }),
    ).rejects.toThrow("Anthropic Messages");

    await expect(
      engine.startSession({
        ...baseSpec(),
        modelBroker: { ...baseSpec().modelBroker!, baseUrl: "https://api.anthropic.com" },
      }),
    ).rejects.toThrow("本机回环地址");

    await expect(
      engine.startSession({
        ...baseSpec(),
        localSink: { baseUrl: "not a url", token: "sink-token" },
      }),
    ).rejects.toThrow("本地离线 sink");
  });

  it("rejects non-loopback, credentialed or tokenless offline sinks", async () => {
    for (const localSink of [
      { baseUrl: "http://10.0.0.5:17612", token: "sink-token" },
      { baseUrl: "http://user:pass@127.0.0.1:17612", token: "sink-token" },
      { baseUrl: "http://127.0.0.1:17612", token: "" },
    ]) {
      await expect(engine.startSession({ ...baseSpec(), localSink })).rejects.toThrow(
        "本地离线 sink",
      );
    }
  });

  it("launches the CLI with proxy environment, permission flags, session tmp dirs and offline MCP config", async () => {
    const spec = baseSpec();
    const session = await engine.startSession(spec);
    expect(session.sessionId).toMatch(UUID_PATTERN);
    expect(session.archiveRef).toBe(session.sessionId);
    expect(session.engineVersion).toBe(CLAUDE_CODE_ENGINE_VERSION);
    expect(session.sessionVersion).toBe(CLAUDE_CODE_SESSION_FORMAT_VERSION);

    const argsRaw = await waitForJson<{
      args: string[];
      cwd: string;
      mcpConfig: {
        mcpServers: Record<
          string,
          { command: string; args: string[]; env: Record<string, string> }
        >;
      };
    }>(argsLog, (value) => Array.isArray(value.args));
    const args = argsRaw.args;
    expect(argsRaw.cwd).toBe(workspace);
    for (const expected of [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--strict-mcp-config",
      "--system-prompt",
      "You are a test worker.",
      "--model",
      "test-model",
      "--session-id",
      session.sessionId,
      "--permission-mode",
      "manual",
      "--permission-prompts",
      "none",
      "--setting-sources",
      "",
      "--settings",
    ]) {
      expect(args).toContain(expected);
    }
    expect(args).not.toContain("bypassPermissions");
    expect(args).not.toContain("--dangerously-skip-permissions");
    const mcpPath = args[args.indexOf("--mcp-config") + 1];
    expect(mcpPath).toBeTruthy();
    const offline = argsRaw.mcpConfig.mcpServers.offline!;
    expect(offline.command).toBe(process.execPath);
    expect(offline.args).toEqual([offlineMcpServerPath]);
    expect(offline.env).toEqual({
      AGENT_IN_BOX_LOCAL_SINK_URL: "http://127.0.0.1:17612",
      AGENT_IN_BOX_LOCAL_SINK_TOKEN: "sink-token",
      AGENT_IN_BOX_WORKER_ID: "worker-1",
    });

    const env = await waitForJson<Record<string, string | undefined>>(
      envLog,
      (value) => typeof value === "object" && value !== null,
    );
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:17890");
    expect(env.ANTHROPIC_API_KEY).toBe("proxy-token");
    expect(env.CLAUDE_CONFIG_DIR).toContain(path.join("workers", "worker-1", "claude"));
    expect(env.HOME).toContain(path.join("workers", "worker-1", "home"));
    expect(env.USERPROFILE).toBe(env.HOME);
    expect(env.AGENT_IN_BOX_LOCAL_SINK_URL).toBe("http://127.0.0.1:17612");
    expect(env.AGENT_IN_BOX_LOCAL_SINK_TOKEN).toBe("sink-token");
    expect(env.AGENT_IN_BOX_WORKER_ID).toBe("worker-1");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(env.AIB_TEST_HOST_SECRET).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    const expectedTmp = path.join(sessionRoot, "worker-1", "tmp");
    expect(env.TMPDIR).toBe(expectedTmp);
    expect(env.TEMP).toBe(expectedTmp);
    expect(env.TMP).toBe(expectedTmp);
    await expect(access(expectedTmp)).resolves.toBeUndefined();

    const configPath = path.join(sessionRoot, "worker-1", "mcp-offline.json");
    expect(await readFile(configPath, "utf8")).toContain("sink-token");
    const settingsPath = path.join(sessionRoot, "worker-1", "claude-offline-settings.json");
    expect(args[args.indexOf("--settings") + 1]).toBe(settingsPath);
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: {
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string; timeout: number }>;
        }>;
      };
    };
    const preToolUse = settings.hooks.PreToolUse[0]!;
    expect(preToolUse.matcher).toBe("*");
    expect(preToolUse.hooks[0]!.command).toContain(offlineMcpServerPath);
    expect(preToolUse.hooks[0]!.command).toContain("--permission-hook");
    expect(preToolUse.hooks[0]!.timeout).toBe(10);
    await engine.close(session.sessionId);
    await expect(access(configPath)).rejects.toBeTruthy();
    await expect(access(settingsPath)).rejects.toBeTruthy();
  });

  it("refuses to start Claude Code when the permission hook runtime is unusable", async () => {
    const broken = makeEngine({}, { nodeBinary: path.join(root, "nonexistent-node-binary") });
    try {
      await expect(broken.startSession(baseSpec("worker-bad-node"))).rejects.toThrow(
        /权限防线不可用/,
      );
      await expect(
        access(path.join(sessionRoot, "worker-bad-node", "mcp-offline.json")),
      ).rejects.toBeTruthy();
      await expect(
        access(path.join(sessionRoot, "worker-bad-node", "claude-offline-settings.json")),
      ).rejects.toBeTruthy();
    } finally {
      await broken.dispose();
    }
  });

  it("refuses to run when Claude reports an unprotected permission mode at init", async () => {
    const eager = makeEngine({ FAKE_CLAUDE_PERMISSION_MODE: "bypassPermissions" });
    try {
      await expect(eager.startSession(baseSpec("worker-bypass-init"))).rejects.toThrow(/权限模式/);
      await expect(
        access(path.join(sessionRoot, "worker-bypass-init", "mcp-offline.json")),
      ).rejects.toBeTruthy();
    } finally {
      await eager.dispose();
    }

    const lazy = makeEngine({
      FAKE_CLAUDE_LAZY_INIT: "1",
      FAKE_CLAUDE_PERMISSION_MODE: "bypassPermissions",
    });
    try {
      const session = await lazy.startSession(baseSpec("worker-bypass-lazy"));
      const collected = collect(lazy, session.sessionId);
      await lazy.prompt(session.sessionId, { text: "go" });
      await collected.waitFor((events) => events.some((event) => event.type === "session_failed"));
      expect(sessionFailures(collected.events)[0]?.message).toMatch(/权限模式/);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);
      await expect(lazy.prompt(session.sessionId, { text: "again" })).rejects.toThrow(
        "Claude Code 会话已失败",
      );
      collected.stop();
    } finally {
      await lazy.dispose();
    }
  });

  it("explicitly denies unexpected can_use_tool control requests", async () => {
    const asking = makeEngine({ FAKE_CLAUDE_ASK_PERMISSION: "1" });
    try {
      const session = await asking.startSession(baseSpec("worker-can-use-tool"));
      await asking.prompt(session.sessionId, { text: "run" });
      const deadline = Date.now() + 5000;
      for (;;) {
        const commands = await readCommands(commandLog);
        if (
          commands.some(
            (record) => record.type === "control_response" && record.behavior === "deny",
          )
        ) {
          break;
        }
        if (Date.now() > deadline) throw new Error("missing denied control_response");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await asking.close(session.sessionId);
    } finally {
      await asking.dispose();
    }
  });

  it("maps partial text, tool events, permission denials and turn context", async () => {
    const session = await engine.startSession(baseSpec());
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "run", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "turn_finished"));

    expect(collected.events.map((event) => event.type)).toEqual([
      "text_delta",
      "tool_started",
      "tool_finished",
      "text_delta",
      "turn_finished",
    ]);
    expect(collected.events[0]).toMatchObject({ type: "text_delta", delta: "work", turn });
    expect(collected.events[1]).toMatchObject({
      type: "tool_started",
      toolName: "Bash",
      input: { command: "echo hi" },
      turn,
    });
    expect(collected.events[2]).toMatchObject({
      type: "tool_finished",
      toolName: "Bash",
      output: "hi",
      isError: false,
      turn,
    });
    expect(collected.events[3]).toMatchObject({ type: "text_delta", delta: "ing", turn });
    expect(collected.events[4]).toMatchObject({ type: "turn_finished", turn });

    const turn2 = { turnId: "turn-2", taskId: "task-1", executionAttempt: 1 };
    const before = collected.events.length;
    await engine.prompt(session.sessionId, { text: "[deny]", turn: turn2 });
    await collected.waitFor(
      (events) => events.filter((event) => event.type === "turn_finished").length >= 2,
    );
    const second = collected.events.slice(before);
    const permissionDenied = second.find(
      (event) =>
        event.type === "tool_finished" &&
        typeof event.output === "object" &&
        event.output !== null &&
        (event.output as Record<string, unknown>).tool_use_id === "toolu_denied",
    );
    expect(permissionDenied).toMatchObject({
      type: "tool_finished",
      toolName: "Write",
      isError: true,
      turn: turn2,
      output: { tool_name: "Write", tool_use_id: "toolu_denied", tool_input: { file_path: "x" } },
    });
    expect(second.some((event) => event.type === "session_failed")).toBe(false);
    collected.stop();
    await engine.close(session.sessionId);
  });

  it("holds steer and followUp until the CLI turn result and runs them in arrival order", async () => {
    const session = await engine.startSession(baseSpec());
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[slow] base", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "text_delta"));

    await expect(
      engine.steer(session.sessionId, {
        text: "now",
        turn: { turnId: "other", taskId: "task-1", executionAttempt: 1 },
      }),
    ).rejects.toThrow(/turn identity/);
    await expect(engine.followUp(session.sessionId, { text: "later-1", turn })).resolves.toBe(
      "queued",
    );
    await expect(engine.steer(session.sessionId, { text: "now", turn })).resolves.toBe("queued");
    await expect(engine.followUp(session.sessionId, { text: "later-2", turn })).resolves.toBe(
      "queued",
    );
    await expect(
      engine.prompt(session.sessionId, {
        text: "another",
        turn: { turnId: "turn-x", taskId: "task-1", executionAttempt: 1 },
      }),
    ).rejects.toThrow("The previous Worker turn has not finished");

    // No held message may be written to CLI stdin while the turn is active.
    expect(await userTexts(commandLog)).toEqual(["[slow] base"]);

    await collected.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const finished = turnFinished(collected.events);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ type: "turn_finished", turn });
    expect(collected.events.every((event) => event.turn?.turnId === turn.turnId)).toBe(true);

    const toolStarted = collected.events.filter((event) => event.type === "tool_started");
    expect(toolStarted).toHaveLength(3);
    for (const event of toolStarted) {
      expect(event).toMatchObject({ type: "tool_started", toolName: "Bash", turn });
    }
    expect(await userTexts(commandLog)).toEqual(["[slow] base", "later-1", "now", "later-2"]);
    collected.stop();
    await engine.close(session.sessionId);
  });

  it("rejects steer and followUp while the session is idle", async () => {
    const session = await engine.startSession(baseSpec());
    await expect(engine.steer(session.sessionId, { text: "now" })).rejects.toThrow(
      /当前没有进行中的 Worker 回合/,
    );
    await expect(engine.followUp(session.sessionId, { text: "later" })).rejects.toThrow(
      /当前没有进行中的 Worker 回合/,
    );
    await engine.close(session.sessionId);
  });

  it("abort discards held messages and leaves no queued CLI turns", async () => {
    const session = await engine.startSession(baseSpec());
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[hold] work", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "text_delta"));
    await expect(engine.followUp(session.sessionId, { text: "later", turn })).resolves.toBe(
      "queued",
    );
    await expect(engine.steer(session.sessionId, { text: "now", turn })).resolves.toBe("queued");
    expect(await userTexts(commandLog)).toEqual(["[hold] work"]);
    await expect(
      engine.abort(session.sessionId, { turnId: "other", taskId: "task-1", executionAttempt: 1 }),
    ).rejects.toThrow(/turn identity/);

    await engine.abort(session.sessionId, turn);
    const finishedAfterAbort = turnFinished(collected.events);
    expect(finishedAfterAbort).toHaveLength(1);
    expect(finishedAfterAbort[0]).toMatchObject({ type: "turn_finished", turn });
    expect(collected.events.some((event) => event.type === "session_failed")).toBe(false);
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(turnFinished(collected.events)).toHaveLength(1);
    expect(await userTexts(commandLog)).toEqual(["[hold] work"]);
    expect(collected.events.some((event) => event.type === "tool_started")).toBe(false);

    const turn2 = { turnId: "turn-2", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "run", turn: turn2 });
    await collected.waitFor(
      (events) => events.filter((event) => event.type === "turn_finished").length >= 2,
    );
    expect(turnFinished(collected.events)[1]).toMatchObject({ type: "turn_finished", turn: turn2 });
    collected.stop();
    await engine.close(session.sessionId);
  });

  it("kills an unresponsive CLI on abort and lazily restarts with a new CLI session id", async () => {
    engine = makeEngine({}, { abortTimeoutMs: 150 });
    const session = await engine.startSession(baseSpec("worker-kill"));
    const collected = collect(engine, session.sessionId);
    const initialArgs = await waitForJson<{ args: string[] }>(argsLog, (value) =>
      Array.isArray(value.args),
    );
    const oldCliId = initialArgs.args[initialArgs.args.indexOf("--session-id") + 1];
    expect(oldCliId).toBe(session.sessionId);

    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[hang] work", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "text_delta"));

    await engine.abort(session.sessionId, turn);
    expect(turnFinished(collected.events)).toHaveLength(1);
    expect(turnFinished(collected.events)[0]).toMatchObject({ type: "turn_finished", turn });
    expect(collected.events.some((event) => event.type === "session_failed")).toBe(false);
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);
    expect((await readCommands(commandLog)).some((record) => record.subtype === "interrupt")).toBe(
      true,
    );

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(collected.events.some((event) => event.type === "session_failed")).toBe(false);
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);

    const turn2 = { turnId: "turn-2", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "run", turn: turn2 });
    await collected.waitFor(
      (events) => events.filter((event) => event.type === "turn_finished").length >= 2,
    );
    expect(turnFinished(collected.events)[1]).toMatchObject({ type: "turn_finished", turn: turn2 });

    const restartedArgs = await waitForJson<{ args: string[] }>(
      argsLog,
      (value) =>
        Array.isArray(value.args) &&
        value.args.includes("--session-id") &&
        value.args[value.args.indexOf("--session-id") + 1] !== oldCliId,
    );
    expect(restartedArgs.args).not.toContain("--resume");
    const newCliId = restartedArgs.args[restartedArgs.args.indexOf("--session-id") + 1];
    expect(newCliId).toMatch(UUID_PATTERN);
    expect(newCliId).not.toBe(oldCliId);
    const manifest = JSON.parse(
      await readFile(path.join(sessionRoot, "worker-kill", "session.json"), "utf8"),
    ) as { sessionId: string; workerId: string };
    expect(manifest.sessionId).toBe(newCliId);
    expect(manifest.workerId).toBe("worker-kill");

    const archived = await engine.archive(session.sessionId);
    expect(archived.archiveRef).toBe(newCliId);
    expect(archived.archiveRef).not.toBe(session.sessionId);
    await expect(
      access(path.join(sessionRoot, "worker-kill", "mcp-offline.json")),
    ).rejects.toBeTruthy();
    collected.stop();
  });

  it("does not swallow a real error result after an abort killed an unresponsive CLI", async () => {
    engine = makeEngine({}, { abortTimeoutMs: 150 });
    const session = await engine.startSession(baseSpec("worker-abort-state-kill"));
    const collected = collect(engine, session.sessionId);
    const initialArgs = await waitForJson<{ args: string[] }>(argsLog, (value) =>
      Array.isArray(value.args),
    );
    const oldCliId = initialArgs.args[initialArgs.args.indexOf("--session-id") + 1];
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[hang] work", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "text_delta"));
    await engine.abort(session.sessionId, turn);
    expect(turnFinished(collected.events)).toHaveLength(1);
    expect(sessionFailures(collected.events)).toHaveLength(0);
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);

    const turn2 = { turnId: "turn-2", taskId: "task-1", executionAttempt: 1 };
    const before = collected.events.length;
    await engine.prompt(session.sessionId, { text: "[error] work", turn: turn2 });
    await collected.waitFor((events) =>
      events.slice(before).some((event) => event.type === "session_failed"),
    );
    const after = collected.events.slice(before);
    const failure = sessionFailures(after)[0]!;
    expect(failure.message).toContain("boom");
    expect(failure.turn).toEqual(turn2);
    expect(turnFinished(after)).toHaveLength(0);
    const restartedArgs = await waitForJson<{ args: string[] }>(
      argsLog,
      (value) =>
        Array.isArray(value.args) &&
        value.args.includes("--session-id") &&
        value.args[value.args.indexOf("--session-id") + 1] !== oldCliId,
    );
    expect(restartedArgs.args).not.toContain("--resume");
    collected.stop();
    await engine.close(session.sessionId);
  });

  it("does not swallow a real error result after an interrupt error result cleared the abort", async () => {
    const session = await engine.startSession(baseSpec("worker-abort-state"));
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[hold] work", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "text_delta"));
    await engine.abort(session.sessionId, turn);
    expect(turnFinished(collected.events)).toHaveLength(1);

    const turn2 = { turnId: "turn-2", taskId: "task-1", executionAttempt: 1 };
    const before = collected.events.length;
    await engine.prompt(session.sessionId, { text: "[error] work", turn: turn2 });
    await collected.waitFor((events) =>
      events.slice(before).some((event) => event.type === "session_failed"),
    );
    const after = collected.events.slice(before);
    const failure = sessionFailures(after)[0]!;
    expect(failure.message).toContain("boom");
    expect(failure.turn).toEqual(turn2);
    expect(turnFinished(after)).toHaveLength(0);
    collected.stop();
    await engine.close(session.sessionId);
  });

  it("reports error results and unexpected exits with bounded redacted messages", async () => {
    const session = await engine.startSession(baseSpec("worker-error"));
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[error] work", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "session_failed"));
    expect(turnFinished(collected.events)).toHaveLength(0);
    const failed = sessionFailures(collected.events)[0]!;
    expect(failed.message).toContain("boom");
    expect(failed.turn).toEqual(turn);
    collected.stop();
    await engine.close(session.sessionId);

    const leak = await engine.startSession(baseSpec("worker-leak"));
    const leakCollector = collect(engine, leak.sessionId);
    await engine.prompt(leak.sessionId, { text: "[leak-result]" });
    await leakCollector.waitFor((events) =>
      events.some((event) => event.type === "session_failed"),
    );
    const leakMessage = sessionFailures(leakCollector.events)[0]!.message;
    for (const raw of [
      "sk-sk1",
      "br1",
      "xa1",
      "xa2",
      "xa3",
      "ak1",
      "st1",
      "aib_ab1",
      "0123456789abcdef0123456789abcdef01",
    ]) {
      expect(leakMessage).not.toContain(raw);
    }
    expect(leakMessage).toContain("[redacted]");
    const excerpt = leakMessage.replace(/^Claude Code 回合失败：/, "");
    expect(excerpt.length).toBeLessThanOrEqual(200);
    leakCollector.stop();
    await engine.close(leak.sessionId);

    const second = await engine.startSession(baseSpec("worker-exit"));
    const exitCollector = collect(engine, second.sessionId);
    await engine.prompt(second.sessionId, { text: "[exit] work" });
    await exitCollector.waitFor((events) => events.some((event) => event.type === "session_ended"));
    expect(exitCollector.events.map((event) => event.type)).toEqual([
      "session_failed",
      "session_ended",
    ]);
    const exitFailure = sessionFailures(exitCollector.events)[0]!;
    expect(exitFailure.message).toContain("Claude Code 进程意外退出");
    expect(exitFailure.message).toContain("fake claude crash");
    expect(exitCollector.events[1]).toMatchObject({ type: "session_ended", reason: "failed" });
    exitCollector.stop();
    await engine.close(second.sessionId);

    const secret = await engine.startSession(baseSpec("worker-exit-secret"));
    const secretCollector = collect(engine, secret.sessionId);
    await engine.prompt(secret.sessionId, { text: "[exit-secret]" });
    await secretCollector.waitFor((events) =>
      events.some((event) => event.type === "session_ended"),
    );
    const secretMessage = sessionFailures(secretCollector.events)[0]!.message;
    for (const raw of ["br2", "sk-sk2", "aib_ab2", "0123456789abcdef0123456789abcdef"]) {
      expect(secretMessage).not.toContain(raw);
    }
    expect(secretMessage).toContain("[redacted]");
    const stderrDetail = secretMessage.slice(secretMessage.indexOf("：") + 1, -1);
    expect(stderrDetail.length).toBeLessThanOrEqual(300);
    secretCollector.stop();
    await engine.close(secret.sessionId);
  }, 20_000);

  it("fails startup when the init record lacks a connected offline MCP server", async () => {
    const cases: Array<[string, NodeJS.ProcessEnv]> = [
      ["worker-init-missing", { FAKE_CLAUDE_MCP_MODE: "missing" }],
      ["worker-init-status-missing", { FAKE_CLAUDE_MCP_MODE: "no-status" }],
      ["worker-init-failed", { FAKE_CLAUDE_MCP_STATUS: "failed" }],
    ];
    for (const [workerId, env] of cases) {
      const special = makeEngine(env);
      try {
        await expect(special.startSession(baseSpec(workerId))).rejects.toThrow(/离线 MCP 服务/);
      } finally {
        await special.dispose();
      }
    }
    const mismatch = makeEngine({
      FAKE_CLAUDE_INIT_SESSION_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    try {
      await expect(mismatch.startSession(baseSpec("worker-init-mismatch"))).rejects.toThrow(
        /会话标识/,
      );
    } finally {
      await mismatch.dispose();
    }
  }, 20_000);

  it("accepts a lazy init that arrives after the first user message", async () => {
    engine = makeEngine({ FAKE_CLAUDE_LAZY_INIT: "1" }, { initTimeoutMs: 400 });
    const session = await engine.startSession(baseSpec("worker-lazy-init"));
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "run", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    expect(collected.events.map((event) => event.type)).toEqual([
      "text_delta",
      "tool_started",
      "tool_finished",
      "text_delta",
      "turn_finished",
    ]);
    expect(collected.events.at(-1)).toMatchObject({ type: "turn_finished", turn });
    expect(sessionFailures(collected.events)).toHaveLength(0);
    expect(await userTexts(commandLog)).toEqual(["run"]);
    collected.stop();
    await engine.close(session.sessionId);
  });

  it("fails the session when a lazy init does not pass validation", async () => {
    const cases: Array<[string, NodeJS.ProcessEnv, RegExp]> = [
      [
        "worker-lazy-mismatch",
        {
          FAKE_CLAUDE_LAZY_INIT: "1",
          FAKE_CLAUDE_INIT_SESSION_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
        /会话标识/,
      ],
      [
        "worker-lazy-mcp",
        { FAKE_CLAUDE_LAZY_INIT: "1", FAKE_CLAUDE_MCP_MODE: "missing" },
        /离线 MCP 服务/,
      ],
    ];
    for (const [workerId, env, pattern] of cases) {
      const lazy = makeEngine(env, { initTimeoutMs: 400 });
      try {
        const session = await lazy.startSession(baseSpec(workerId));
        const collected = collect(lazy, session.sessionId);
        const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
        await lazy.prompt(session.sessionId, { text: "[hold] work", turn });
        await collected.waitFor((events) =>
          events.some((event) => event.type === "session_failed"),
        );
        const failure = sessionFailures(collected.events)[0]!;
        expect(failure.message).toMatch(pattern);
        expect(failure.turn).toEqual(turn);
        expect(turnFinished(collected.events)).toHaveLength(0);
        collected.stop();
        await lazy.close(session.sessionId);
      } finally {
        await lazy.dispose();
      }
    }
  }, 20_000);

  it("fails the session and kills the process when init never arrives", async () => {
    engine = makeEngine({ FAKE_CLAUDE_NO_INIT: "1" }, { initTimeoutMs: 200, abortTimeoutMs: 500 });
    const session = await engine.startSession(baseSpec("worker-no-init"));
    const collected = collect(engine, session.sessionId);
    const turn = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[hold] work", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "session_failed"));
    const failure = sessionFailures(collected.events)[0]!;
    expect(failure.message).toContain("初始化超时");
    expect(failure.message).toContain("200");
    expect(failure.turn).toEqual(turn);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);
    expect(turnFinished(collected.events)).toHaveLength(0);
    await expect(
      engine.prompt(session.sessionId, {
        text: "run",
        turn: { turnId: "turn-2", taskId: "task-1", executionAttempt: 1 },
      }),
    ).rejects.toThrow("Claude Code 会话已失败");
    collected.stop();
    await engine.close(session.sessionId);
  }, 20_000);

  it("keeps a lazy session idle and healthy well beyond initTimeoutMs until the first prompt", async () => {
    engine = makeEngine({ FAKE_CLAUDE_LAZY_INIT: "1" }, { initTimeoutMs: 200 });
    const session = await engine.startSession(baseSpec("worker-lazy-idle"));
    const collected = collect(engine, session.sessionId);

    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(sessionFailures(collected.events)).toHaveLength(0);
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);

    const turn = { turnId: "turn-lazy-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "run after idle", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    expect(sessionFailures(collected.events)).toHaveLength(0);
    expect(collected.events.some((event) => event.type === "session_ended")).toBe(false);
    expect(turnFinished(collected.events)).toEqual([
      expect.objectContaining({ type: "turn_finished", turn }),
    ]);
    expect(await userTexts(commandLog)).toEqual(["run after idle"]);
    collected.stop();
    await engine.close(session.sessionId);
  }, 20_000);

  it("grants the full initTimeoutMs budget from the first user message rather than launch", async () => {
    engine = makeEngine(
      { FAKE_CLAUDE_LAZY_INIT: "1", FAKE_CLAUDE_INIT_DELAY_MS: "400" },
      { initTimeoutMs: 800 },
    );
    const session = await engine.startSession(baseSpec("worker-lazy-budget"));
    const collected = collect(engine, session.sessionId);

    // startSession already spent ~initTimeoutMs in the eager probe; idling past
    // initTimeoutMs again puts process age well beyond a launch-based deadline.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(sessionFailures(collected.events)).toHaveLength(0);

    const turn = { turnId: "turn-lazy-2", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "delayed init", turn });
    await collected.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    expect(sessionFailures(collected.events)).toHaveLength(0);
    expect(turnFinished(collected.events).at(-1)).toMatchObject({
      type: "turn_finished",
      turn,
    });
    collected.stop();
    await engine.close(session.sessionId);
  }, 20_000);

  it("times out from the first prompt with full budget after a long idle in NO_INIT mode", async () => {
    engine = makeEngine({ FAKE_CLAUDE_NO_INIT: "1" }, { initTimeoutMs: 300, abortTimeoutMs: 500 });
    const session = await engine.startSession(baseSpec("worker-no-init-idle"));
    const collected = collect(engine, session.sessionId);

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sessionFailures(collected.events)).toHaveLength(0);

    const turn = { turnId: "turn-noinit-1", taskId: "task-1", executionAttempt: 1 };
    const promptAt = Date.now();
    await engine.prompt(session.sessionId, { text: "[hold] work", turn });
    const timedOutProc = internalCliProcess(engine, session.sessionId);
    await collected.waitFor((events) => events.some((event) => event.type === "session_failed"));
    const elapsed = Date.now() - promptAt;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    const failure = sessionFailures(collected.events)[0]!;
    expect(failure.message).toContain("初始化超时");
    expect(failure.message).toContain("300");
    expect(failure.turn).toEqual(turn);

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(sessionFailures(collected.events)).toHaveLength(1);
    expect(turnFinished(collected.events)).toHaveLength(0);
    // Watchdog kill is fire-and-forget; await child exit so Windows releases cwd.
    await timedOutProc?.killTreeAndWait(3000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    collected.stop();
    await engine.close(session.sessionId);
  }, 20_000);

  it("restarts init watchdog state on a rebuilt CLI process after abort kill", async () => {
    const childEnv: NodeJS.ProcessEnv = {
      FAKE_CLAUDE_ARGS_LOG: argsLog,
      FAKE_CLAUDE_ENV_LOG: envLog,
      FAKE_CLAUDE_COMMAND_LOG: commandLog,
      FAKE_CLAUDE_LAZY_INIT: "1",
    };
    engine = new ClaudeCodeEngine({
      sessionRoot,
      claudeBinary: process.execPath,
      argsPrefix: [fakeClaude],
      offlineMcpServerPath,
      env: childEnv,
      initTimeoutMs: 250,
      abortTimeoutMs: 150,
    });
    const session = await engine.startSession(baseSpec("worker-restart-watchdog"));
    const collected = collect(engine, session.sessionId);

    const turn1 = { turnId: "turn-1", taskId: "task-1", executionAttempt: 1 };
    await engine.prompt(session.sessionId, { text: "[hang] work", turn: turn1 });
    await collected.waitFor((events) => events.some((event) => event.type === "text_delta"));
    await engine.abort(session.sessionId, turn1);
    expect(turnFinished(collected.events)).toHaveLength(1);
    expect(sessionFailures(collected.events)).toHaveLength(0);

    // Next CLI process never emits init; the previous process's `initialized`
    // flag and first-message timestamp must not leak into it.
    delete childEnv.FAKE_CLAUDE_LAZY_INIT;
    childEnv.FAKE_CLAUDE_NO_INIT = "1";
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sessionFailures(collected.events)).toHaveLength(0);

    const turn2 = { turnId: "turn-2", taskId: "task-1", executionAttempt: 2 };
    await engine.prompt(session.sessionId, { text: "[hold] work", turn: turn2 });
    const secondProc = internalCliProcess(engine, session.sessionId);
    await collected.waitFor((events) => sessionFailures(events).length > 0);
    const failure = sessionFailures(collected.events)[0]!;
    expect(failure.message).toContain("初始化超时");
    expect(failure.message).toContain("250");
    expect(failure.turn).toEqual(turn2);
    expect(turnFinished(collected.events)).toHaveLength(1);

    const manifest = JSON.parse(
      await readFile(path.join(sessionRoot, "worker-restart-watchdog", "session.json"), "utf8"),
    ) as { sessionId: string };
    expect(manifest.sessionId).not.toBe(session.sessionId);
    await secondProc?.killTreeAndWait(3000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    collected.stop();
    await engine.close(session.sessionId);
  }, 20_000);

  it("clears the first-message watchdog when the first writeLine fails", async () => {
    engine = makeEngine({ FAKE_CLAUDE_LAZY_INIT: "1" }, { initTimeoutMs: 200 });
    const session = await engine.startSession(baseSpec("worker-first-write-fail"));
    const collected = collect(engine, session.sessionId);

    type InternalProcess = {
      writeLine: (record: Record<string, unknown>) => Promise<void>;
    };
    const internal = (
      engine as unknown as {
        sessions: Map<
          string,
          {
            process: InternalProcess | null;
            initWatchdog: NodeJS.Timeout | null;
            initFirstMessageAt: number | null;
          }
        >;
      }
    ).sessions.get(session.sessionId)!;
    const proc = internal.process!;
    const originalWriteLine = proc.writeLine.bind(proc);
    proc.writeLine = async () => {
      throw new Error("simulated stdin write failure");
    };

    const turn1 = { turnId: "turn-fail-1", taskId: "task-1", executionAttempt: 1 };
    await expect(engine.prompt(session.sessionId, { text: "run", turn: turn1 })).rejects.toThrow(
      "simulated stdin write failure",
    );
    proc.writeLine = originalWriteLine;
    expect(internal.initWatchdog).toBeNull();
    expect(internal.initFirstMessageAt).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(sessionFailures(collected.events)).toHaveLength(0);

    const turn2 = { turnId: "turn-fail-2", taskId: "task-1", executionAttempt: 2 };
    await engine.prompt(session.sessionId, { text: "run retry", turn: turn2 });
    await collected.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    expect(sessionFailures(collected.events)).toHaveLength(0);
    expect(turnFinished(collected.events).at(-1)).toMatchObject({
      type: "turn_finished",
      turn: turn2,
    });
    collected.stop();
    await engine.close(session.sessionId);
  }, 20_000);

  it("validates the configured Claude Code binary before spawning", async () => {
    const invalidBinaries = [
      "relative-claude.exe",
      path.join(root, "missing-claude.exe"),
      workspace,
    ];
    for (const claudeBinary of invalidBinaries) {
      const special = makeEngine({}, { claudeBinary });
      try {
        await expect(special.startSession(baseSpec("worker-bad-bin"))).rejects.toThrow(
          /可执行文件无效/,
        );
      } finally {
        await special.dispose();
      }
    }
    const previous = process.env.AGENT_IN_BOX_CLAUDE_BINARY;
    process.env.AGENT_IN_BOX_CLAUDE_BINARY = "relative-claude.exe";
    const envEngine = new ClaudeCodeEngine({
      sessionRoot,
      argsPrefix: [fakeClaude],
      offlineMcpServerPath,
      env: { FAKE_CLAUDE_ARGS_LOG: argsLog, FAKE_CLAUDE_COMMAND_LOG: commandLog },
    });
    try {
      await expect(envEngine.startSession(baseSpec("worker-bad-env-bin"))).rejects.toThrow(
        /AGENT_IN_BOX_CLAUDE_BINARY/,
      );
    } finally {
      if (previous === undefined) delete process.env.AGENT_IN_BOX_CLAUDE_BINARY;
      else process.env.AGENT_IN_BOX_CLAUDE_BINARY = previous;
      await envEngine.dispose();
    }
  });

  it("deletes the MCP config even when closing the process throws", async () => {
    const session = await engine.startSession(baseSpec("worker-close-error"));
    const configPath = path.join(sessionRoot, "worker-close-error", "mcp-offline.json");
    await expect(access(configPath)).resolves.toBeUndefined();
    const internal = engine as unknown as {
      sessions: Map<string, { process: { close: () => Promise<void> } | null }>;
    };
    const record = internal.sessions.get(session.sessionId);
    expect(record?.process).toBeTruthy();
    record!.process!.close = () => Promise.reject(new Error("close boom"));
    await expect(engine.close(session.sessionId)).rejects.toThrow("close boom");
    await expect(access(configPath)).rejects.toBeTruthy();
  });

  it("deletes MCP configs on dispose even when a process close throws", async () => {
    const session = await engine.startSession(baseSpec("worker-dispose-error"));
    const configPath = path.join(sessionRoot, "worker-dispose-error", "mcp-offline.json");
    const internal = engine as unknown as {
      sessions: Map<string, { process: { close: () => Promise<void> } | null }>;
    };
    internal.sessions.get(session.sessionId)!.process!.close = () =>
      Promise.reject(new Error("dispose close boom"));
    await engine.dispose();
    await expect(access(configPath)).rejects.toBeTruthy();
  });

  it("archives the session id and natively resumes it with --resume", async () => {
    const spec = baseSpec("worker-resume");
    const session = await engine.startSession(spec);
    const first = collect(engine, session.sessionId);
    await engine.prompt(session.sessionId, { text: "run" });
    await first.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    first.stop();

    const archive = await engine.archive(session.sessionId);
    expect(archive.archiveRef).toBe(session.sessionId);
    expect(archive.summary).toBe("working");
    await expect(
      access(path.join(sessionRoot, "worker-resume", "mcp-offline.json")),
    ).rejects.toBeTruthy();

    const resumed = await engine.resume(archive.archiveRef, spec);
    expect(resumed.mode).toBe("native");
    expect(resumed.sessionId).toBe(session.sessionId);
    expect(resumed.archiveRef).toBe(session.sessionId);
    const resumedArgs = await waitForJson<{ args: string[] }>(
      argsLog,
      (value) => Array.isArray(value.args) && value.args.includes("--resume"),
    );
    expect(resumedArgs.args).toContain("--resume");
    expect(resumedArgs.args[resumedArgs.args.indexOf("--resume") + 1]).toBe(session.sessionId);
    expect(resumedArgs.args).not.toContain("--session-id");

    const second = collect(engine, resumed.sessionId);
    await engine.prompt(resumed.sessionId, { text: "run" });
    await second.waitFor((events) => events.some((event) => event.type === "turn_finished"));
    second.stop();
    await engine.close(resumed.sessionId);

    await expect(engine.resume("not-a-uuid", spec)).rejects.toThrow("会话归档引用无效");
    await expect(engine.resume("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", spec)).rejects.toThrow(
      "会话归档不存在或不可恢复",
    );
  });
});

describe("resolveClaudeBinary", () => {
  let directory: string;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("prefers AGENT_IN_BOX_CLAUDE_BINARY and requires an absolute existing file", async () => {
    directory = await mkdtemp(path.join(tmpdir(), "aib-claude-bin-"));
    const exe = path.join(directory, "claude-fixed.exe");
    await writeFile(exe, "stub");
    expect(resolveClaudeBinary({ AGENT_IN_BOX_CLAUDE_BINARY: exe })).toBe(exe);
    expect(resolveClaudeBinary({ AGENT_IN_BOX_CLAUDE_BINARY: "claude-fixed.exe" })).toBeNull();
    expect(
      resolveClaudeBinary({ AGENT_IN_BOX_CLAUDE_BINARY: path.join(directory, "missing.exe") }),
    ).toBeNull();
    expect(resolveClaudeBinary({ AGENT_IN_BOX_CLAUDE_BINARY: directory })).toBeNull();
  });

  it("finds the real executable on PATH instead of a Windows shim", async () => {
    directory = await mkdtemp(path.join(tmpdir(), "aib-claude-path-"));
    if (process.platform === "win32") {
      const npmDir = path.join(directory, "node_modules", "@anthropic-ai", "claude-code", "bin");
      await mkdir(npmDir, { recursive: true });
      const exe = path.join(npmDir, "claude.exe");
      await writeFile(exe, "stub");
      const shim = path.join(directory, "claude.cmd");
      await writeFile(
        shim,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      );
      expect(resolveClaudeBinary({ PATH: directory })).toBe(exe);
      expect(resolveClaudeBinary({ AGENT_IN_BOX_CLAUDE_BINARY: shim })).toBe(exe);
    } else {
      const exe = path.join(directory, "claude");
      await writeFile(exe, "#!/bin/sh\n");
      expect(resolveClaudeBinary({ PATH: directory })).toBe(exe);
    }
    expect(resolveClaudeBinary({ PATH: path.join(directory, "missing") })).toBeNull();
  });
});
