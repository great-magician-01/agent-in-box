import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PiWorkerEngine,
  WorkerRpcServer,
  type WorkerEngine,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "./index";

const fakePi = fileURLToPath(new URL("./testing/fake-pi.mjs", import.meta.url));
const linuxCuaExtension = fileURLToPath(
  new URL("../../../images/linux/worker-runtime/cua-extension.js", import.meta.url),
);
const windowsCuaExtension = fileURLToPath(
  new URL("../../../images/windows/guest-runtime/cua-extension.js", import.meta.url),
);

interface RegisteredTool {
  name: string;
  description: string;
  parameters: {
    properties: {
      evidence: { items: { properties: Record<string, unknown> } };
    };
  };
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details: unknown }>;
}

interface LoadedExtension {
  register(pi: { registerTool(tool: RegisteredTool): void }): void;
}

const TYPEBOX_STUB = [
  "export const Type = {",
  "  Object: (properties, options = {}) => ({ type: 'object', properties, ...options }),",
  "  String: (options = {}) => ({ type: 'string', ...options }),",
  "  Number: (options = {}) => ({ type: 'number', ...options }),",
  "  Array: (items, options = {}) => ({ type: 'array', items, ...options }),",
  "  Optional: (schema) => schema,",
  "};",
  "",
].join("\n");

describe("completion-only CUA channel (server-edition VMs)", () => {
  let root: string;
  let stubCounter = 0;
  const engines: PiWorkerEngine[] = [];
  const rpcServers: WorkerRpcServer[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  const trackEnv = (key: string): void => {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-completion-only-"));
    for (const key of [
      "AGENT_IN_BOX_CUA_COMPLETION_ONLY",
      "AGENT_IN_BOX_CUA_URL",
      "AGENT_IN_BOX_CUA_TOKEN",
    ]) {
      trackEnv(key);
    }
  });

  afterEach(async () => {
    for (const engine of engines.splice(0)) {
      await engine.dispose().catch(() => undefined);
    }
    for (const server of rpcServers.splice(0)) {
      await server.close().catch(() => undefined);
    }
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  async function loadCuaExtension(file: string, label: string): Promise<LoadedExtension> {
    const stubPath = path.join(root, "typebox-stub.mjs");
    await writeFile(stubPath, TYPEBOX_STUB, "utf8");
    const source = await readFile(file, "utf8");
    expect(source).toContain('from "typebox"');
    const rewritten = source.replace(
      'from "typebox"',
      `from ${JSON.stringify(pathToFileURL(stubPath).href)}`,
    );
    stubCounter += 1;
    const target = path.join(root, `cua-extension-${label}-${stubCounter}.mjs`);
    await writeFile(target, rewritten, "utf8");
    const mod = (await import(pathToFileURL(target).href)) as {
      default: LoadedExtension["register"];
    };
    return { register: mod.default };
  }

  it("keeps linux and windows cua-extension.js sources identical", async () => {
    expect(await readFile(linuxCuaExtension, "utf8")).toBe(
      await readFile(windowsCuaExtension, "utf8"),
    );
  });

  it.each([
    ["linux", linuxCuaExtension],
    ["windows", windowsCuaExtension],
  ])(
    "registers only vm_task_complete in completion-only mode and posts to /v1/complete (%s)",
    async (_platform, file) => {
      const extension = await loadCuaExtension(file as string, String(_platform));
      process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY = "1";
      process.env.AGENT_IN_BOX_CUA_URL = "http://127.0.0.1:16720";
      process.env.AGENT_IN_BOX_CUA_TOKEN = "headless-cua-token";

      const tools = new Map<string, RegisteredTool>();
      extension.register({ registerTool: (tool) => tools.set(tool.name, tool) });
      expect([...tools.keys()]).toEqual(["vm_task_complete"]);

      const tool = tools.get("vm_task_complete")!;
      const itemProperties = tool.parameters.properties.evidence.items.properties;
      expect(itemProperties).not.toHaveProperty("screenshotId");
      expect(itemProperties).toHaveProperty("path");
      expect(itemProperties).toHaveProperty("sha256");
      expect(itemProperties).toHaveProperty("sizeBytes");
      expect(itemProperties).toHaveProperty("name");
      expect(tool.description).not.toContain("screenshotId");

      const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url: String(url),
          init,
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
        return {
          ok: true,
          json: async () => ({
            ok: true,
            taskId: "task-headless-1",
            completed: true,
            evidence: [{ type: "file", verified: true, path: "/home/worker/a.txt" }],
          }),
        };
      });
      vi.stubGlobal("fetch", fetchMock);

      const result = await tool.execute(
        "call-42",
        {
          summary: "报告已生成",
          evidence: [
            { type: "file", path: "/home/worker/a.txt", sha256: "a".repeat(64), sizeBytes: 3 },
          ],
          handoff: { done: "写好报告", next: "验收" },
        },
        undefined,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(calls[0]?.url).toBe("http://127.0.0.1:16720/v1/complete");
      expect(calls[0]?.init.method).toBe("POST");
      expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
        "Bearer headless-cua-token",
      );
      expect(calls[0]?.body).toMatchObject({
        summary: "报告已生成",
        evidence: [
          { type: "file", path: "/home/worker/a.txt", sha256: "a".repeat(64), sizeBytes: 3 },
        ],
        handoff: { done: "写好报告", next: "验收" },
      });
      expect(calls[0]?.body.requestId).toMatch(/^tool-[a-f0-9]{64}$/);
      expect(result.details).toMatchObject({ taskId: "task-headless-1", completed: true });
      expect(result.content[0]?.text).toContain("task-headless-1");
    },
  );

  it("keeps the full desktop toolset when completion-only is off", async () => {
    const extension = await loadCuaExtension(linuxCuaExtension, "desktop");
    process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY = "0";
    process.env.AGENT_IN_BOX_CUA_URL = "http://127.0.0.1:16720";
    process.env.AGENT_IN_BOX_CUA_TOKEN = "desktop-cua-token";

    const tools = new Map<string, RegisteredTool>();
    extension.register({ registerTool: (tool) => tools.set(tool.name, tool) });
    expect(tools.has("vm_screenshot")).toBe(true);
    expect(tools.has("vm_click")).toBe(true);
    expect(tools.has("vm_request_human_verification")).toBe(true);
    expect(tools.has("vm_task_complete")).toBe(true);
    expect(tools.size).toBe(11);
    expect(
      tools.get("vm_task_complete")!.parameters.properties.evidence.items.properties,
    ).toHaveProperty("screenshotId");

    // Unset behaves like desktop (legacy sessions without the flag).
    delete process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY;
    const legacyTools = new Map<string, RegisteredTool>();
    extension.register({ registerTool: (tool) => legacyTools.set(tool.name, tool) });
    expect(legacyTools.size).toBe(11);
  });

  it("sets explicit CUA completion-only env for Pi and never passes ambient values through", async () => {
    const argsLog = path.join(root, "pi-args.json");
    const envLog = path.join(root, "pi-env.json");
    const makeEngine = (): PiWorkerEngine => {
      const engine = new PiWorkerEngine({
        sessionRoot: root,
        piBinary: process.execPath,
        argsPrefix: [fakePi],
        extensionPath: "/guest/cua-extension.js",
        provider: "mock",
        model: "mock-text",
        env: { ...process.env, FAKE_PI_ARGS_LOG: argsLog, FAKE_PI_ENV_LOG: envLog },
      });
      engines.push(engine);
      return engine;
    };
    const readEnv = async (): Promise<Record<string, string>> =>
      JSON.parse(await readFile(envLog, "utf8")) as Record<string, string>;
    const readArgs = async (): Promise<string[]> =>
      JSON.parse(await readFile(argsLog, "utf8")) as string[];

    const baseSpec = {
      workerId: "worker-headless",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "headless",
    };

    // 1. Completion-only computerUse keeps native guest fs/shell tools enabled.
    const headlessEngine = makeEngine();
    process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY = "0";
    await headlessEngine.startSession({
      ...baseSpec,
      capabilities: ["filesystem", "shell"],
      computerUse: {
        baseUrl: "http://127.0.0.1:6720",
        token: "tok-headless",
        completionOnly: true,
      },
    });
    expect(await readEnv()).toMatchObject({
      cuaCompletionOnly: "1",
      cuaUrl: "http://127.0.0.1:6720",
      cuaToken: "tok-headless",
    });
    expect(await readArgs()).not.toContain("--no-builtin-tools");

    // 2. Desktop computerUse explicitly clears an ambient completion-only flag.
    process.env.AGENT_IN_BOX_CUA_COMPLETION_ONLY = "1";
    const desktopEngine = makeEngine();
    await desktopEngine.startSession({
      ...baseSpec,
      workerId: "worker-desktop",
      capabilities: ["computer_use"],
      computerUse: { baseUrl: "http://127.0.0.1:6720", token: "tok-desktop" },
    });
    expect(await readEnv()).toMatchObject({
      cuaCompletionOnly: "0",
      cuaUrl: "http://127.0.0.1:6720",
      cuaToken: "tok-desktop",
    });
    expect(await readArgs()).toContain("--no-builtin-tools");

    // 3. No computerUse also clears ambient completion-only and URL/token.
    const plainEngine = makeEngine();
    await plainEngine.startSession({
      ...baseSpec,
      workerId: "worker-plain",
      capabilities: ["computer_use"],
    });
    expect(await readEnv()).toMatchObject({
      cuaCompletionOnly: "0",
      cuaUrl: "",
      cuaToken: "",
    });
  });

  it("validates computerUse.completionOnly in WorkerRpcServer and passes it to the engine", async () => {
    const token = "rpc-test-token";
    const tokenFile = path.join(root, "rpc.token");
    await writeFile(tokenFile, token, "utf8");
    const receivedSpecs: WorkerSessionSpec[] = [];
    let counter = 0;
    const fakeEngine: WorkerEngine = {
      type: "fake",
      engineVersion: "1.0.0",
      sessionVersion: "1",
      async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
        counter += 1;
        receivedSpecs.push(spec);
        return { sessionId: `stub-session-${counter}` };
      },
      async prompt() {},
      async steer() {
        return "handled";
      },
      async followUp() {
        return "handled";
      },
      async abort() {},
      async close() {},
      subscribe() {
        return () => {};
      },
      async archive() {
        return { archiveRef: "ref", summary: "summary" };
      },
      async resume(archiveRef: string) {
        counter += 1;
        return { sessionId: `stub-resume-${counter}`, archiveRef, mode: "native" as const };
      },
    };
    const server = new WorkerRpcServer({
      engines: [fakeEngine],
      defaultEngineType: "fake",
      tokenFile,
      host: "127.0.0.1",
      port: 0,
    });
    rpcServers.push(server);
    const listening = await server.start();
    const baseUrl = `http://127.0.0.1:${listening.port}`;

    const baseSpec = {
      workerId: "worker-rpc-completion",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "fake",
      capabilities: ["filesystem", "shell"],
    };
    const post = (spec: unknown): Promise<Response> =>
      fetch(`${baseUrl}/v1/sessions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ spec }),
      });

    const invalid = await post({
      ...baseSpec,
      computerUse: { baseUrl: "http://127.0.0.1:6720", token: "cua-tok", completionOnly: "yes" },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      error: { code: "bad_request", message: "computerUse.completionOnly must be a boolean" },
    });
    expect(receivedSpecs).toHaveLength(0);

    const valid = await post({
      ...baseSpec,
      computerUse: { baseUrl: "http://127.0.0.1:6720", token: "cua-tok", completionOnly: true },
    });
    expect(valid.status).toBe(201);
    expect(receivedSpecs).toHaveLength(1);
    expect(receivedSpecs[0]?.computerUse).toMatchObject({ completionOnly: true });
    expect(receivedSpecs[0]?.capabilities).toEqual(["filesystem", "shell"]);
  });
});
