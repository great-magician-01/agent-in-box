import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  PiWorkerEngine,
  WORKER_RPC_PROTOCOL_VERSION,
  WorkerRpcClient,
  WorkerRpcError,
  WorkerRpcServer,
  type WorkerEngine,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "./index";

const GiB = 1024 ** 3;
const TOKEN = "rpc-token-memory-admission";

const subagentExtensionPath = fileURLToPath(
  new URL("../extensions/subagent-extension.js", import.meta.url),
);
const fakeSubagentPi = fileURLToPath(new URL("./testing/fake-subagent-pi.mjs", import.meta.url));

class RecordingEngine implements WorkerEngine {
  readonly type = "pi-rpc";
  readonly startedSpecs: WorkerSessionSpec[] = [];
  readonly resumedSpecs: WorkerSessionSpec[] = [];
  private nextId = 1;

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startedSpecs.push(spec);
    return { sessionId: `started-${this.nextId++}` };
  }

  async resume(
    _archiveRef: string,
    spec?: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: "native" | "summary" }> {
    if (spec) this.resumedSpecs.push(spec);
    return { sessionId: `resumed-${this.nextId++}`, mode: "native" };
  }

  async prompt(): Promise<void> {}

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(): Promise<void> {}

  async close(): Promise<void> {}

  subscribe(): () => void {
    return () => undefined;
  }

  async archive(sessionId: string): Promise<{ archiveRef: string; summary: string }> {
    return { archiveRef: `/guest/${sessionId}.jsonl`, summary: "summary" };
  }
}

function sessionSpec(workspacePath: string, workerId = "worker-1"): WorkerSessionSpec {
  return {
    workerId,
    projectId: "project-1",
    vmId: "vm-1",
    workspacePath,
    engineType: "pi-rpc",
    engineVersion: PI_ENGINE_VERSION,
    sessionVersion: PI_SESSION_FORMAT_VERSION,
    systemPrompt: "test",
    capabilities: ["computer_use"],
  };
}

describe("Worker RPC target memory admission", () => {
  let root: string;
  let tokenFile: string;
  let engine: RecordingEngine;
  let server: WorkerRpcServer | null = null;
  let client: WorkerRpcClient;
  let baseUrl: string;
  let availableBytes: number | null;
  let readCalls: number;

  async function startServer(useRealTelemetry = false): Promise<void> {
    engine = new RecordingEngine();
    server = new WorkerRpcServer({
      engine,
      tokenFile,
      host: "127.0.0.1",
      port: 0,
      ...(useRealTelemetry
        ? {}
        : {
            readAvailableMemoryBytes: () => {
              readCalls += 1;
              return availableBytes;
            },
          }),
    });
    const listening = await server.start();
    baseUrl = `http://127.0.0.1:${listening.port}`;
    client = new WorkerRpcClient({ baseUrl, tokenFile });
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-memory-admission-"));
    tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    availableBytes = 16 * GiB;
    readCalls = 0;
    await startServer();
  });

  afterEach(async () => {
    await server?.close();
    server = null;
    await rm(root, { recursive: true, force: true });
  });

  it("refuses startSession and resume before touching the engine when memory is insufficient", async () => {
    availableBytes = 5 * GiB;
    const spec: WorkerSessionSpec = {
      ...sessionSpec(root),
      memoryAdmission: { estimateBytes: 4 * GiB, reserveBytes: 2 * GiB },
    };

    const startError = await client.startSession(spec).catch((error: unknown) => error);
    expect(startError).toBeInstanceOf(WorkerRpcError);
    expect(startError).toMatchObject({
      status: 409,
      code: "insufficient_memory",
      retryable: false,
    });
    expect((startError as Error).message).toContain("目标可用内存不足");
    expect(engine.startedSpecs).toHaveLength(0);

    const resumeError = await client
      .resume("/guest/archive.jsonl", spec)
      .catch((error: unknown) => error);
    expect(resumeError).toBeInstanceOf(WorkerRpcError);
    expect(resumeError).toMatchObject({
      status: 409,
      code: "insufficient_memory",
      retryable: false,
    });
    expect(engine.resumedSpecs).toHaveLength(0);

    // With headroom both paths succeed and forward the policy to the engine.
    availableBytes = 6 * GiB;
    const started = await client.startSession({ ...spec, workerId: "worker-start" });
    expect(started.status).toBe("active");
    const resumed = await client.resume("/guest/archive.jsonl", {
      ...spec,
      workerId: "worker-resume",
    });
    expect(resumed.mode).toBe("native");
    expect(engine.startedSpecs).toHaveLength(1);
    expect(engine.resumedSpecs).toHaveLength(1);
  });

  it("allows exact fit (available - reserve === estimate) and refuses one byte less", async () => {
    availableBytes = 8 * GiB;
    const fitting: WorkerSessionSpec = {
      ...sessionSpec(root, "worker-fit"),
      memoryAdmission: { estimateBytes: 6 * GiB, reserveBytes: 2 * GiB },
    };
    await expect(client.startSession(fitting)).resolves.toMatchObject({ status: "active" });
    await expect(
      client.resume("/guest/archive.jsonl", { ...fitting, workerId: "worker-fit-resume" }),
    ).resolves.toMatchObject({ mode: "native" });

    const short: WorkerSessionSpec = {
      ...fitting,
      workerId: "worker-short",
      memoryAdmission: { estimateBytes: 6 * GiB + 1, reserveBytes: 2 * GiB },
    };
    await expect(client.startSession(short)).rejects.toMatchObject({
      status: 409,
      code: "insufficient_memory",
    });
    await expect(
      client.resume("/guest/archive.jsonl", { ...short, workerId: "worker-short-resume" }),
    ).rejects.toMatchObject({ status: 409, code: "insufficient_memory" });
    expect(engine.startedSpecs).toHaveLength(1);
    expect(engine.resumedSpecs).toHaveLength(1);
  });

  it("refuses when reserve alone exceeds available memory", async () => {
    availableBytes = 1 * GiB;
    await expect(
      client.startSession({
        ...sessionSpec(root),
        memoryAdmission: { estimateBytes: 1, reserveBytes: 2 * GiB },
      }),
    ).rejects.toMatchObject({ status: 409, code: "insufficient_memory" });
    expect(engine.startedSpecs).toHaveLength(0);
  });

  it("keeps legacy hosts working without memoryAdmission and never samples memory for them", async () => {
    availableBytes = 0;
    await expect(client.handshake()).resolves.toMatchObject({
      protocolVersion: WORKER_RPC_PROTOCOL_VERSION,
      compatible: true,
    });
    await expect(client.startSession(sessionSpec(root, "legacy-start"))).resolves.toMatchObject({
      status: "active",
    });
    await expect(
      client.resume("/guest/archive.jsonl", sessionSpec(root, "legacy-resume")),
    ).resolves.toMatchObject({ mode: "native" });
    expect(readCalls).toBe(0);
  });

  it("treats estimateBytes 0 as unmeasured and skips unavailable target telemetry", async () => {
    availableBytes = 0;
    await expect(
      client.startSession({
        ...sessionSpec(root, "unmeasured"),
        memoryAdmission: { estimateBytes: 0, reserveBytes: 64 * GiB },
      }),
    ).resolves.toMatchObject({ status: "active" });
    expect(readCalls).toBe(0);

    availableBytes = null;
    await expect(
      client.startSession({
        ...sessionSpec(root, "no-telemetry-start"),
        memoryAdmission: { estimateBytes: 8 * GiB, reserveBytes: 2 * GiB },
      }),
    ).resolves.toMatchObject({ status: "active" });
    await expect(
      client.resume("/guest/archive.jsonl", {
        ...sessionSpec(root, "no-telemetry-resume"),
        memoryAdmission: { estimateBytes: 8 * GiB, reserveBytes: 2 * GiB },
      }),
    ).resolves.toMatchObject({ mode: "native" });
    expect(readCalls).toBe(2);
  });

  it("rejects malformed memoryAdmission payloads with 400 without starting anything", async () => {
    const invalidValues: unknown[] = [
      null,
      [],
      "4GiB",
      { estimateBytes: -1, reserveBytes: 0 },
      { estimateBytes: 1, reserveBytes: -1 },
      { estimateBytes: 1 },
      { reserveBytes: 1 },
      { estimateBytes: "1", reserveBytes: 0 },
      { estimateBytes: 1, reserveBytes: null },
    ];
    for (const value of invalidValues) {
      const response = await fetch(`${baseUrl}/v1/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          spec: { ...sessionSpec(root), memoryAdmission: value },
        }),
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("bad_request");
    }

    // 1e400 parses to Infinity in JSON; must also be rejected.
    const rawResponse = await fetch(`${baseUrl}/v1/sessions/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: `{"archiveRef":"/guest/a.jsonl","spec":${JSON.stringify(sessionSpec(root)).slice(
        0,
        -1,
      )},"memoryAdmission":{"estimateBytes":1e400,"reserveBytes":0}}}`,
    });
    expect(rawResponse.status).toBe(400);
    expect(engine.startedSpecs).toHaveLength(0);
    expect(engine.resumedSpecs).toHaveLength(0);
    expect(readCalls).toBe(0);
  });

  it("runs admission before starting model proxy or offline sinks", async () => {
    availableBytes = 1 * GiB;
    const spec: WorkerSessionSpec = {
      ...sessionSpec(root),
      capabilities: ["remote_workspace", "offline"],
      modelDirect: {
        baseUrl: "https://gateway.example.com/v1",
        api: "openai-completions",
        provider: "gw",
        model: "model-1",
        credential: "sk-offline-secret",
      },
      offline: { budgetMs: 60_000 },
      memoryAdmission: { estimateBytes: 4 * GiB, reserveBytes: 1 * GiB },
    };
    await expect(client.startSession(spec)).rejects.toMatchObject({
      status: 409,
      code: "insufficient_memory",
    });
    expect(engine.startedSpecs).toHaveLength(0);
  });

  it("enforces admission with real OS telemetry when no override is configured", async () => {
    await server?.close();
    await startServer(true);
    await expect(
      client.startSession({
        ...sessionSpec(root, "real-refuse"),
        memoryAdmission: { estimateBytes: Number.MAX_SAFE_INTEGER, reserveBytes: 0 },
      }),
    ).rejects.toMatchObject({ status: 409, code: "insufficient_memory" });
    await expect(
      client.startSession({
        ...sessionSpec(root, "real-allow"),
        memoryAdmission: { estimateBytes: 1, reserveBytes: 0 },
      }),
    ).resolves.toMatchObject({ status: "active" });
    expect(engine.startedSpecs).toHaveLength(1);
  });
});

const FAKE_PI_ENV_SCRIPT = `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const sessionDir = args[args.indexOf("--session-dir") + 1] || "/tmp";
const resumed = args.includes("--session");
const workerName = args[args.indexOf("--name") + 1] || "worker";
const sessionFile = resumed
  ? args[args.indexOf("--session") + 1]
  : path.join(sessionDir, workerName + ".jsonl");
fs.mkdirSync(sessionDir, { recursive: true });
if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, "");
if (process.env.TEST_ENV_DUMP) {
  fs.appendFileSync(
    process.env.TEST_ENV_DUMP,
    JSON.stringify({
      workerName,
      resumed,
      memoryAdmission: process.env.AGENT_IN_BOX_MEMORY_ADMISSION ?? null,
    }) + "\\n",
  );
}
function respond(command, data) {
  process.stdout.write(JSON.stringify({
    id: command.id,
    type: "response",
    command: command.type,
    success: true,
    data,
  }) + "\\n");
}
process.stdin.on("data", (chunk) => {
  for (const line of chunk.toString("utf8").split("\\n")) {
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    if (command.type === "get_state") {
      respond(command, { sessionId: "session-" + workerName, sessionFile });
    } else if (command.type === "get_last_assistant_text") {
      respond(command, { text: "summary" });
    } else {
      respond(command, {});
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

describe("PiWorkerEngine memoryAdmission propagation", () => {
  let root: string;
  let fakePi: string;
  let envDump: string;
  let previousAmbient: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-pi-memory-admission-"));
    fakePi = path.join(root, "fake-pi-env.mjs");
    envDump = path.join(root, "pi-env-dump.jsonl");
    await writeFile(fakePi, FAKE_PI_ENV_SCRIPT, "utf8");
    previousAmbient = process.env.AGENT_IN_BOX_MEMORY_ADMISSION;
  });

  afterEach(async () => {
    if (previousAmbient === undefined) delete process.env.AGENT_IN_BOX_MEMORY_ADMISSION;
    else process.env.AGENT_IN_BOX_MEMORY_ADMISSION = previousAmbient;
    await rm(root, { recursive: true, force: true });
  });

  async function readDump(): Promise<
    Array<{ workerName: string; resumed: boolean; memoryAdmission: string | null }>
  > {
    const content = await readFile(envDump, "utf8");
    return content
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            workerName: string;
            resumed: boolean;
            memoryAdmission: string | null;
          },
      );
  }

  it("passes policy on start and resume and clears it for legacy specs", async () => {
    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = JSON.stringify({
      estimateBytes: 999,
      reserveBytes: 999,
    });
    const engine = new PiWorkerEngine({
      sessionRoot: path.join(root, "sessions"),
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      subagentExtensionPath: subagentExtensionPath,
      env: { ...process.env, TEST_ENV_DUMP: envDump },
    });
    try {
      const policy = { estimateBytes: 512 * GiB, reserveBytes: 2 * GiB };
      const started = await engine.startSession({
        ...sessionSpec(root, "worker-policy"),
        memoryAdmission: policy,
      });
      const legacy = await engine.startSession(sessionSpec(root, "worker-legacy"));

      const archived = await engine.archive(started.sessionId);
      await engine.resume(archived.archiveRef, {
        ...sessionSpec(root, "worker-policy"),
        memoryAdmission: { estimateBytes: 1 * GiB, reserveBytes: 256 },
      });
      await engine.close(legacy.sessionId);

      const entries = await readDump();
      const first = entries.find((entry) => entry.workerName === "worker-policy" && !entry.resumed);
      const second = entries.find((entry) => entry.workerName === "worker-legacy");
      const resumedEntry = entries.find((entry) => entry.resumed);
      expect(first && JSON.parse(first.memoryAdmission ?? "null")).toEqual(policy);
      expect(second?.memoryAdmission).toBe("");
      expect(resumedEntry?.memoryAdmission && JSON.parse(resumedEntry.memoryAdmission)).toEqual({
        estimateBytes: 1 * GiB,
        reserveBytes: 256,
      });
    } finally {
      await engine.dispose();
    }
  });
});

interface SubagentTool {
  execute(
    id: string,
    params: {
      agent?: string;
      task?: string;
      tasks?: Array<{ agent: string; task: string }>;
      chain?: Array<{ agent: string; task: string }>;
    },
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: {
      cwd: string;
      model: { provider: string; id: string };
      thinkingLevel: string;
    },
  ): Promise<{
    details: {
      mode: string;
      results: Array<{ agent: string; status: string; errorMessage: string | null }>;
      isError: boolean;
    };
  }>;
}

const SUBAGENT_ENV_KEYS = [
  "AGENT_IN_BOX_SUBAGENT_CHILD_ARGS",
  "AGENT_IN_BOX_PI_SCRIPT",
  "AGENT_IN_BOX_PI_BINARY",
  "AGENT_IN_BOX_MEMORY_ADMISSION",
  "FAKE_SUBAGENT_LOG_DIR",
] as const;

describe("subagent-extension target-local memory admission", () => {
  let root: string;
  let childrenDir: string;
  let tool: SubagentTool;
  let previousEnv: Record<(typeof SUBAGENT_ENV_KEYS)[number], string | undefined>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-subagent-memory-"));
    childrenDir = path.join(root, "children");
    await mkdir(childrenDir, { recursive: true });
    previousEnv = Object.fromEntries(
      SUBAGENT_ENV_KEYS.map((key) => [key, process.env[key]]),
    ) as Record<(typeof SUBAGENT_ENV_KEYS)[number], string | undefined>;
    process.env.AGENT_IN_BOX_PI_SCRIPT = fakeSubagentPi;
    process.env.AGENT_IN_BOX_PI_BINARY = process.execPath;
    process.env.FAKE_SUBAGENT_LOG_DIR = childrenDir;
    process.env.AGENT_IN_BOX_SUBAGENT_CHILD_ARGS = JSON.stringify(["--no-extensions", "--no-mcp"]);
    delete process.env.AGENT_IN_BOX_MEMORY_ADMISSION;

    const { default: register } = (await import(pathToFileURL(subagentExtensionPath).href)) as {
      default: (pi: unknown) => void;
    };
    let registered: SubagentTool | undefined;
    register({
      on: () => undefined,
      registerTool: (definition: SubagentTool) => {
        registered = definition;
      },
    });
    if (!registered) throw new Error("subagent tool was not registered");
    tool = registered;
  });

  afterEach(async () => {
    for (const key of SUBAGENT_ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  function runSingle(params: { agent: string; task: string }): ReturnType<SubagentTool["execute"]> {
    return tool.execute("call-1", params, undefined, undefined, {
      cwd: root,
      model: { provider: "mock", id: "mock-model" },
      thinkingLevel: "low",
    });
  }

  it("spawns children when policy is unset, empty (legacy), or fits available memory", async () => {
    await expect(runSingle({ agent: "scout", task: "one" })).resolves.toMatchObject({
      details: { isError: false, results: [{ status: "completed" }] },
    });

    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = "";
    await expect(runSingle({ agent: "scout", task: "two" })).resolves.toMatchObject({
      details: { isError: false },
    });

    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = JSON.stringify({
      estimateBytes: 1,
      reserveBytes: 0,
    });
    await expect(runSingle({ agent: "scout", task: "three" })).resolves.toMatchObject({
      details: { isError: false },
    });
    expect(await readdir(childrenDir)).toHaveLength(3);
  });

  it("refuses locally without spawning a child process when memory is insufficient", async () => {
    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = JSON.stringify({
      estimateBytes: Number.MAX_SAFE_INTEGER,
      reserveBytes: 0,
    });
    const result = await runSingle({ agent: "worker", task: "heavy task" });
    expect(result.details.isError).toBe(true);
    expect(result.details.results[0]?.status).toBe("failed");
    expect(result.details.results[0]?.errorMessage).toContain("目标可用内存不足");
    expect(await readdir(childrenDir)).toHaveLength(0);
  });

  it("refuses when reserveBytes alone exceeds target available memory", async () => {
    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = JSON.stringify({
      estimateBytes: 1,
      reserveBytes: Number.MAX_SAFE_INTEGER,
    });
    const result = await runSingle({ agent: "planner", task: "plan" });
    expect(result.details.isError).toBe(true);
    expect(result.details.results[0]?.status).toBe("failed");
    expect(await readdir(childrenDir)).toHaveLength(0);
  });

  it("treats estimateBytes 0 as unmeasured even with a huge reserve", async () => {
    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = JSON.stringify({
      estimateBytes: 0,
      reserveBytes: Number.MAX_SAFE_INTEGER,
    });
    const result = await runSingle({ agent: "scout", task: "unmeasured" });
    expect(result.details.isError).toBe(false);
    expect(result.details.results[0]?.status).toBe("completed");
    expect(await readdir(childrenDir)).toHaveLength(1);
  });

  it("checks every parallel task and every chain step locally", async () => {
    process.env.AGENT_IN_BOX_MEMORY_ADMISSION = JSON.stringify({
      estimateBytes: Number.MAX_SAFE_INTEGER,
      reserveBytes: 0,
    });
    const parallel = await tool.execute(
      "call-parallel",
      {
        tasks: [
          { agent: "scout", task: "one" },
          { agent: "planner", task: "two" },
          { agent: "reviewer", task: "three" },
        ],
      },
      undefined,
      undefined,
      { cwd: root, model: { provider: "mock", id: "mock-model" }, thinkingLevel: "low" },
    );
    expect(parallel.details.isError).toBe(true);
    expect(parallel.details.results).toHaveLength(3);
    for (const child of parallel.details.results) {
      expect(child.status).toBe("failed");
      expect(child.errorMessage).toContain("目标可用内存不足");
    }
    expect(await readdir(childrenDir)).toHaveLength(0);

    const chain = await tool.execute(
      "call-chain",
      {
        chain: [
          { agent: "scout", task: "first" },
          { agent: "reviewer", task: "second {previous}" },
        ],
      },
      undefined,
      undefined,
      { cwd: root, model: { provider: "mock", id: "mock-model" }, thinkingLevel: "low" },
    );
    expect(chain.details.isError).toBe(true);
    expect(chain.details.results).toHaveLength(1);
    expect(chain.details.results[0]?.status).toBe("failed");
    expect(await readdir(childrenDir)).toHaveLength(0);
  });

  it("rejects malformed AGENT_IN_BOX_MEMORY_ADMISSION without spawning a child", async () => {
    for (const raw of [
      "not-json",
      "null",
      "[]",
      "{}",
      '{"estimateBytes":-1,"reserveBytes":0}',
      '{"estimateBytes":"10","reserveBytes":0}',
    ]) {
      process.env.AGENT_IN_BOX_MEMORY_ADMISSION = raw;
      await expect(runSingle({ agent: "scout", task: "check" })).rejects.toThrow(
        "AGENT_IN_BOX_MEMORY_ADMISSION",
      );
      expect(await readdir(childrenDir)).toHaveLength(0);
    }
  });
});
