import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { smokeAuthHeaders } from "./smoke-auth.mjs";
import {
  controlPlaneEnv,
  createTemporaryRoot,
  repositoryRoot,
  startControlPlane as startControlPlaneProcess,
  stopChild,
} from "./smoke-lib.mts";

const root = repositoryRoot();
const port = Number(process.env.SMOKE_PORT ?? "3981");
const baseUrl = `http://127.0.0.1:${port}`;
const temporary = await createTemporaryRoot("agent-in-box-smoke-");
const configDirectory = path.join(temporary, "config");
const homeDirectory = path.join(temporary, "home");
const targetRoot = path.join(temporary, "目标 数据 目录");
let child = null;
let log = "";

function controlPlaneEnvForScript() {
  return controlPlaneEnv({
    port,
    configDirectory,
    extra: {
      HOME: homeDirectory,
      USERPROFILE: homeDirectory,
      LOCALAPPDATA: path.join(homeDirectory, "AppData", "Local"),
      XDG_CONFIG_HOME: path.join(homeDirectory, ".config"),
      XDG_DATA_HOME: path.join(homeDirectory, ".local", "share"),
      AGENT_IN_BOX_WEB_ROOT: path.join(root, "apps", "web", "dist"),
      NODE_ENV: "test",
    },
  });
}

async function startControlPlane() {
  child = await startControlPlaneProcess({
    repository: root,
    port,
    env: controlPlaneEnvForScript(),
    onOutput: (chunk) => {
      log += chunk;
    },
    healthTimeoutMs: 20_000,
    healthIntervalMs: 250,
    healthErrorMessage: "control-plane did not become healthy",
  });
}

async function stopControlPlane() {
  if (!child) return;
  const stopping = child;
  child = null;
  await stopChild(stopping, 5000, { killTimeoutMs: 2000 });
}

async function json(method, route, body) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: smokeAuthHeaders(configDirectory, body ? { "content-type": "application/json" } : {}),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`${method} ${route} -> ${response.status}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

function createSeedData(dataRoot) {
  const files = {
    "images/base.qcow2": "base-image",
    "vms/vm-smoke/disk.qcow2": "vm-disk",
    "snapshots/vm-smoke/snap-1.qcow2": "snapshot",
    "artifacts/result.txt": "phase2-smoke-artifact",
    "downloads/cache.partial": "partial",
  };
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dataRoot, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

async function main() {
  mkdirSync(configDirectory, { recursive: true });
  mkdirSync(homeDirectory, { recursive: true });

  console.log(`[smoke] temporary data: ${temporary}`);
  await startControlPlane();
  console.log("[smoke] health ok");

  const onboarding = await json("GET", "/api/v1/onboarding");
  assert.equal(onboarding.required, true, JSON.stringify(onboarding));
  assert.equal(onboarding.dataRootSource, "default");
  const oldRoot = onboarding.dataRoot;
  createSeedData(oldRoot);

  const host = await json("GET", "/api/v1/host/inspection");
  console.log(
    `[smoke] host checks: ${host.checks.map((check) => `${check.id}=${check.status}`).join(", ")}`,
  );
  assert.equal(host.supported, true, "host must be a supported OS");
  assert.equal(host.ready, true, `host checks failed: ${JSON.stringify(host.checks)}`);

  const validation = await json("POST", "/api/v1/storage/validate", { path: targetRoot });
  assert.equal(validation.ok, true);
  assert.equal(validation.resolvedPath, targetRoot);

  const invalidResponse = await fetch(`${baseUrl}/api/v1/storage/validate`, {
    method: "POST",
    headers: smokeAuthHeaders(configDirectory, { "content-type": "application/json" }),
    body: JSON.stringify({ path: "relative/path" }),
  });
  assert.equal(invalidResponse.status, 200);
  const invalidBody = await invalidResponse.json();
  assert.equal(invalidBody.ok, false);
  assert.ok(invalidBody.errors.length > 0, "invalid paths must explain why they failed");

  const malformedResponse = await fetch(`${baseUrl}/api/v1/storage/validate`, {
    method: "POST",
    headers: smokeAuthHeaders(configDirectory, { "content-type": "application/json" }),
    body: JSON.stringify([]),
  });
  assert.equal(malformedResponse.status, 400);
  const malformedBody = await malformedResponse.json();
  assert.equal(malformedBody.ok, false);
  assert.equal(malformedBody.error.code, "validation_failed");

  const result = await json("POST", "/api/v1/onboarding/complete", {
    dataRoot: targetRoot,
    resourcePolicy: {
      hostReserveBytes: 2 * 1024 * 1024 * 1024,
      autoStartPolicy: "manual",
    },
    security: { requireApprovalForSensitiveActions: true },
    displayName: "Smoke Admin",
    preferredModelProvider: "anthropic",
    credentialsConfigured: true,
  });
  assert.equal(result.restartRequired, true);
  assert.equal(result.state.required, false);
  assert.equal(result.state.dataRoot, targetRoot);
  assert.equal(result.state.restartRequired, true);
  assert.equal(result.state.configuredDataRoot, targetRoot);
  assert.equal(result.state.localUser.displayName, "Smoke Admin");
  console.log(
    `[smoke] migrated ${result.storageMigration.filesCopied} files / ${result.storageMigration.bytesCopied} bytes`,
  );

  for (const [relative, content] of Object.entries({
    "images/base.qcow2": "base-image",
    "vms/vm-smoke/disk.qcow2": "vm-disk",
    "snapshots/vm-smoke/snap-1.qcow2": "snapshot",
    "artifacts/result.txt": "phase2-smoke-artifact",
  })) {
    assert.equal(readFileSync(path.join(targetRoot, relative), "utf8"), content);
    assert.equal(readFileSync(path.join(oldRoot, relative), "utf8"), content, "old data retained");
  }
  assert.equal(readFileSync(path.join(targetRoot, "agent-in-box.sqlite")).length > 0, true);

  await stopControlPlane();
  console.log("[smoke] restarting control plane with persisted data root");
  await startControlPlane();

  const after = await json("GET", "/api/v1/onboarding");
  assert.equal(after.required, false);
  assert.equal(after.dataRoot, targetRoot);
  assert.equal(after.restartRequired, false);
  assert.equal(after.configuredDataRoot, targetRoot);
  assert.equal(after.completedAt !== null, true);

  const storage = await json("GET", "/api/v1/storage");
  assert.equal(storage.root, targetRoot);
  assert.equal(storage.pendingMigration, null);
  assert.equal(
    storage.categories.find((item) => item.category === "vms").files,
    1,
    "VM files must be visible after restart",
  );
  const settings = await json("GET", "/api/v1/settings");
  assert.equal(settings.resourcePolicy.hostReserveBytes, 2 * 1024 * 1024 * 1024);

  console.log("[smoke] onboarding, migration and restart reconciliation passed");
}

try {
  await main();
} catch (error) {
  console.error(`[smoke] FAILED: ${error instanceof Error ? error.stack : String(error)}`);
  if (log) {
    console.error("--- control-plane log tail ---");
    console.error(log.split("\n").slice(-40).join("\n"));
  }
  process.exitCode = 1;
} finally {
  await stopControlPlane();
  rmSync(temporary, { recursive: true, force: true });
}
