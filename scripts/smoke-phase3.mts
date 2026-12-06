import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { smokeAuthHeaders } from "./smoke-auth.mjs";
import {
  createChecks,
  createPortApi,
  createTemporaryRoot,
  freePort,
  repositoryRoot,
  resolveResultPath,
  runCommand,
  startControlPlane as startControlPlaneProcess,
  stopChild,
  waitFor,
  writeJsonFile,
} from "./smoke-lib.mts";

const repository = repositoryRoot();
const temporary = await createTemporaryRoot("agent-in-box-phase3-");
const configDirectory = path.join(temporary, "config");
const children: ChildProcess[] = [];
let imageServer: Server | undefined;
let controlPlane: ChildProcess | undefined;
const startedAt = new Date().toISOString();
const { checks, passed } = createChecks({ variant: "strings" });
const api = createPortApi({
  headers: () => smokeAuthHeaders(configDirectory),
  timeoutMs: 15_000,
});

async function fileExists(filename: string): Promise<boolean> {
  return stat(filename).then(
    () => true,
    () => false,
  );
}

try {
  const controlPlanePort = await freePort();
  const supervisorPort = await freePort();
  const imagePort = await freePort();
  const base = Buffer.alloc(512 * 1024, 0).map((_, index) => (index * 17 + 3) % 251);
  const resume = Buffer.alloc(1024 * 1024, 0).map((_, index) => (index * 31 + 7) % 251);
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  let baseRequests = 0;
  let resumeRequests = 0;
  let observedRange = "";
  imageServer = createServer((request, response) => {
    if (request.url === "/base") {
      baseRequests++;
      response.writeHead(200, { "content-length": base.length, "content-encoding": "identity" });
      response.end(base);
      return;
    }
    if (request.url === "/resume") {
      resumeRequests++;
      if (resumeRequests === 1) {
        response.writeHead(200, { "content-length": resume.length });
        response.write(resume.subarray(0, 384 * 1024));
        // Hold the response open. The smoke test kills control-plane mid-stream.
        return;
      }
      observedRange = request.headers.range ?? "";
      const offset = Number(observedRange.match(/^bytes=(\d+)-$/)?.[1]);
      if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= resume.length) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(206, {
        "content-length": resume.length - offset,
        "content-range": `bytes ${offset}-${resume.length - 1}/${resume.length}`,
      });
      response.end(resume.subarray(offset));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => imageServer!.listen(imagePort, "127.0.0.1", resolve));

  const manifest = {
    schemaVersion: 1,
    allowedHosts: ["127.0.0.1"],
    images: [
      {
        id: "linux-base",
        name: "Linux base",
        osFamily: "linux",
        osVersion: "24.04",
        architecture: "amd64",
        version: "smoke-1",
        url: `http://127.0.0.1:${imagePort}/base`,
        fileName: "linux-base.qcow2",
        sizeBytes: base.length,
        sha256: digest(base),
      },
      {
        id: "linux-resume",
        name: "Linux resume",
        osFamily: "linux",
        osVersion: "24.04",
        architecture: "amd64",
        version: "smoke-1",
        url: `http://127.0.0.1:${imagePort}/resume`,
        fileName: "linux-resume.qcow2",
        sizeBytes: resume.length,
        sha256: digest(resume),
      },
    ],
  };
  const manifestPath = path.join(temporary, "images.json");
  await writeFile(manifestPath, JSON.stringify(manifest));

  const supervisorBinary = path.join(
    temporary,
    `vm-supervisor${process.platform === "win32" ? ".exe" : ""}`,
  );
  await runCommand(repository, "go", [
    "build",
    "-o",
    supervisorBinary,
    "./services/vm-supervisor/cmd/vm-supervisor",
  ]);
  const supervisorLog = await open(path.join(temporary, "supervisor.log"), "w");
  const supervisor = spawn(
    supervisorBinary,
    [
      "-addr",
      `127.0.0.1:${supervisorPort}`,
      "-storage-root",
      path.join(temporary, "vms"),
      "-acl-token-file",
      path.join(temporary, "supervisor-acl.token"),
    ],
    { cwd: repository, stdio: ["ignore", supervisorLog.fd, supervisorLog.fd] },
  );
  children.push(supervisor);
  await supervisorLog.close();
  await waitFor(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${supervisorPort}/healthz`)).ok;
    } catch {
      return false;
    }
  }, "supervisor health");
  passed("Supervisor starts and creates its ACL token");

  const unauthenticated = await fetch(`http://127.0.0.1:${supervisorPort}/api/v1/vms`);
  if (unauthenticated.status !== 401)
    throw new Error("Supervisor accepted an unauthenticated request");
  const token = (await readFile(path.join(temporary, "supervisor-acl.token"), "utf8")).trim();
  const authorized = await fetch(`http://127.0.0.1:${supervisorPort}/api/v1/vms`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!authorized.ok) throw new Error("Supervisor rejected its ACL token");
  passed("Supervisor ACL rejects anonymous requests and accepts the file-backed token");

  const environment = {
    ...process.env,
    AGENT_IN_BOX_CONFIG_DIR: configDirectory,
    AGENT_IN_BOX_DATA_ROOT: temporary,
    CONTROL_PLANE_PORT: String(controlPlanePort),
    AGENT_IN_BOX_IMAGE_MANIFEST: manifestPath,
    AGENT_IN_BOX_SUPERVISOR_URL: `http://127.0.0.1:${supervisorPort}`,
    AGENT_IN_BOX_GUEST_LOOPBACK_HOST: "127.0.0.1",
    AGENT_IN_BOX_SUPERVISOR_TOKEN_FILE: path.join(temporary, "supervisor-acl.token"),
  };
  const startControlPlane = async (): Promise<void> => {
    const log = await open(path.join(temporary, `control-plane-${Date.now()}.log`), "w");
    controlPlane = await startControlPlaneProcess({
      repository,
      port: controlPlanePort,
      env: environment,
      stdio: ["ignore", log.fd, log.fd],
    });
    children.push(controlPlane);
    await log.close();
  };
  await startControlPlane();
  passed("Control plane opens the phase-3 migration and connects to Supervisor");

  const catalog = await api<{ items: Array<{ id: string; status: string }> }>(
    controlPlanePort,
    "/api/v1/images",
  );
  if (
    catalog.items.length !== 2 ||
    catalog.items.some((image) => image.status !== "not_downloaded")
  ) {
    throw new Error(`Unexpected initial catalog: ${JSON.stringify(catalog)}`);
  }
  const events = await fetch(`http://127.0.0.1:${controlPlanePort}/api/v1/images/events`, {
    headers: smokeAuthHeaders(configDirectory),
  });
  const eventReader = events.body?.getReader();
  if (!eventReader) throw new Error("SSE response has no body");
  console.log("STAGE: downloading base image");
  const downloaded = await api<{ status: string; localPath: string }>(
    controlPlanePort,
    "/api/v1/images/linux-base/download",
    { method: "POST" },
  );
  if (downloaded.status !== "available") throw new Error("Image did not become available");
  console.log("STAGE: base image request completed; reading SSE events");
  let eventText = "";
  const eventDeadline = Date.now() + 5000;
  const decoder = new TextDecoder();
  while (!eventText.includes("imageId") && Date.now() < eventDeadline) {
    const event = await Promise.race([
      eventReader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("SSE read timed out")), 5000),
      ),
    ]);
    if (event.done) break;
    eventText += decoder.decode(event.value, { stream: true });
  }
  if (!eventText.includes("imageId")) throw new Error(`Malformed SSE event: ${eventText}`);
  await eventReader.cancel();
  await api(controlPlanePort, "/api/v1/images/linux-base/download", { method: "POST" });
  if (baseRequests !== 1) throw new Error(`Same image was downloaded ${baseRequests} times`);
  const activated = await readFile(downloaded.localPath);
  if (digest(activated) !== digest(base)) throw new Error("Activated image hash mismatch");
  passed("Manifest download, SHA-256 activation, SSE progress and same-image dedupe pass");

  const vmList = await api<{ items: unknown[]; supervisor: { available: boolean } }>(
    controlPlanePort,
    "/api/v1/vms",
  );
  if (!vmList.supervisor.available || vmList.items.length !== 0)
    throw new Error("Control plane did not reach Supervisor VM API");
  passed("Control plane reaches the authenticated VM lifecycle surface");

  const pendingDownload = api(controlPlanePort, "/api/v1/images/linux-resume/download", {
    method: "POST",
  }).catch(() => undefined);
  const partial = path.join(temporary, "images", "linux-resume.qcow2.partial");
  await waitFor(
    async () => ((await fileExists(partial)) ? (await stat(partial)).size : 0) > 0,
    "partial download",
  );
  console.log("STAGE: stopping control plane during active download");
  await stopChild(controlPlane, 5000, { force: true, throwOnTimeout: true });
  console.log("STAGE: control plane stopped; awaiting interrupted request");
  await pendingDownload;
  console.log("STAGE: interrupted request settled");
  const retainedBytes = (await stat(partial)).size;
  if (retainedBytes <= 0 || retainedBytes >= resume.length)
    throw new Error("Invalid retained partial size");

  await startControlPlane();
  await waitFor(
    async () =>
      (await api<{ status: string }>(controlPlanePort, "/api/v1/images/linux-resume")).status ===
      "available",
    "automatic resume after control-plane restart",
  );
  if (observedRange !== `bytes=${retainedBytes}-`)
    throw new Error(`Unexpected resume Range: ${observedRange}; partial ${retainedBytes}`);
  if (
    digest(await readFile(path.join(temporary, "images", "linux-resume.qcow2"))) !== digest(resume)
  )
    throw new Error("Resumed image hash mismatch");
  passed(
    "A killed control plane resumes persisted partial bytes after restart and verifies the result",
  );

  const result = {
    taskId: "PHASE3-SMOKE-001",
    status: "success",
    startedAt,
    finishedAt: new Date().toISOString(),
    platform: process.platform,
    checks,
    realQemuValidated: false,
    notes:
      "Local HTTP artifacts and real control-plane/Supervisor processes. No QEMU/WHPX claim; run the explicitly gated provider integration test on a host with the phase-0 assets.",
  };
  const resultPath = resolveResultPath("AGENT_IN_BOX_PHASE3_RESULT", "phase3", {
    trim: false,
  });
  await writeJsonFile(resultPath, result);
  console.log(JSON.stringify(result, null, 2));
  console.log(`Phase 3 smoke result: ${resultPath}`);
} finally {
  await stopChild(controlPlane, 5000, { force: true, throwOnTimeout: true });
  for (const child of children.reverse()) {
    await stopChild(child, 5000, { force: true, throwOnTimeout: true });
  }
  if (imageServer) {
    imageServer.closeAllConnections();
    await new Promise<void>((resolve) => imageServer!.close(() => resolve()));
  }
  if (!process.env.AGENT_IN_BOX_PHASE3_KEEP) {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } else {
    console.log(`Retained smoke directory: ${temporary}`);
  }
}
