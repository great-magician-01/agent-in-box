import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actionIdFor } from "../extensions/workspace-ops.js";

interface RegisteredTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  promptSnippet?: string;
  promptGuidelines?: string[];
  execute(
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: string; text?: string; data?: string }>; details?: unknown }>;
}

interface MockPi {
  tools: Map<string, RegisteredTool>;
  handlers: Record<string, (...args: unknown[]) => unknown>;
  registerTool(tool: RegisteredTool): void;
  on(event: string, handler: (...args: unknown[]) => unknown): void;
}

const workspaceEnvKeys = [
  "AGENT_IN_BOX_WORKSPACE_URL",
  "AGENT_IN_BOX_WORKSPACE_TOKEN",
  "AGENT_IN_BOX_WORKSPACE_ALLOW_IMAGES",
] as const;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const piPackageDir = path.join(
  repoRoot,
  "release",
  "router-runtime",
  "pi",
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
);
const piIndexPath = path.join(piPackageDir, "dist", "index.js");
const piLoaderPath = path.join(piPackageDir, "dist", "core", "extensions", "loader.js");
const piValidationPath = path.join(
  repoRoot,
  "release",
  "router-runtime",
  "pi",
  "node_modules",
  "@earendil-works",
  "pi-ai",
  "dist",
  "utils",
  "validation.js",
);
const hasPiDist =
  existsSync(piIndexPath) && existsSync(piLoaderPath) && existsSync(piValidationPath);

const extensionPath = fileURLToPath(
  new URL("../extensions/workspace-extension.js", import.meta.url),
);

let savedEnv: Record<string, string | undefined>;
let server: Server | null = null;
let files: Map<string, Buffer>;
let brokerCalls: Array<{ url: string; body: Record<string, unknown>; auth?: string | undefined }>;
let bashBodies: Array<Record<string, unknown>>;

beforeEach(() => {
  savedEnv = Object.fromEntries(workspaceEnvKeys.map((key) => [key, process.env[key]]));
  files = new Map();
  brokerCalls = [];
  bashBodies = [];
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server) {
    const active = server;
    server = null;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
      active.closeAllConnections?.();
    });
  }
});

function createMockPi(): MockPi {
  const mock: MockPi = {
    tools: new Map(),
    handlers: {},
    registerTool(tool) {
      mock.tools.set(tool.name, tool);
    },
    on(event, handler) {
      mock.handlers[event] = handler;
    },
  };
  return mock;
}

async function startMockWorkspaceBroker(): Promise<string> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const url = req.url ?? "";
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      brokerCalls.push({ url, body, auth: req.headers.authorization });
      if (req.headers.authorization !== "Bearer ws-ext-token") {
        respondJson(res, 401, {
          ok: false,
          error: { code: "unauthorized", message: "invalid workspace token" },
        });
        return;
      }
      handleBrokerRoute(url, body, res);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.AGENT_IN_BOX_WORKSPACE_URL = baseUrl;
  process.env.AGENT_IN_BOX_WORKSPACE_TOKEN = "ws-ext-token";
  process.env.AGENT_IN_BOX_WORKSPACE_ALLOW_IMAGES = "1";
  return baseUrl;
}

function respondJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function handleBrokerRoute(url: string, body: Record<string, unknown>, res: ServerResponse): void {
  const p = typeof body.path === "string" ? body.path : "";
  switch (url) {
    case "/v1/bash": {
      bashBodies.push(body);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        JSON.stringify({
          type: "data",
          stream: "stdout",
          data: Buffer.from(`ran:${body.command}`, "utf8").toString("base64"),
        }) + "\n",
      );
      res.end(
        JSON.stringify({ type: "exit", exitCode: 0, timedOut: false, aborted: false }) + "\n",
      );
      return;
    }
    case "/v1/fs/stat": {
      const content = files.get(p);
      const isDir = content === undefined && [...files.keys()].some((k) => k.startsWith(p + "/"));
      respondJson(res, 200, {
        ok: true,
        exists: content !== undefined || isDir,
        isDirectory: isDir,
      });
      return;
    }
    case "/v1/fs/access": {
      if (body.write === true) {
        if (!files.has(p)) {
          respondJson(res, 404, {
            ok: false,
            error: { code: "not_found", message: `missing ${p}` },
          });
          return;
        }
      }
      respondJson(res, 200, { ok: true });
      return;
    }
    case "/v1/fs/read": {
      const content = files.get(p);
      if (!content) {
        respondJson(res, 404, { ok: false, error: { code: "not_found", message: "missing file" } });
        return;
      }
      respondJson(res, 200, {
        ok: true,
        dataBase64: content.toString("base64"),
        sha256: createHash("sha256").update(content).digest("hex"),
      });
      return;
    }
    case "/v1/fs/mkdir":
      respondJson(res, 200, { ok: true });
      return;
    case "/v1/fs/write": {
      if (typeof body.expectedSha256 === "string") {
        const current = files.get(p);
        const currentHash = current ? createHash("sha256").update(current).digest("hex") : null;
        if (currentHash !== body.expectedSha256) {
          respondJson(res, 409, {
            ok: false,
            error: { code: "hash_conflict", message: "file changed since read" },
          });
          return;
        }
      }
      files.set(p, Buffer.from(String(body.content), "utf8"));
      respondJson(res, 200, {
        ok: true,
        sha256: createHash("sha256").update(files.get(p)!).digest("hex"),
      });
      return;
    }
    case "/v1/fs/readdir":
      respondJson(res, 200, { ok: true, entries: ["a.txt", "sub"] });
      return;
    case "/v1/fs/find":
      respondJson(res, 200, { ok: true, paths: [`${p.replace(/\/$/, "")}/a.ts`] });
      return;
    case "/v1/fs/grep":
      respondJson(res, 200, {
        ok: true,
        outputLines: ["src/a.ts:1: match-one", "src/a.ts:5: match-two"],
        matchCount: 2,
        limitReached: false,
        linesTruncated: false,
      });
      return;
    case "/v1/complete":
      respondJson(res, 200, {
        ok: true,
        taskId: "task-42",
        requestId: body.requestId,
        artifacts: body.artifacts ?? [],
      });
      return;
    case "/v1/files/push":
      respondJson(res, 200, {
        ok: true,
        transfer: {
          id: "tr-1",
          inboxFileId: body.inboxFileId,
          path: body.path,
          sizeBytes: 123,
          sha256: "b".repeat(64),
        },
      });
      return;
    case "/v1/files/pull":
      respondJson(res, 200, {
        ok: true,
        transfer: {
          id: "tr-2",
          name: body.name ?? "result.log",
          path: body.path,
          sizeBytes: 456,
          sha256: "c".repeat(64),
        },
        downloadUrl: "http://127.0.0.1:3000/api/v1/files/downloads/dl-123/content",
      });
      return;
    default:
      respondJson(res, 404, { ok: false, error: { code: "not_found", message: url } });
  }
}

describe("registerWorkspace", () => {
  it("registers nothing when workspace broker env is absent", async () => {
    for (const key of workspaceEnvKeys) delete process.env[key];
    const { default: registerWorkspace } = await import(pathToFileURL(extensionPath).href);
    const pi = createMockPi();
    await registerWorkspace(pi, {});
    expect(pi.tools.size).toBe(0);
    expect(Object.keys(pi.handlers)).toHaveLength(0);
  });

  it("registers brokered built-in overrides, extra tools and user_bash", async () => {
    await startMockWorkspaceBroker();
    const { default: registerWorkspace } = await import(pathToFileURL(extensionPath).href);
    const pi = createMockPi();
    await registerWorkspace(pi, stubPiFactories);

    const expectedNames = [
      "bash",
      "read",
      "write",
      "edit",
      "ls",
      "find",
      "grep",
      "task_complete",
      "push_file",
      "pull_file",
    ];
    expect([...pi.tools.keys()].sort()).toEqual(expectedNames.sort());
    expect(pi.tools.get("bash")?.promptSnippet).toBe("snippet-bash");
    expect(typeof pi.handlers.user_bash).toBe("function");

    // Built-in wrappers must NOT run base (local) execute — base throws in stub.
    const bashResult = await pi.tools.get("bash")!.execute("b1", { command: "uname -a" });
    expect(bashResult.content[0]?.text).toContain("ran:uname -a");
    expect(bashBodies[0]).toMatchObject({ command: "uname -a", actionId: actionIdFor("b1") });

    const complete = await pi.tools.get("task_complete")!.execute("tc-1", {
      summary: "Created output file",
      evidence: [{ type: "file", path: "/ws/out.txt", sizeBytes: 10, sha256: "d".repeat(64) }],
      artifacts: [{ path: "/ws/out.txt", sha256: "d".repeat(64), sizeBytes: 10 }],
    });
    expect(complete.content[0]?.text).toBe("任务 task-42 已完成并通过远端证据校验。");
    expect(complete.details).toMatchObject({ ok: true, taskId: "task-42" });
    const completeBody = brokerCalls.find((c) => c.url === "/v1/complete")?.body;
    expect(completeBody?.requestId).toBe(actionIdFor("tc-1"));
    // Without a handoff the completion payload is unchanged.
    expect(completeBody).not.toHaveProperty("handoff");
    const completeTool = pi.tools.get("task_complete")!;
    expect(completeTool.parameters.additionalProperties).toBe(false);
    expect(completeTool.parameters.required).toEqual(["summary", "evidence"]);
    expect(completeTool.description).toContain("handoff");

    const completeProperties = (
      completeTool.parameters as {
        properties: Record<
          string,
          {
            type?: string;
            required?: string[];
            additionalProperties?: boolean;
            properties?: Record<string, { type?: string; minLength?: number; maxLength?: number }>;
          }
        >;
      }
    ).properties;
    expect(completeProperties.handoff).toMatchObject({
      type: "object",
      required: ["done"],
      additionalProperties: false,
    });
    expect(Object.keys(completeProperties.handoff?.properties ?? {}).sort()).toEqual(
      ["done", "gotchas", "left", "next", "where"].sort(),
    );
    for (const field of ["done", "left", "where", "gotchas", "next"]) {
      expect(completeProperties.handoff?.properties?.[field]).toMatchObject({
        type: "string",
        maxLength: 4000,
      });
    }
    expect(completeProperties.handoff?.properties?.done?.minLength).toBe(1);

    // A handoff is forwarded verbatim in the completion payload.
    brokerCalls.length = 0;
    await pi.tools.get("task_complete")!.execute("tc-handoff", {
      summary: "half-finished work",
      evidence: [{ type: "file", path: "/ws/out.txt", sizeBytes: 10 }],
      handoff: {
        done: "wrote out.txt",
        left: "verify checksum",
        where: "/ws/out.txt",
        gotchas: "offset is 4",
        next: "download artifact",
      },
    });
    const handoffBody = brokerCalls.find((c) => c.url === "/v1/complete")?.body;
    expect(handoffBody?.handoff).toEqual({
      done: "wrote out.txt",
      left: "verify checksum",
      where: "/ws/out.txt",
      gotchas: "offset is 4",
      next: "download artifact",
    });

    const push = await pi.tools.get("push_file")!.execute("pf-1", {
      inboxFileId: "inbox-file-1",
      path: "/srv/target/input.zip",
    });
    expect(push.details).toMatchObject({ id: "tr-1", path: "/srv/target/input.zip" });
    expect(brokerCalls.find((c) => c.url === "/v1/files/push")?.body).toEqual({
      actionId: actionIdFor("pf-1"),
      inboxFileId: "inbox-file-1",
      path: "/srv/target/input.zip",
    });

    const pull = await pi.tools.get("pull_file")!.execute("pl-1", {
      path: "/srv/logs/run.log",
    });
    expect(pull.content[0]?.text).toContain("result.log");
    expect(pull.content[0]?.text).toContain("456");
    expect(pull.content[0]?.text).toContain("c".repeat(64));
    expect(pull.content[0]?.text).toContain(
      "http://127.0.0.1:3000/api/v1/files/downloads/dl-123/content",
    );
    expect(pull.details).toMatchObject({
      downloadUrl: "http://127.0.0.1:3000/api/v1/files/downloads/dl-123/content",
      transfer: { id: "tr-2" },
    });
    expect(brokerCalls.find((c) => c.url === "/v1/files/pull")?.body).toEqual({
      path: "/srv/logs/run.log",
    });

    // user_bash returns broker bash operations with a unique id.
    const userBash = pi.handlers.user_bash!() as {
      operations: {
        exec(c: string, cwd: string, o: { onData(b: Buffer): void }): Promise<{ exitCode: number }>;
      };
    };
    const seen: Buffer[] = [];
    await expect(
      userBash.operations.exec("whoami", "/ws", { onData: (b) => seen.push(b) }),
    ).resolves.toEqual({ exitCode: 0 });
    expect(Buffer.concat(seen).toString("utf8")).toBe("ran:whoami");
    const userBashActionId = bashBodies.at(-1)?.actionId as string;
    expect(userBashActionId).toMatch(/^tool-[a-f0-9]{64}$/);
  });

  it(
    "wires Pi real tool factories through broker operations (bash/read/write/edit/grep)",
    { timeout: 25_000 },
    async (ctx) => {
      if (!hasPiDist) {
        ctx.skip();
        return;
      }
      const piMod = (await import(pathToFileURL(piIndexPath).href)) as Record<string, unknown>;
      await startMockWorkspaceBroker();
      const remoteRoot = path.join(repoRoot, ".test-remote-workspace");
      const helloPath = path.join(remoteRoot, "hello.txt");
      files.set(helloPath, Buffer.from("line one\nhello world\n", "utf8"));
      const { default: registerWorkspace } = await import(pathToFileURL(extensionPath).href);
      const pi = createMockPi();
      await registerWorkspace(pi, piMod);
      const execCtx = {
        cwd: remoteRoot,
        model: { provider: "mock", id: "mock-model", input: ["text", "image"] },
        thinkingLevel: "off",
        sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => "/tmp/sess-1.jsonl" },
      };

      const editTool = pi.tools.get("edit")!;
      const editResult = await editTool.execute(
        "edit-1",
        { path: helloPath, edits: [{ oldText: "hello", newText: "hi" }] },
        undefined,
        undefined,
        execCtx as never,
      );
      expect(editResult.content[0]?.text).toContain("Successfully replaced 1 block(s)");
      expect(files.get(helloPath)?.toString("utf8")).toBe("line one\nhi world\n");
      const writeCall = brokerCalls.find((c) => c.url === "/v1/fs/write");
      expect(writeCall?.body.expectedSha256).toHaveLength(64);
      expect(writeCall?.body.operation).toBe("edit");

      const readResult = await pi.tools
        .get("read")!
        .execute("read-1", { path: helloPath }, undefined, undefined, execCtx as never);
      expect(readResult.content[0]?.text).toContain("line one\nhi world");

      const bashResult = await pi.tools
        .get("bash")!
        .execute("bash-1", { command: "echo hi" }, undefined, undefined, execCtx as never);
      expect(bashResult.content[0]?.text).toContain("ran:echo hi");
      expect(bashBodies.at(-1)?.cwd).toBe(remoteRoot);

      const grepResult = await pi.tools
        .get("grep")!
        .execute("grep-1", { pattern: "match", path: "src" }, undefined, undefined, {
          cwd: "/remote/workspace",
        });
      expect(grepResult.content[0]?.text).toContain("match-one");
      const grepCall = brokerCalls.find((c) => c.url === "/v1/fs/grep");
      expect(grepCall?.body).toMatchObject({ pattern: "match", path: "src", limit: 100 });

      // Validate task_complete plain JSON schema with Pi's real pi-ai validator.
      const { validateToolArguments } = (await import(pathToFileURL(piValidationPath).href)) as {
        validateToolArguments: (
          tool: RegisteredTool,
          call: { name: string; arguments: unknown },
        ) => unknown;
      };
      const completeTool = pi.tools.get("task_complete")!;
      const validArgs = {
        summary: "done",
        evidence: [{ type: "file", path: "/remote/workspace/hello.txt", sizeBytes: 13 }],
      };
      expect(() =>
        validateToolArguments(completeTool, { name: "task_complete", arguments: validArgs }),
      ).not.toThrow();
      expect(() =>
        validateToolArguments(completeTool, {
          name: "task_complete",
          arguments: {
            ...validArgs,
            handoff: {
              done: "created hello.txt",
              left: "not deployed",
              where: "/remote/workspace/hello.txt",
              gotchas: "none",
              next: "deploy",
            },
          },
        }),
      ).not.toThrow();
      for (const bad of [
        { summary: "done", evidence: [] },
        { summary: "done", evidence: [{ type: "screenshot" }] },
        { summary: "done", evidence: [{ type: "file" }], extra: true },
        { summary: "done", evidence: validArgs.evidence, unknownTop: 1 },
        { summary: "done", evidence: validArgs.evidence, handoff: { left: "x" } },
        { summary: "done", evidence: validArgs.evidence, handoff: { done: { value: "x" } } },
        { summary: "done", evidence: validArgs.evidence, handoff: { done: "x", left: ["y"] } },
        { summary: "done", evidence: validArgs.evidence, handoff: { done: "x", unknown: "y" } },
        { summary: "done", evidence: validArgs.evidence, handoff: { done: "x".repeat(4001) } },
        { summary: "done", evidence: validArgs.evidence, handoff: "not-an-object" },
      ]) {
        expect(() =>
          validateToolArguments(completeTool, { name: "task_complete", arguments: bad }),
        ).toThrow(/Validation failed/);
      }
    },
  );

  it(
    "loads via Pi's real extension loader (jiti alias + relative import)",
    { timeout: 25_000 },
    async (ctx) => {
      if (!hasPiDist) {
        ctx.skip();
        return;
      }
      await startMockWorkspaceBroker();
      const { loadExtensions } = (await import(pathToFileURL(piLoaderPath).href)) as {
        loadExtensions: (
          paths: string[],
          cwd: string,
        ) => Promise<{
          errors: Array<{ error: string }>;
          extensions: Array<{ tools: Map<string, { definition: RegisteredTool }> }>;
        }>;
      };
      const result = await loadExtensions([extensionPath], process.cwd());
      expect(result.errors).toEqual([]);
      expect(result.extensions).toHaveLength(1);
      const tools = result.extensions[0]!.tools;
      for (const name of [
        "bash",
        "read",
        "write",
        "edit",
        "ls",
        "find",
        "grep",
        "task_complete",
        "push_file",
        "pull_file",
      ]) {
        expect(tools.has(name)).toBe(true);
      }
      const bashDef = tools.get("bash")!.definition;
      const output = await bashDef.execute(
        "loaded-bash",
        { command: "echo from-loaded-pi" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          model: { provider: "mock", id: "mock-model" },
          sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => null },
        } as never,
      );
      expect(output.content[0]?.text).toContain("ran:echo from-loaded-pi");
    },
  );
});

/** Minimal stand-in for Pi factories to verify registerWorkspace routing without Pi installed. */
const stubPiFactories = {
  truncateHead(content: string) {
    return { content, truncated: false };
  },
  formatSize: () => "50KB",
  DEFAULT_MAX_BYTES: 50 * 1024,
  createBashToolDefinition: () => baseDef("bash"),
  createBashTool: (
    cwd: string,
    {
      operations,
    }: {
      operations: {
        exec(
          command: string,
          cwd: string,
          options: { onData(chunk: Buffer): void },
        ): Promise<{ exitCode: number }>;
      };
    },
  ) => ({
    execute: async (id: string, params: { command: string }) => {
      let text = "";
      const result = await operations.exec(params.command, cwd, {
        onData: (chunk: Buffer) => {
          text += chunk.toString("utf8");
        },
      });
      return { content: [{ type: "text", text: text + `:${result.exitCode}:${id}` }] };
    },
  }),
  createReadToolDefinition: () => baseDef("read"),
  createReadTool: (
    _cwd: string,
    { operations }: { operations: { readFile(p: string): Promise<Buffer> } },
  ) => ({
    execute: async (_id: string, params: { path: string }) => ({
      content: [{ type: "text", text: (await operations.readFile(params.path)).toString("utf8") }],
    }),
  }),
  createWriteToolDefinition: () => baseDef("write"),
  createWriteTool: (
    _cwd: string,
    { operations }: { operations: { writeFile(p: string, c: string): Promise<void> } },
  ) => ({
    execute: async (_id: string, params: { path: string; content: string }) => {
      await operations.writeFile(params.path, params.content);
      return { content: [{ type: "text", text: "wrote" }] };
    },
  }),
  createEditToolDefinition: () => baseDef("edit"),
  createEditTool: () => ({
    execute: async () => ({ content: [{ type: "text", text: "edited" }] }),
  }),
  createLsToolDefinition: () => baseDef("ls"),
  createLsTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "ls" }] }) }),
  createFindToolDefinition: () => baseDef("find"),
  createFindTool: () => ({ execute: async () => ({ content: [{ type: "text", text: "find" }] }) }),
  createGrepToolDefinition: () => baseDef("grep"),
};

function baseDef(name: string) {
  return {
    name,
    label: name,
    description: `${name} base`,
    promptSnippet: name === "bash" ? "snippet-bash" : `${name}-snippet`,
    parameters: { type: "object", properties: {} },
    execute: async () => {
      throw new Error(`local base execute for ${name} must never be called`);
    },
  };
}
