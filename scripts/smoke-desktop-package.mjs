import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const temporary = mkdtempSync(path.join(os.tmpdir(), "agent-in-box-desktop-smoke-"));
const configDirectory = path.join(temporary, "config");
const reportPath = path.join(temporary, "report.json");

function executablePath() {
  if (process.platform === "win32") {
    return path.join(root, "release", "win-unpacked", "Agent-in-Box.exe");
  }
  if (process.platform === "darwin") {
    return path.join(
      root,
      "release",
      "mac",
      "Agent-in-Box.app",
      "Contents",
      "MacOS",
      "Agent-in-Box",
    );
  }
  return path.join(root, "release", "linux-unpacked", "agent-in-box");
}

const requests = new Set();
const gateway = createServer(async (request, response) => {
  response.setHeader("Content-Type", "application/json");
  if (request.method === "GET" && request.url === "/v1/models") {
    requests.add("discover");
    response.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    return;
  }
  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (body?.model === "fixture-model" && !request.headers.authorization) {
      requests.add("validate");
      const name = body.tools?.[0]?.function?.name;
      const message = name
        ? {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: "{}" } }],
          }
        : { role: "assistant", content: "pong" };
      response.end(
        JSON.stringify({
          id: "fixture",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }],
        }),
      );
      return;
    }
  }
  response.writeHead(404).end();
});

// Keep the smoke independent of an already-running desktop's broker ports.
async function freePorts() {
  const servers = Array.from({ length: 5 }, () => createServer());
  try {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve, reject) =>
            server.once("error", reject).listen(0, "127.0.0.1", resolve),
          ),
      ),
    );
    return servers.map((server) => String(server.address().port));
  } finally {
    for (const server of servers) server.close();
  }
}

async function main() {
  const [control, cua, router, plugin, provisioning] = await freePorts();
  await new Promise((resolve, reject) =>
    gateway.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const executable = executablePath();
  const env = {
    ...process.env,
    AGENT_IN_BOX_CONFIG_DIR: configDirectory,
    AGENT_IN_BOX_DATA_ROOT: path.join(temporary, "data"),
    AGENT_IN_BOX_SMOKE_MODEL_PORT: String(gateway.address().port),
    AGENT_IN_BOX_SMOKE_EXIT_MS: process.env.AGENT_IN_BOX_SMOKE_EXIT_MS ?? "8000",
    AGENT_IN_BOX_SMOKE_REPORT: reportPath,
    AGENT_IN_BOX_MODEL_BROKER_PORT: "0",
    AGENT_IN_BOX_WORKSPACE_BROKER_PORT: "0",
    AGENT_IN_BOX_CUA_BROKER_PORT: cua,
    AGENT_IN_BOX_PROVISIONING_PORT: provisioning,
    AGENT_IN_BOX_PLUGIN_DEV_PORT: plugin,
    AGENT_IN_BOX_ROUTER_BROKER_PORT: router,
    CONTROL_PLANE_PORT: process.env.SMOKE_CONTROL_PLANE_PORT ?? "0",
  };
  if (env.CONTROL_PLANE_PORT === "0") {
    env.CONTROL_PLANE_PORT = control;
  }
  if (process.env.AGENT_IN_BOX_SMOKE_LD_LIBRARY_PATH) {
    env.LD_LIBRARY_PATH = process.env.AGENT_IN_BOX_SMOKE_LD_LIBRARY_PATH;
  }

  const args = process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : [];
  // Packaged builds check GitHub Releases for updates by default; a smoke run
  // must stay offline and deterministic, so the startup check is turned off.
  mkdirSync(configDirectory, { recursive: true });
  writeFileSync(
    path.join(configDirectory, "app-config.json"),
    `${JSON.stringify({ version: 1, autoUpdateCheck: false })}\n`,
  );
  console.log(`[desktop-smoke] launching ${executable}`);
  const child = spawn(executable, args, {
    cwd: path.dirname(executable),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const exitCode = await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 60_000).unref()),
  ]);

  if (exitCode === "timeout") {
    child.kill("SIGKILL");
    throw new Error(`desktop smoke timed out\n${output.slice(-4000)}`);
  }

  if (!existsSync(reportPath)) {
    throw new Error(
      `desktop exited with ${String(exitCode)} before writing a smoke report\n${output.slice(-4000)}`,
    );
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  console.log(JSON.stringify(report, null, 2));
  assert.equal(report.ok, true, "control plane must be running in the packaged app");
  assert.equal(report.renderer.bridge, "object", "preload bridge must be exposed");
  assert.equal(report.renderer.requireType, "undefined", "renderer must not have require()");
  assert.equal(report.renderer.processType, "undefined", "renderer must not have Node process");
  assert.ok(
    report.renderer.url.startsWith("http://127.0.0.1:"),
    "renderer must load the local control plane UI",
  );
  assert.match(
    report.renderer.text,
    /文件保存在哪里？/,
    "React renderer must show the first-run wizard for a fresh data directory",
  );
  assert.equal(report.renderer.firstRun, true, "first-run model setup must reach the workspace");
  if (env.AGENT_IN_BOX_SMOKE_SKIP_MODEL === "1") {
    assert.equal(requests.size, 0, "skipping model setup must not contact the fixture");
    console.log("[desktop-smoke] workspace without a configured model passed");
    return;
  }
  assert.deepEqual(requests, new Set(["discover", "validate"]));
  console.log("[desktop-smoke] first-run model discovery, validation and workspace passed");
}

try {
  await main();
} catch (error) {
  console.error(`[desktop-smoke] FAILED: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
} finally {
  gateway.close();
  rmSync(temporary, { recursive: true, force: true, maxRetries: 8 });
}
