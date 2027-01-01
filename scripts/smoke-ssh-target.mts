import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkerView } from "@agent-in-box/protocol";
import WebSocket from "ws";
import { smokeAuthHeaders } from "./smoke-auth.mjs";
import {
  controlPlaneEnv,
  createTemporaryRoot,
  delay,
  freePort,
  repositoryRoot,
  resolveResultPath,
  startControlPlane as startControlPlaneProcess,
  stopChild,
  writeJsonFile,
} from "./smoke-lib.mts";

const execFileAsync = promisify(execFile);
const repository = repositoryRoot();
const mode =
  process.env.AGENT_IN_BOX_SSH_SMOKE_MODE?.trim() ||
  (process.platform === "win32" ? "wsl" : "local");
const resultPath = resolveResultPath("AGENT_IN_BOX_SSH_RESULT", "phase15");

function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function runRemoteShell(script: string, timeoutMs = 60_000): Promise<string> {
  let bin = "bash";
  let args: string[];
  if (mode === "wsl") {
    bin = "wsl.exe";
    args = ["-u", "root", "-e", "bash", "-lc", script];
  } else if (process.getuid && process.getuid() !== 0) {
    bin = "sudo";
    args = ["-n", "bash", "-lc", script];
  } else {
    args = ["-lc", script];
  }
  const { stdout } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return String(stdout);
}

async function canConnectTcp(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port, timeout: 700 });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

function proofSseChunks(
  opts: { toolName?: string; toolArgs?: unknown; text?: string },
  counter: { n: number },
): string[] {
  const created = Math.floor(Date.now() / 1000);
  const base = {
    id: "chatcmpl-ssh-smoke",
    object: "chat.completion.chunk",
    created,
    model: "mock-remote",
  };
  const lines: string[] = [];
  if (opts.toolName) {
    counter.n += 1;
    const callId = `call_ssh_smoke_${counter.n}`;
    const argsJson = JSON.stringify(opts.toolArgs ?? {});
    const mid = Math.max(1, Math.floor(argsJson.length / 2));
    const chunks = [
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  index: 0,
                  id: callId,
                  type: "function",
                  function: { name: opts.toolName, arguments: "" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(0, mid) } }] },
            finish_reason: null,
          },
        ],
      },
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: argsJson.slice(mid) } }] },
            finish_reason: null,
          },
        ],
      },
      {
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      },
    ];
    for (const chunk of chunks) lines.push(`data: ${JSON.stringify(chunk)}\n\n`);
  } else {
    const chunks = [
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: opts.text ?? "已完成" },
            finish_reason: null,
          },
        ],
      },
      {
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      },
    ];
    for (const chunk of chunks) lines.push(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  lines.push("data: [DONE]\n\n");
  return lines;
}

async function main(): Promise<void> {
  const temporary = await createTemporaryRoot("agent-in-box-ssh-smoke-");
  const configDirectory = path.join(temporary, "config");
  await mkdir(configDirectory, { recursive: true });
  const bundlePath = path.join(
    repository,
    "release",
    "remote-worker-runtime",
    "remote-worker-linux-x64.tar.gz",
  );
  const cpPort = await freePort();
  const modelBrokerPort = await freePort();
  const cuaBrokerPort = await freePort();
  const workspaceBrokerPort = await freePort();
  const routerBrokerPort = await freePort();
  const provisioningPort = await freePort();
  const pluginDevPort = await freePort();
  const mockLlmPort = await freePort();

  const upstreamSecret = "ssh-smoke-upstream-api-key-secret-2026";
  const proofContent = "AIB_SSH_REMOTE_PROOF_V1";
  const secondContent = "second file via remote write tool";
  const proofBytes = Buffer.from(proofContent);
  const secondBytes = Buffer.from(secondContent);
  const approvedActionTypes: string[] = [];
  const upstreamAuths: string[] = [];
  let phase2Hang = false;
  const sseCounter = { n: 0 };

  const mockLlm = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      upstreamAuths.push(String(req.headers.authorization ?? ""));
      let body: { messages?: Array<{ role: string }> } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof body;
      } catch {
        res.writeHead(400).end();
        return;
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      // Tool messages belonging to the current task turn (after the latest user prompt),
      // because multi-prompt Workers retain earlier tasks' tool results in history.
      let lastUserIndex = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      const toolCount = messages.slice(lastUserIndex + 1).filter((m) => m.role === "tool").length;
      let reply: { toolName?: string; toolArgs?: unknown; text?: string };
      if (phase2Hang) {
        if (toolCount === 0) {
          reply = { toolName: "bash", toolArgs: { command: "sleep 120", timeout: 60 } };
        } else {
          const lastTool = [...messages].reverse().find((m) => m.role === "tool") as
            { content?: unknown } | undefined;
          const snippet = JSON.stringify(lastTool?.content ?? "").slice(0, 400);
          reply = { text: `收到中止，停止远程操作。（工具结果摘要：${snippet}）` };
        }
      } else if (toolCount === 0) {
        reply = {
          toolName: "bash",
          toolArgs: { command: `printf ${proofContent} > ${q(proofPath)}`, timeout: 60 },
        };
      } else if (toolCount === 1) {
        reply = { toolName: "write", toolArgs: { path: secondPath, content: secondContent } };
      } else if (toolCount === 2) {
        reply = { toolName: "read", toolArgs: { path: proofPath } };
      } else if (toolCount === 3) {
        reply = {
          toolName: "task_complete",
          toolArgs: {
            summary: "远程 SSH 工作区部署与证据校验完成",
            evidence: [
              {
                type: "file",
                path: proofPath,
                sha256: sha256(proofBytes),
                sizeBytes: proofBytes.length,
              },
              {
                type: "file",
                path: secondPath,
                sha256: sha256(secondBytes),
                sizeBytes: secondBytes.length,
              },
            ],
            artifacts: [
              {
                path: proofPath,
                sha256: sha256(proofBytes),
                sizeBytes: proofBytes.length,
                name: "proof.txt",
              },
              {
                path: secondPath,
                sha256: sha256(secondBytes),
                sizeBytes: secondBytes.length,
                name: "second.txt",
              },
            ],
          },
        };
      } else {
        reply = { text: "远程任务已全部完成。" };
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      for (const chunk of proofSseChunks(reply, sseCounter)) res.write(chunk);
      res.end();
    });
  });
  await new Promise<void>((resolve) => mockLlm.listen(mockLlmPort, "127.0.0.1", () => resolve()));

  // Provision an isolated temporary OpenSSH server (local Linux or inside WSL).
  let remoteBase = "";
  const sshPort = await freePort();
  let sshHost = "127.0.0.1";
  let clientPrivateKey = "";

  if (mode === "wsl") {
    remoteBase = (await runRemoteShell("mktemp -d /tmp/aib-ssh-smoke-XXXXXX")).trim();
  } else {
    remoteBase = (await runRemoteShell(`mktemp -d ${q("/tmp/aib-ssh-smoke-XXXXXX")}`)).trim();
  }
  assert.match(
    remoteBase,
    /^\/tmp\/aib-ssh-smoke-[A-Za-z0-9]+$/,
    `unexpected remote temp dir ${remoteBase}`,
  );
  const workspacePath = `${remoteBase}/workspace`;
  const remoteRuntimeRoot = `${remoteBase}/agent-state`;
  const proofPath = `${workspacePath}/proof.txt`;
  const secondPath = `${workspacePath}/second.txt`;

  let controlPlane: ChildProcess | undefined;
  let cpLog = "";
  const passed: string[] = [];

  const api = async <T = Record<string, unknown>,>(
    route: string,
    init: RequestInit & { timeoutMs?: number } = {},
  ): Promise<{ status: number; body: T }> => {
    const { timeoutMs, ...rest } = init;
    const headers = new Headers(smokeAuthHeaders(configDirectory));
    for (const [k, v] of Object.entries(rest.headers ?? {})) headers.set(k, v as string);
    if (rest.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await fetch(`http://127.0.0.1:${cpPort}${route}`, {
      ...rest,
      headers,
      signal: AbortSignal.timeout(timeoutMs ?? 60_000),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }
    return { status: response.status, body: parsed as T };
  };
  const post = <T = Record<string, unknown>,>(
    route: string,
    body: unknown = {},
    timeoutMs?: number,
  ) =>
    api<T>(route, {
      method: "POST",
      body: JSON.stringify(body),
      ...(timeoutMs ? { timeoutMs } : {}),
    });

  try {
    await runRemoteShell(
      [
        "set -e",
        "mkdir -p /run/sshd",
        `mkdir -p ${q(workspacePath)}`,
        `ssh-keygen -q -t ed25519 -N '' -f ${q(remoteBase)}/host_key`,
        `ssh-keygen -q -t ed25519 -N '' -f ${q(remoteBase)}/client_key`,
        `cp ${q(remoteBase)}/client_key.pub ${q(remoteBase)}/authorized_keys`,
        `chmod 700 ${q(remoteBase)}`,
        `chmod 755 ${q(workspacePath)}`,
        `chmod 600 ${q(remoteBase)}/host_key ${q(remoteBase)}/client_key ${q(remoteBase)}/authorized_keys`,
      ].join(" && "),
    );

    const listenAddress = mode === "wsl" ? "0.0.0.0" : "127.0.0.1";
    const sshdConfig = [
      `Port ${sshPort}`,
      `ListenAddress ${listenAddress}`,
      `HostKey ${remoteBase}/host_key`,
      `PidFile ${remoteBase}/sshd.pid`,
      `AuthorizedKeysFile ${remoteBase}/authorized_keys`,
      "PermitRootLogin prohibit-password",
      "PubkeyAuthentication yes",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "AllowTcpForwarding yes",
      "PermitOpen 127.0.0.1:*",
      "PermitListen 127.0.0.1:*",
      "GatewayPorts no",
      "AllowAgentForwarding no",
      "Subsystem sftp internal-sftp",
      "StrictModes no",
      "PrintMotd no",
      "",
    ].join("\n");
    const b64 = Buffer.from(sshdConfig, "utf8").toString("base64");
    await runRemoteShell(
      `echo ${b64} | base64 -d > ${q(remoteBase)}/sshd_config && /usr/sbin/sshd -f ${q(remoteBase)}/sshd_config -E ${q(remoteBase)}/sshd.log`,
    );

    const candidateHosts =
      mode === "wsl"
        ? [
            "127.0.0.1",
            ...(await runRemoteShell("hostname -I"))
              .trim()
              .split(/\s+/)
              .filter((h) => net.isIP(h) === 4),
          ]
        : ["127.0.0.1"];
    sshHost = "";
    for (let attempt = 0; attempt < 20 && !sshHost; attempt += 1) {
      for (const candidate of candidateHosts) {
        if (await canConnectTcp(candidate, sshPort)) {
          sshHost = candidate;
          break;
        }
      }
      if (!sshHost) await delay(200);
    }
    if (!sshHost) {
      const log = await runRemoteShell(`cat ${q(remoteBase)}/sshd.log 2>/dev/null || true`).catch(
        () => "",
      );
      throw new Error(`临时 sshd 不可达（sshPort=${sshPort}）：${log}`);
    }
    clientPrivateKey = await runRemoteShell(`cat ${q(remoteBase)}/client_key`);
    passed.push(`临时 OpenSSH 服务已启动并可达（${mode}，${sshHost}:${sshPort}）`);

    // Seed model provider (text-only model -> proves SSH Workers do not require multimodal screenshots).
    const modelCredentialsPath = path.join(configDirectory, "model-credentials.json");
    await writeFile(
      modelCredentialsPath,
      JSON.stringify({ "model:ssh-smoke-key": upstreamSecret }),
      { mode: 0o600 },
    );
    const distUrl = (rel: string) =>
      new URL(
        `file://${path.join(repository, "services", "control-plane", "dist", rel).replace(/\\/g, "/")}`,
      ).href;
    const { AppDatabase } = (await import(
      distUrl("persistence/database.js")
    )) as typeof import("../services/control-plane/src/persistence/database.ts");
    const { ModelProviderService } = (await import(
      distUrl("models/model-provider.service.js")
    )) as typeof import("../services/control-plane/src/models/model-provider.service.ts");
    const { SettingsService } = (await import(
      distUrl("settings/settings.service.js")
    )) as typeof import("../services/control-plane/src/settings/settings.service.ts");
    const seedDb = AppDatabase.open({
      filename: path.join(temporary, "data", "agent-in-box.sqlite"),
    });
    await seedDb.migrate();
    await new ModelProviderService(seedDb.db).upsert("ssh-smoke-model", {
      baseUrl: `http://127.0.0.1:${mockLlmPort}/v1`,
      api: "openai-completions",
      credentialProviderId: "ssh-smoke-key",
      models: [{ id: "mock-remote", input: ["text"] }],
      enabled: true,
    });
    await new SettingsService(seedDb.db).updateModelSelection({
      worker: { providerId: "ssh-smoke-model", model: "mock-remote" },
    });
    await seedDb.close();

    controlPlane = await startControlPlaneProcess({
      repository,
      port: cpPort,
      env: controlPlaneEnv({
        port: cpPort,
        dataRoot: path.join(temporary, "data"),
        configDirectory,
        extra: {
          // Task events can wake Router independently of the Worker fixture.
          AGENT_IN_BOX_ROUTER_PI_BINARY: process.execPath,
          AGENT_IN_BOX_ROUTER_PI_ARGS: JSON.stringify([
            path.join(repository, "packages/agent-runtime/src/testing/fake-pi.mjs"),
          ]),
          AGENT_IN_BOX_MODEL_BROKER_PORT: String(modelBrokerPort),
          AGENT_IN_BOX_CUA_BROKER_PORT: String(cuaBrokerPort),
          AGENT_IN_BOX_WORKSPACE_BROKER_PORT: String(workspaceBrokerPort),
          AGENT_IN_BOX_ROUTER_BROKER_PORT: String(routerBrokerPort),
          AGENT_IN_BOX_PROVISIONING_PORT: String(provisioningPort),
          AGENT_IN_BOX_PLUGIN_DEV_PORT: String(pluginDevPort),
          AGENT_IN_BOX_SUPERVISOR_URL: `http://127.0.0.1:${await freePort()}`,
          AGENT_IN_BOX_MODEL_CREDENTIALS_FILE: modelCredentialsPath,
          AGENT_IN_BOX_CREDENTIAL_BRIDGE_DESCRIPTOR: "",
          AGENT_IN_BOX_REMOTE_WORKER_BUNDLE: bundlePath,
          AGENT_IN_BOX_SSH_MASTER_KEY_FILE: path.join(configDirectory, "ssh-master.key"),
          AGENT_IN_BOX_SSH_KNOWN_HOSTS: path.join(configDirectory, "empty_known_hosts"),
          AGENT_IN_BOX_WORKSPACE_BROKER_HOST: "127.0.0.1",
        },
      }),
      onOutput: (chunk) => {
        cpLog = (cpLog + chunk).slice(-60_000);
      },
      healthTimeoutMs: 60_000,
    });

    // 1. Profile + TOFU + test connection.
    const profileRes = await post<{ id: string }>("/api/v1/ssh/profiles", {
      name: "SSH 远程目标冒烟档案",
      host: sshHost,
      port: sshPort,
      username: "root",
      authType: "private_key",
      privateKey: clientPrivateKey,
      defaultWorkspacePath: workspacePath,
      commandApproval: "non_readonly",
      execTimeoutMs: 300_000,
    });
    assert.equal(profileRes.status, 201, JSON.stringify(profileRes.body));
    const profileId = profileRes.body.id;
    const firstTest = await post("/api/v1/ssh/profiles/" + profileId + "/test", {}, 60_000);
    assert.equal(firstTest.status, 409, JSON.stringify(firstTest.body));
    const challengeDetails = (
      firstTest.body as {
        error?: { details?: { reason?: string; challengeId?: string; fingerprint?: string } };
      }
    ).error?.details;
    assert.equal(challengeDetails?.reason, "ssh_host_key_untrusted");
    assert.match(challengeDetails!.fingerprint!, /^SHA256:/);
    const confirmRes = await post("/api/v1/ssh/host-keys/confirm", {
      challengeId: challengeDetails!.challengeId,
    });
    assert.equal(confirmRes.status, 200, JSON.stringify(confirmRes.body));
    const secondTest = await post<{ supported: boolean; libc: string; ok: boolean }>(
      `/api/v1/ssh/profiles/${profileId}/test`,
      {},
      60_000,
    );
    assert.equal(secondTest.status, 200, JSON.stringify(secondTest.body));
    assert.equal(secondTest.body.supported, true);
    assert.equal(secondTest.body.libc, "glibc");
    passed.push("TOFU 首次拦截 → 指纹确认 → 私钥认证连接与 Linux x86_64 glibc 预检通过");

    // 2. Target creation, Hypervisor-only guards, connect + bundle install + tunnels + supervisor.
    const targetCreate = await post<{ vm: { id: string; targetKind?: string } }>(
      "/api/v1/ssh/targets",
      {
        profileId,
        name: "SSH 远程 Linux 主机",
        defaultWorkspacePath: workspacePath,
      },
    );
    assert.equal(targetCreate.status, 200, JSON.stringify(targetCreate.body));
    const targetId = targetCreate.body.vm.id;
    assert.equal(targetCreate.body.vm.targetKind, "ssh");
    const upd = await api(`/api/v1/ssh/targets/${targetId}`, {
      method: "PATCH",
      body: JSON.stringify({ defaultWorkspacePath: workspacePath, remoteRuntimeRoot }),
    });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));

    const suspendRes = await post(`/api/v1/vms/${targetId}/suspend`, {});
    assert.equal(suspendRes.status, 400, "SSH 目标必须拒绝休眠");
    const snapshotRes = await post(`/api/v1/vms/${targetId}/snapshots`, { label: "x" });
    assert.equal(snapshotRes.status, 400, "SSH 目标必须拒绝快照");
    const backupCreateRes = await post(`/api/v1/projects/nonexistent/backups`, { label: "x" });
    void backupCreateRes;
    passed.push("SSH 目标拒绝休眠与整机快照（不调用 QEMU Supervisor）");

    const started = await post<{
      vm: { powerState: string };
      ssh?: { workerRpcHealthy?: boolean };
    }>(`/api/v1/vms/${targetId}/start`, {}, 300_000);
    assert.ok(
      started.status === 200 || started.status === 201,
      `${started.status} ${JSON.stringify(started.body)}\nCP LOG:\n${cpLog.slice(-6000)}`,
    );
    assert.equal(started.body.vm.powerState, "running");
    assert.equal(started.body.ssh?.workerRpcHealthy, true);
    const remoteBundleCheck = await runRemoteShell(
      `test -d ${q(remoteRuntimeRoot + "/bundles")} && ls ${q(remoteRuntimeRoot + "/bundles")}`,
    );
    assert.ok(remoteBundleCheck.trim().length >= 64, "bundle 目录应安装在配置的远端运行时根目录下");
    passed.push(
      "SFTP 上传自包含运行时包、远端哈希自检、用户态 Supervisor 启动、Worker RPC 正向/反向隧道握手成功",
    );

    // 3. Project binding + Worker session on SSH target + brokered tools + approvals + remote evidence + artifacts.
    const projectRes = await post<{ project?: { id: string }; id?: string }>("/api/v1/projects", {
      name: "SSH 远程执行项目",
      description: "SSH remote target smoke",
    });
    assert.equal(projectRes.status, 201, JSON.stringify(projectRes.body));
    const projectId = projectRes.body.project?.id ?? projectRes.body.id!;
    const bindRes = await post(`/api/v1/projects/${projectId}/bindings`, {
      vmId: targetId,
      guestWorkspacePath: workspacePath,
      isPrimary: true,
    });
    assert.ok(bindRes.status === 200 || bindRes.status === 201, JSON.stringify(bindRes.body));
    const convRes = await post<{ id: string }>(`/api/v1/projects/${projectId}/conversations`, {
      title: "远程会话",
    });
    assert.equal(convRes.status, 201, JSON.stringify(convRes.body));
    const conversationId = convRes.body.id;

    const workerRes = await post<{
      worker?: { id: string; capabilitySet?: string[] };
      id?: string;
    }>(
      "/api/v1/workers",
      {
        projectId,
        vmId: targetId,
        conversationId,
        providerId: "ssh-smoke-model",
        model: "mock-remote",
        forceNew: true,
      },
      240_000,
    );
    assert.ok(
      workerRes.status === 200 || workerRes.status === 201,
      `${JSON.stringify(workerRes.body)}\nCP LOG:\n${cpLog.slice(-6000)}`,
    );
    const workerId = workerRes.body.worker?.id ?? workerRes.body.id!;
    passed.push("SSH 目标会话 Worker 启动（运行真实远端 Pi，纯文本模型可用）");

    const promptRes = await post<{ taskId: string }>(
      `/api/v1/workers/${workerId}/prompt`,
      { text: "在远程主机创建 proof.txt 和 second.txt，验证后完成任务并回收产物。" },
      60_000,
    );
    assert.ok(promptRes.status === 200 || promptRes.status === 201, JSON.stringify(promptRes.body));
    const task1Id = promptRes.body.taskId;

    let task1Status = "";
    const deadline1 = Date.now() + 180_000;
    while (Date.now() < deadline1) {
      const pending = await api<Array<{ id: string; actionType: string }>>(
        `/api/v1/approvals?status=pending&taskId=${taskIdParam(task1Id)}`,
      );
      for (const approval of pending.body ?? []) {
        approvedActionTypes.push(approval.actionType);
        const approve = await post(`/api/v1/approvals/${approval.id}/approve`, {
          note: "smoke 自动批准以验证闭环",
        });
        assert.ok(approve.status === 200 || approve.status === 201, JSON.stringify(approve.body));
      }
      const detail = await api<{
        task?: { status?: string; latestSummary?: string; errorMessage?: string };
      }>(`/api/v1/tasks/${task1Id}`);
      const status = detail.body.task?.status ?? "";
      if (status === "awaiting_acceptance") {
        task1Status = status;
        break;
      }
      if (
        status === "completed" ||
        status === "blocked" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        task1Status = status;
        if (status !== "completed") {
          throw new Error(
            `任务未通过完成验证而进入 ${status}: ${JSON.stringify(detail.body.task)}\nCP LOG:\n${cpLog.slice(-8000)}`,
          );
        }
        break;
      }
      await delay(300);
    }
    assert.equal(
      task1Status,
      "awaiting_acceptance",
      `任务1提交 task_complete 后应进入 awaiting_acceptance，当前 ${task1Status}\nCP LOG:\n${cpLog.slice(-8000)}`,
    );

    // Unified online/offline acceptance: human verifies criteria and accepts via
    // HTTP before the task becomes completed and dependents can unlock.
    const acceptanceView = await api<{ criteria?: Array<{ id: string }> }>(
      `/api/v1/tasks/${task1Id}/acceptance`,
    );
    const criteriaRows = acceptanceView.body.criteria ?? [];
    assert.ok(criteriaRows.length > 0, "待验收任务应有验收标准");
    const recordedResults = await post(`/api/v1/tasks/${task1Id}/acceptance/results`, {
      results: criteriaRows.map((criterion) => ({
        id: criterion.id,
        status: "passed",
        evidence: ["smoke 已核对远端证据与产物"],
      })),
    });
    assert.ok(
      recordedResults.status === 200 || recordedResults.status === 201,
      JSON.stringify(recordedResults.body),
    );
    const humanReview = await post<{
      review?: { reviewer?: string; verdict?: string };
      task?: { status?: string };
    }>(`/api/v1/tasks/${task1Id}/reviews`, {
      verdict: "accepted",
      notes: "smoke 人工验收通过",
    });
    assert.ok(
      humanReview.status === 200 || humanReview.status === 201,
      JSON.stringify(humanReview.body),
    );
    assert.equal(humanReview.body.review?.reviewer, "human");
    assert.equal(humanReview.body.task?.status, "completed");
    task1Status = humanReview.body.task.status;
    assert.ok(
      approvedActionTypes.includes("bash"),
      `应有 bash 审批记录，实际 ${approvedActionTypes.join(",")}`,
    );
    assert.ok(
      approvedActionTypes.includes("write"),
      `应有 write 审批记录，实际 ${approvedActionTypes.join(",")}`,
    );
    assert.ok(
      upstreamAuths.every((h) => h === `Bearer ${upstreamSecret}`),
      "远端 Pi 必须经宿主 Model Broker 使用上游密钥",
    );

    // Verify files actually exist on the Linux remote host, not Windows.
    const remoteProof = await runRemoteShell(`cat ${q(proofPath)}`);
    assert.equal(remoteProof, proofContent);
    const remoteSecond = await runRemoteShell(`cat ${q(secondPath)}`);
    assert.equal(remoteSecond, secondContent);

    const taskDetail = await api<{ artifacts: Array<{ id: string; name: string }> }>(
      `/api/v1/tasks/${task1Id}`,
    );
    assert.ok(
      taskDetail.body.artifacts.length >= 2,
      `应回收至少 2 个远端产物，实际 ${taskDetail.body.artifacts.length}`,
    );
    const artifactRes = await fetch(
      `http://127.0.0.1:${cpPort}/api/v1/tasks/${task1Id}/artifacts/${taskDetail.body.artifacts[0]!.id}/content`,
      {
        headers: smokeAuthHeaders(configDirectory),
      },
    );
    assert.equal(artifactRes.status, 200);
    const downloadedBytes = Buffer.from(await artifactRes.arrayBuffer());
    assert.ok(
      [proofContent, secondContent].includes(downloadedBytes.toString("utf8")),
      "回收的宿主产物内容必须与远端一致",
    );
    const trace = await api<{ actions: Array<{ type: string; status: string }> }>(
      `/api/v1/tasks/${task1Id}/trace`,
    );
    assert.ok(trace.body.actions.some((a) => a.type === "bash" && a.status === "executed"));
    assert.ok(trace.body.actions.some((a) => a.type === "write" && a.status === "executed"));
    passed.push(
      "Agent bash/write 审批后执行、read 只读免审、task_complete 远端独立校验、远端产物回收到宿主 Artifacts/Trace 闭环通过",
    );

    // 4. Human interactive terminal exclusive takeover over real SSH PTY.
    phase2Hang = true;
    await waitForCondition(async () => {
      const currentWorker = await api<WorkerView>(`/api/v1/workers/${workerId}`);
      assert.equal(currentWorker.status, 200, "查询 Worker 状态失败");
      return currentWorker.body.worker.status === "idle";
    }, 30_000);
    const prompt2 = await post<{ taskId: string }>(
      `/api/v1/workers/${workerId}/prompt`,
      { text: "运行一个持续进程观察接管" },
      60_000,
    );
    assert.ok(prompt2.status === 200 || prompt2.status === 201, JSON.stringify(prompt2.body));
    const task2Id = prompt2.body.taskId;
    await waitForCondition(async () => {
      const pending = await api<Array<{ id: string }>>(
        `/api/v1/approvals?status=pending&taskId=${task2Id}`,
      );
      for (const item of pending.body ?? []) {
        await post(`/api/v1/approvals/${item.id}/approve`, {});
      }
      const sleepRunning = await runRemoteShell("ps -eo comm= | grep -x sleep || true");
      return sleepRunning.split(/\r?\n/).some((line) => line.trim() === "sleep");
    }, 30_000).catch(async (err: unknown) => {
      const diag = await api<{ events?: Array<{ type: string; payload: unknown }> }>(
        `/api/v1/tasks/${task2Id}?eventLimit=10`,
      );
      throw new Error(
        `等待远端 sleep 进程启动超时：${JSON.stringify(diag.body.events?.map((e) => e.payload))}; ${String(err)}`,
      );
    });
    passed.push("第二轮远端长命令 sleep 120 审批通过并确认在远端 Linux 进程表真实运行");

    const termSession = await post<{ webSocketUrl: string; lease?: { id: string } }>(
      `/api/v1/vms/${targetId}/terminal/sessions`,
      { cols: 100, rows: 30 },
      60_000,
    );
    assert.equal(
      termSession.status,
      200,
      `${JSON.stringify(termSession.body)}\nCP LOG:\n${cpLog.slice(-6000)}`,
    );
    const control = await api<{ state: string }>(`/api/v1/vms/${targetId}/control`);
    assert.equal(control.body.state, "human");

    const wsUrl = `ws://127.0.0.1:${cpPort}${termSession.body.webSocketUrl}`;
    const ws = new WebSocket(wsUrl, { origin: `http://127.0.0.1:${cpPort}` });
    let ptyOut = "";
    let gotReady = false;
    ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) ptyOut += data.toString();
      else {
        try {
          const msg = JSON.parse(data.toString()) as { type?: string };
          if (msg.type === "ready") gotReady = true;
        } catch {
          // ignore
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await waitForCondition(() => Promise.resolve(gotReady), 15_000);
    ws.send(Buffer.from("printf 'AIB_%s\\n' 'PTY_PROOF'\n"));
    await waitForCondition(() => Promise.resolve(ptyOut.includes("AIB_PTY_PROOF")), 15_000);
    ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 25 }));
    ws.send(Buffer.from("stty size\n"));
    await waitForCondition(() => Promise.resolve(/25\s+90/.test(ptyOut)), 10_000);

    let lastTask2Diag = "";
    await waitForCondition(async () => {
      const d = await api<{
        task?: { status?: string; errorCode?: string; errorMessage?: string };
        events?: Array<{ type: string; payload: unknown }>;
      }>(`/api/v1/tasks/${task2Id}?eventLimit=15`);
      lastTask2Diag = JSON.stringify({
        status: d.body.task?.status,
        errorCode: d.body.task?.errorCode,
        errorMessage: d.body.task?.errorMessage,
        events: (d.body.events ?? []).map(
          (e) => `${e.type}:${JSON.stringify(e.payload).slice(0, 200)}`,
        ),
      });
      return d.body.task?.status === "blocked" && d.body.task?.errorCode === "human_control_active";
    }, 20_000).catch((err: unknown) => {
      throw new Error(`等待 human_control_active 超时，最后观测=${lastTask2Diag}; ${String(err)}`);
    });
    await waitForCondition(async () => {
      const sleepLeft = await runRemoteShell("ps -eo comm= | grep -x sleep || true");
      return !sleepLeft.split(/\r?\n/).some((line) => line.trim() === "sleep");
    }, 10_000);
    ws.close(1000);
    await delay(500);
    const leaseId = termSession.body.lease?.id;
    if (leaseId) {
      await post(`/api/v1/vms/${targetId}/lease/release`, { leaseId });
    }
    const controlAfter = await api<{ state: string }>(`/api/v1/vms/${targetId}/control`);
    assert.notEqual(controlAfter.body.state, "human");
    passed.push(
      "人工交互 PTY 终端（输出/resize/ Lease 校验）独占接管，中止运行中 AI 远程命令、终止远端 sleep 进程组并阻塞任务（human_control_active）",
    );

    await writeJsonFile(resultPath, {
      ok: true,
      mode,
      remoteHost: `${sshHost}:${sshPort}`,
      passed: true,
      checks: passed,
      approvedActionTypes,
      finishedAt: new Date().toISOString(),
    });
    console.log(`\n✅ SSH 远程主机端到端冒烟全部通过（${passed.length} 项）`);
    for (const item of passed) console.log(`  ✓ ${item}`);
    console.log(`结果文件：${resultPath}`);
  } catch (error) {
    console.error("\n❌ SSH 远程主机端到端冒烟失败:", error);
    console.error("--- Control Plane 日志尾部 ---\n" + cpLog.slice(-12000));
    try {
      const remoteLog = await runRemoteShell(
        `cat ${q(remoteRuntimeRoot)}/logs/worker.log 2>/dev/null | tail -n 40 || true; cat ${q(remoteRuntimeRoot)}/status.json 2>/dev/null || true`,
      );
      console.error("--- 远端 Worker/Supervisor 日志与状态 ---\n" + remoteLog);
    } catch {
      // ignore
    }
    await writeJsonFile(resultPath, {
      ok: false,
      passed: false,
      checks: passed,
      error: String(error),
      cpLogTail: cpLog.slice(-8000),
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    try {
      if (controlPlane) await stopChild(controlPlane);
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => mockLlm.close(() => resolve())).catch(() => undefined);
    // Remote fixture cleanup via direct shell (not product SSH) so it never depends on tunnels.
    try {
      const cleanup = [
        `spid=$(sed -n 's/.*"supervisorPid": *\\([0-9]*\\).*/\\1/p' ${q(remoteRuntimeRoot)}/status.json 2>/dev/null | head -n 1)`,
        'case "$spid" in (*[!0-9]*|"") ;; (*) kill -TERM "$spid" 2>/dev/null || true; sleep 1; kill -KILL "$spid" 2>/dev/null || true ;; esac',
        `mpid=$(cat ${q(remoteBase)}/sshd.pid 2>/dev/null || true)`,
        'case "$mpid" in (*[!0-9]*|"") ;; (*) kids=$(pgrep -P "$mpid" 2>/dev/null || true); for k in $kids $mpid; do kill -TERM "$k" 2>/dev/null || true; done ;; esac',
        `rm -rf -- ${q(remoteBase)}`,
      ].join("; ");
      await runRemoteShell(cleanup, 30_000).catch(() => undefined);
    } catch {
      // ignore
    }
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

function taskIdParam(id: string): string {
  return encodeURIComponent(id);
}

async function waitForCondition(cond: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await delay(250);
  }
  throw new Error("条件等待超时");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
