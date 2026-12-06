import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { smokeAuthHeaders } from "./smoke-auth.mjs";
import {
  controlPlaneEnv,
  createApi,
  createChecks,
  createTemporaryRoot,
  freePort,
  repositoryRoot,
  resolveResultPath,
  startControlPlane as startControlPlaneProcess,
  stopChild,
  writeJsonFile,
} from "./smoke-lib.mts";
import type { ModelConfigurationView, RouterView, VmInstanceView } from "@agent-in-box/protocol";

import { writeSmokeToken } from "./smoke-token.mjs";
const repository = repositoryRoot();
const temporary = await createTemporaryRoot("agent-in-box-phase14-");
const configDirectory = path.join(temporary, "config");
const children: ChildProcess[] = [];
const { checks, passed } = createChecks({ variant: "strings" });
const controlPlanePort = await freePort();
const provisioningPort = await freePort();
const provisioningSecret = Buffer.from("phase14-provisioning-secret-0123456789abcdef");
const vmId = "phase14-linux-vm";
const api = createApi({
  port: controlPlanePort,
  headers: () => smokeAuthHeaders(configDirectory),
  timeoutMs: 15_000,
  errorBody: "text",
});

async function startControlPlane(): Promise<void> {
  await writeFile(path.join(temporary, "provisioning.key"), provisioningSecret, { mode: 0o600 });
  const child = await startControlPlaneProcess({
    repository,
    port: controlPlanePort,
    env: controlPlaneEnv({
      port: controlPlanePort,
      dataRoot: temporary,
      configDirectory,
      extra: {
        AGENT_IN_BOX_PROVISIONING_PORT: String(provisioningPort),
        AGENT_IN_BOX_GUEST_RUNTIME_DIR: path.join(
          repository,
          "release",
          "guest-runtime",
          "linux-amd64",
        ),
      },
    }),
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(child);
}

try {
  const dist = (name: string) =>
    pathToFileURL(path.join(repository, "services/control-plane/dist", name)).href;
  const { AppDatabase } = await import(dist("persistence/database.js"));
  const seed = AppDatabase.open({ filename: path.join(temporary, "agent-in-box.sqlite") });
  await seed.migrate();
  const now = new Date().toISOString();
  const storageRoot = path.join(temporary, "vms", vmId);
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });
  await writeSmokeToken(path.join(storageRoot, "guest-agent.token"), "phase14-guest-token");
  await writeSmokeToken(path.join(storageRoot, "worker-rpc.token"), "phase14-worker-token");
  await seed.db
    .insertInto("images")
    .values({
      id: "phase14-image",
      name: "Phase 14 Ubuntu",
      os_family: "linux",
      os_version: "24.04",
      architecture: "amd64",
      version: "20261017",
      status: "available",
      size_bytes: 621284352,
      checksum: "a".repeat(64),
      local_path: path.join(temporary, "ubuntu.qcow2"),
      created_at: now,
      verified_at: now,
      source_url: "https://mirrors.tuna.tsinghua.edu.cn/example.img",
      file_name: "ubuntu.qcow2",
      downloaded_bytes: 621284352,
      error_code: null,
      error_message: null,
      updated_at: now,
      seed_local_path: null,
      manifest_json: JSON.stringify({ provisioning: "linux-desktop-worker" }),
      provisioning_profile: "linux-desktop-worker",
    })
    .execute();
  await seed.db
    .insertInto("vm_instances")
    .values({
      id: vmId,
      name: "Phase 14 Linux",
      image_id: "phase14-image",
      os_family: "linux",
      cpu_count: 4,
      memory_bytes: 8 * 1024 * 1024 * 1024,
      disk_bytes: 40 * 1024 * 1024 * 1024,
      storage_root: storageRoot,
      power_state: "stopped",
      guest_health: "unknown",
      created_at: now,
      last_started_at: null,
      provisioning_state: "waiting",
      provisioning_message: "phase14 pending",
      provisioning_started_at: now,
    })
    .execute();
  await seed.close();

  await startControlPlane();

  const provider = await api<ModelConfigurationView["providers"][number]>(
    "/api/v1/models/providers/phase14",
    {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: "https://models.example.test/v1",
        api: "openai-completions",
        credentialProviderId: "phase14",
        models: [{ id: "phase14-model" }],
        enabled: true,
      }),
    },
  );
  assert.equal(provider.id, "phase14");
  const selection = await api<ModelConfigurationView>("/api/v1/models/configuration", {
    method: "PUT",
    body: JSON.stringify({
      worker: { providerId: "phase14", model: "phase14-model" },
      router: { providerId: "phase14", model: "phase14-model" },
    }),
  });
  assert.deepEqual(selection.selection.worker, {
    providerId: "phase14",
    model: "phase14-model",
  });
  passed("Model Provider 与 Worker/Router 多套选择可通过前端 API 持久化");

  const router = await api<RouterView>("/api/v1/router/config", {
    method: "PUT",
    body: JSON.stringify({ providerId: "phase14", model: "phase14-model" }),
  });
  assert.equal(router.selectionSource, "settings");
  assert.equal(router.selectedProviderId, "phase14");
  passed("Router 可在空闲时切换模型并保留设置");

  const token = createHmac("sha256", provisioningSecret).update(vmId).digest("base64url");
  const base = `http://127.0.0.1:${provisioningPort}/v1/${vmId}/${token}/`;
  const userDataResponse = await fetch(`${base}user-data`);
  assert.equal(userDataResponse.status, 200);
  const userData = await userDataResponse.text();
  assert.match(userData, /xfce4/);
  assert.match(userData, /agent-in-box-worker/);
  assert.match(userData, /--rpc-token-file/);
  assert.doesNotMatch(userData, /phase14-guest-token/);
  const invalid = await fetch(`${base.replace(token, "invalid")}user-data`);
  assert.equal(invalid.status, 403);
  const vm = await api<VmInstanceView>(`/api/v1/vms/${vmId}`);
  assert.equal(vm.vm.provisioning.state, "installing");
  passed("Cloud-init provisioning 提供经过 token 校验的 user-data，且不泄漏 Guest Token");

  const ready = await fetch(`${base}ready`, { method: "POST" });
  assert.equal(ready.status, 200);
  const closed = await fetch(`${base}user-data`);
  assert.equal(closed.status, 410);
  const readyVm = await api<VmInstanceView>(`/api/v1/vms/${vmId}`);
  assert.equal(readyVm.vm.provisioning.state, "ready");
  passed("Provisioning 完成后撤销 bootstrap 数据并更新 VM 状态");

  console.log(`Phase 14 smoke passed ${checks.length} checks.`);
  const resultPath = resolveResultPath("AGENT_IN_BOX_PHASE14_RESULT", "phase14", {
    fileName: "latest-smoke.json",
    trim: false,
  });
  await writeJsonFile(
    resultPath,
    {
      status: "success",
      checks,
      realQemu: false,
      browserElectronUi: false,
      finishedAt: new Date().toISOString(),
    },
    { newline: false },
  );
} finally {
  for (const child of children) await stopChild(child);
  await rm(temporary, { recursive: true, force: true });
}
