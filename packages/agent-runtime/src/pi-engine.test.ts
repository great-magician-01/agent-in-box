import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PiWorkerEngine, type WorkerEngineEvent } from "./index";

const fakePi = fileURLToPath(new URL("./testing/fake-pi.mjs", import.meta.url));

describe("PiWorkerEngine", () => {
  let root: string;
  let engine: PiWorkerEngine;
  let argsLog: string;
  let envLog: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-pi-engine-"));
    argsLog = path.join(root, "pi-args.json");
    envLog = path.join(root, "pi-env.json");
    engine = new PiWorkerEngine({
      sessionRoot: root,
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      subagentExtensionPath: "/guest/subagent-extension.js",
      extensionPath: "/guest/cua-extension.js",
      provider: "mock",
      model: "mock-cua",
      env: { ...process.env, FAKE_PI_ARGS_LOG: argsLog, FAKE_PI_ENV_LOG: envLog },
    });
  });

  afterEach(async () => {
    await engine.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it("runs prompt, maps events, aborts, archives and natively resumes", async () => {
    const session = await engine.startSession({
      workerId: "worker-1",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "Operate only the VM desktop",
      capabilities: ["computer_use"],
    });
    expect(session.sessionId).toBe("fake-session");

    const events: WorkerEngineEvent[] = [];
    const turnFinished = new Promise<void>((resolve) => {
      const unsubscribe = engine.subscribe(session.sessionId, (event) => {
        events.push(event);
        if (event.type === "turn_finished") {
          unsubscribe();
          resolve();
        }
      });
    });
    await engine.prompt(session.sessionId, { text: "run" });
    await turnFinished;

    expect(events.map((event) => event.type)).toEqual([
      "text_delta",
      "tool_started",
      "tool_finished",
      "turn_finished",
    ]);
    expect(events[1]).toMatchObject({ toolName: "vm_screenshot" });

    await expect(engine.steer(session.sessionId, { text: "change" })).resolves.toBe("queued");
    await expect(engine.followUp(session.sessionId, { text: "later" })).resolves.toBe("queued");
    await engine.abort(session.sessionId);

    const archive = await engine.archive(session.sessionId);
    expect(archive.archiveRef).toMatch(/[\\/]backups[\\/]worker-1-.*\.jsonl$/);
    expect(archive.summary).toBe("done");

    const startArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(startArgs).toContain("--no-builtin-tools");
    expect(startArgs).toContain("--no-mcp");
    expect(startArgs).toContain("--extension");
    expect(startArgs).toContain("/guest/subagent-extension.js");
    expect(startArgs).toContain("/guest/cua-extension.js");
    expect(startArgs).toContain("--system-prompt");
    const childArgs = JSON.parse(
      (JSON.parse(await readFile(envLog, "utf8")) as { subagentChildArgs: string })
        .subagentChildArgs,
    ) as string[];
    expect(childArgs).toContain("--no-mcp");
    expect(childArgs).toContain("--no-builtin-tools");
    expect(childArgs).toContain("/guest/cua-extension.js");
    expect(childArgs).not.toContain("/guest/subagent-extension.js");

    const resumed = await engine.resume(archive.archiveRef);
    expect(resumed).toMatchObject({ sessionId: "resumed-session", mode: "native" });

    const resumeArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(resumeArgs).toContain("--session");
  });

  it("enables MCP only for an opted-in session and preserves it on native resume", async () => {
    const session = await engine.startSession({
      workerId: "worker-mcp",
      projectId: "project-mcp",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["computer_use"],
      mcpEnabled: true,
    });
    const startArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(startArgs).not.toContain("--no-mcp");
    const childArgs = JSON.parse(
      (JSON.parse(await readFile(envLog, "utf8")) as { subagentChildArgs: string })
        .subagentChildArgs,
    ) as string[];
    expect(childArgs).not.toContain("--no-mcp");
    expect(childArgs).toContain("builtin:mcp");
    expect(childArgs).toContain("builtin:codemode");

    const archive = await engine.archive(session.sessionId);
    await engine.resume(archive.archiveRef);
    const resumeArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(resumeArgs).not.toContain("--no-mcp");
  });

  it("rejects unsupported attachments instead of dropping them", async () => {
    const session = await engine.startSession({
      workerId: "worker-2",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["computer_use"],
    });
    await expect(
      engine.prompt(session.sessionId, { text: "read", attachments: ["/etc/passwd"] }),
    ).rejects.toThrow("Unsupported Worker image attachment");
  });

  it("falls back to the message count when Pi has no assistant text", async () => {
    await engine.dispose();
    engine = new PiWorkerEngine({
      sessionRoot: root,
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      provider: "mock",
      model: "mock-cua",
      env: {
        ...process.env,
        FAKE_PI_ASSISTANT_TEXT: "",
        FAKE_PI_MESSAGE_COUNT: "7",
      },
    });
    const session = await engine.startSession({
      workerId: "worker-empty-summary",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["computer_use"],
    });
    const archive = await engine.archive(session.sessionId);
    expect(archive.summary).toContain("7 messages");
    expect(archive.summary).toContain("no assistant text summary available");
  });

  it("caps the assistant summary without touching the full message array", async () => {
    await engine.dispose();
    engine = new PiWorkerEngine({
      sessionRoot: root,
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      provider: "mock",
      model: "mock-cua",
      env: { ...process.env, FAKE_PI_ASSISTANT_TEXT: "x".repeat(2500) },
    });
    const session = await engine.startSession({
      workerId: "worker-long-summary",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["computer_use"],
    });
    const archive = await engine.archive(session.sessionId);
    expect(archive.summary).toHaveLength(2000);
  });

  it("hashes a large archive as a stream and rejects a corrupted copy", async () => {
    const session = await engine.startSession({
      workerId: "worker-large-archive",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["computer_use"],
    });
    const files = (await readdir(root, { recursive: true })) as string[];
    const live = files.find((file) => file.endsWith("fake-session.jsonl"));
    expect(live).toBeTruthy();
    await appendFile(
      path.join(root, live!),
      `${JSON.stringify({ type: "message", content: "x".repeat(1024 * 1024) })}\n`,
    );

    const archive = await engine.archive(session.sessionId);
    const manifest = JSON.parse(await readFile(`${archive.archiveRef}.manifest.json`, "utf8")) as {
      sizeBytes: number;
      sha256: string;
    };
    const bytes = await readFile(archive.archiveRef);
    expect(bytes.byteLength).toBeGreaterThan(1024 * 1024);
    expect(manifest.sizeBytes).toBe(bytes.byteLength);
    expect(manifest.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));

    await appendFile(archive.archiveRef, "tampered");
    await expect(engine.resume(archive.archiveRef)).rejects.toThrow(
      /checksum or size does not match/,
    );
  });

  it("loads the workspace extension, broker env and child args only for workspaceBroker sessions", async () => {
    await engine.dispose();
    const baseEnv = { ...process.env };
    delete baseEnv.AGENT_IN_BOX_WORKSPACE_URL;
    delete baseEnv.AGENT_IN_BOX_WORKSPACE_TOKEN;
    delete baseEnv.AGENT_IN_BOX_WORKSPACE_ALLOW_IMAGES;
    const workspaceExtensionPath = "/guest/workspace-extension.js";
    const makeEngine = () =>
      new PiWorkerEngine({
        sessionRoot: root,
        piBinary: process.execPath,
        argsPrefix: [fakePi],
        subagentExtensionPath: "/guest/subagent-extension.js",
        workspaceExtensionPath,
        env: { ...baseEnv, FAKE_PI_ARGS_LOG: argsLog, FAKE_PI_ENV_LOG: envLog },
      });

    const remoteEngine = makeEngine();
    const remoteToken = "workspace-broker-secret-token-123";
    const spec = {
      workerId: "worker-remote",
      projectId: "project-remote",
      vmId: "remote-host-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "Work on the remote host",
      capabilities: ["remote_workspace" as const],
      workspaceBroker: { baseUrl: "http://127.0.0.1:17612", token: remoteToken },
      modelBroker: {
        baseUrl: "http://127.0.0.1:17613",
        token: "model-token",
        provider: "mock",
        model: "mock-vision",
        api: "openai-completions" as const,
        input: ["text", "image"] as const,
      },
    };
    await remoteEngine.startSession(spec);

    const remoteArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(remoteArgs).toContain("--no-builtin-tools");
    const extFlags = remoteArgs.flatMap((value, index) =>
      value === "--extension" && remoteArgs[index + 1] ? [remoteArgs[index + 1]!] : [],
    );
    expect(extFlags.filter((p) => p === workspaceExtensionPath)).toHaveLength(1);
    expect(extFlags).toContain("/guest/subagent-extension.js");

    const envRecord = JSON.parse(await readFile(envLog, "utf8")) as Record<string, unknown>;
    expect(envRecord.workspaceUrl).toBe("http://127.0.0.1:17612");
    expect(envRecord.workspaceToken).toBe(remoteToken);
    expect(envRecord.workspaceAllowImages).toBe("1");
    const childArgs = JSON.parse(String(envRecord.subagentChildArgs)) as string[];
    expect(childArgs).toContain("--no-builtin-tools");
    expect(childArgs).toContain(workspaceExtensionPath);

    const manifestRaw = await readFile(path.join(root, "worker-remote", "session.json"), "utf8");
    expect(manifestRaw).not.toContain(remoteToken);
    expect(manifestRaw).not.toContain("workspaceBroker");
    const archived = await remoteEngine.archive("fake-session");
    const archiveManifestRaw = await readFile(`${archived.archiveRef}.manifest.json`, "utf8");
    expect(archiveManifestRaw).not.toContain(remoteToken);
    expect(archiveManifestRaw).not.toContain("workspaceBroker");
    await remoteEngine.dispose();

    // Text-only model input disables image reads; no workspaceBroker omits everything.
    const textEngine = new PiWorkerEngine({
      sessionRoot: root,
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      subagentExtensionPath: "/guest/subagent-extension.js",
      workspaceExtensionPath,
      env: { ...baseEnv, FAKE_PI_ARGS_LOG: argsLog, FAKE_PI_ENV_LOG: envLog },
    });
    await textEngine.startSession({
      ...spec,
      workerId: "worker-text",
      modelBroker: { ...spec.modelBroker, input: ["text"] },
    });
    const textEnv = JSON.parse(await readFile(envLog, "utf8")) as Record<string, unknown>;
    expect(textEnv.workspaceAllowImages).toBe("0");
    await textEngine.dispose();

    const localEngine = makeEngine();
    await localEngine.startSession({
      workerId: "worker-local",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["shell", "filesystem"],
    });
    const localArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(localArgs).not.toContain(workspaceExtensionPath);
    expect(localArgs).not.toContain("--no-builtin-tools");
    const localEnv = JSON.parse(await readFile(envLog, "utf8")) as Record<string, unknown>;
    expect(localEnv.workspaceUrl).toBe("");
    expect(localEnv.workspaceToken).toBe("");
    expect(localEnv.workspaceAllowImages).toBe("");
    expect(localEnv.hasWorkspaceEnv).toBe(false);
    const localChildArgs = JSON.parse(String(localEnv.subagentChildArgs)) as string[];
    expect(localChildArgs).not.toContain(workspaceExtensionPath);
    expect(localChildArgs).not.toContain("--no-builtin-tools");
    await localEngine.dispose();
  });

  it("loads the offline sink extension and env for an offline session with native tools enabled", async () => {
    const baseEnv = { ...process.env };
    delete baseEnv.AGENT_IN_BOX_LOCAL_SINK_URL;
    delete baseEnv.AGENT_IN_BOX_LOCAL_SINK_TOKEN;
    delete baseEnv.AGENT_IN_BOX_WORKER_ID;
    const offlineExtensionPath = "/guest/offline-extension.js";
    const makeEngine = () =>
      new PiWorkerEngine({
        sessionRoot: root,
        piBinary: process.execPath,
        argsPrefix: [fakePi],
        subagentExtensionPath: "/guest/subagent-extension.js",
        offlineExtensionPath,
        env: { ...baseEnv, FAKE_PI_ARGS_LOG: argsLog, FAKE_PI_ENV_LOG: envLog },
      });

    const offlineEngine = makeEngine();
    const sinkToken = "local-sink-secret-token-456";
    const offlineSpec = {
      workerId: "worker-offline",
      projectId: "project-offline",
      vmId: "vm-offline",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "Work offline",
      capabilities: ["shell" as const, "filesystem" as const],
      offline: { budgetMs: 60_000 },
      localSink: { baseUrl: "http://127.0.0.1:17612", token: sinkToken },
    };
    const offlineSession = await offlineEngine.startSession(offlineSpec);

    const offlineArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    const extFlags = offlineArgs.flatMap((value, index) =>
      value === "--extension" && offlineArgs[index + 1] ? [offlineArgs[index + 1]!] : [],
    );
    expect(extFlags.filter((p) => p === offlineExtensionPath)).toHaveLength(1);
    expect(offlineArgs).not.toContain("--no-builtin-tools");

    const offlineEnv = JSON.parse(await readFile(envLog, "utf8")) as Record<string, unknown>;
    expect(offlineEnv.localSinkUrl).toBe("http://127.0.0.1:17612");
    expect(offlineEnv.localSinkToken).toBe(sinkToken);
    expect(offlineEnv.workerId).toBe("worker-offline");
    expect(offlineEnv.hasLocalSinkEnv).toBe(true);
    const childArgs = JSON.parse(String(offlineEnv.subagentChildArgs)) as string[];
    expect(childArgs).not.toContain(offlineExtensionPath);
    expect(childArgs).not.toContain("--no-builtin-tools");

    const manifestRaw = await readFile(path.join(root, "worker-offline", "session.json"), "utf8");
    expect(manifestRaw).not.toContain(sinkToken);
    expect(manifestRaw).not.toContain("localSink");
    await offlineEngine.close(offlineSession.sessionId);
    await offlineEngine.dispose();

    // Without a localSink the extension, its env and the sink token stay absent.
    const plainEngine = makeEngine();
    const plainSession = await plainEngine.startSession({
      workerId: "worker-native",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["shell", "filesystem"],
    });
    const plainArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(plainArgs).not.toContain(offlineExtensionPath);
    expect(plainArgs).not.toContain("--no-builtin-tools");
    const plainEnv = JSON.parse(await readFile(envLog, "utf8")) as Record<string, unknown>;
    expect(plainEnv.localSinkUrl).toBe("");
    expect(plainEnv.localSinkToken).toBe("");
    expect(plainEnv.workerId).toBe("");
    expect(plainEnv.hasLocalSinkEnv).toBe(false);
    await plainEngine.close(plainSession.sessionId);
    await plainEngine.dispose();
  });

  it("loads the browser extension only when the session declares browser capability", async () => {
    const browserExtensionPath = "/guest/browser-extension.js";
    const browserEngine = new PiWorkerEngine({
      sessionRoot: root,
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      subagentExtensionPath: "/guest/subagent-extension.js",
      browserExtensionPath,
      env: { ...process.env, FAKE_PI_ARGS_LOG: argsLog, FAKE_PI_ENV_LOG: envLog },
    });

    const withBrowser = await browserEngine.startSession({
      workerId: "worker-browser",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["remote_workspace", "browser"],
    });
    const browserArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    const browserExtensions = browserArgs.flatMap((value, index) =>
      value === "--extension" && browserArgs[index + 1] ? [browserArgs[index + 1]!] : [],
    );
    expect(browserExtensions.filter((p) => p === browserExtensionPath)).toHaveLength(1);
    await browserEngine.close(withBrowser.sessionId);
    await browserEngine.dispose();

    const plainSession = await browserEngine.startSession({
      workerId: "worker-no-browser",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["remote_workspace"],
    });
    const plainArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(plainArgs).not.toContain(browserExtensionPath);
    await browserEngine.close(plainSession.sessionId);
    await browserEngine.dispose();
  });

  it("omits workspace extension when workspaceExtensionPath option is not configured", async () => {
    const session = await engine.startSession({
      workerId: "worker-no-ws-path",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["remote_workspace"],
      workspaceBroker: { baseUrl: "http://127.0.0.1:18080", token: "tok-abc" },
    });
    const startArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
    expect(startArgs).toContain("--no-builtin-tools");
    expect(startArgs).not.toContain("workspace-extension.js");
    const envRecord = JSON.parse(await readFile(envLog, "utf8")) as Record<string, unknown>;
    expect(envRecord.workspaceUrl).toBe("http://127.0.0.1:18080");
    expect(envRecord.workspaceToken).toBe("tok-abc");
    expect(envRecord.workspaceAllowImages).toBe("0");
    await engine.close(session.sessionId);
  });

  it("writes partial token limits and rejects invalid ones before spawning Pi", async () => {
    const base = {
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "pi-rpc",
      systemPrompt: "",
      capabilities: ["shell" as const],
    };
    const readModels = async (workerId: string) => {
      const raw = await readFile(
        path.join(root, workerId, "home", ".pi", "agent", "models.json"),
        "utf8",
      );
      return JSON.parse(raw) as {
        providers: { mock: { models: Record<string, unknown>[] } };
      };
    };

    const session = await engine.startSession({
      ...base,
      workerId: "worker-partial-limits",
      modelBroker: {
        baseUrl: "http://127.0.0.1:17613",
        token: "tok",
        provider: "mock",
        model: "partial",
        api: "openai-completions",
        maxTokens: 4_096,
      },
    });
    const entry = (await readModels("worker-partial-limits")).providers.mock.models[0];
    expect(entry).toEqual({
      id: "partial",
      name: "partial",
      input: ["text", "image"],
      reasoning: false,
      maxTokens: 4_096,
    });
    await engine.close(session.sessionId);

    for (const patch of [
      { contextWindow: 0 },
      { maxTokens: -1 },
      { contextWindow: 4_096, maxTokens: 8_192 },
      { contextWindow: 1.5 },
    ]) {
      await expect(
        engine.startSession({
          ...base,
          workerId: "worker-invalid-limits",
          modelBroker: {
            baseUrl: "http://127.0.0.1:17613",
            token: "tok",
            provider: "mock",
            model: "partial",
            api: "openai-completions",
            ...patch,
          },
        }),
      ).rejects.toThrow(/contextWindow or maxTokens/);
    }
  });
});
