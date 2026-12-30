import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import type {
  ReplayArtifactManifest,
  ReplayExportJson,
  TaskReplayView,
} from "@agent-in-box/protocol";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import type { DatabaseSchema } from "../persistence/schema";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { ReplayService } from "./replay.service";
import { crc32 } from "./replay.zip";

const SECRETS = {
  apiKey: "sk-test-1234567890abcdef",
  accessKey: "aib_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
  password: "hunter2-secret-password",
  otp: "482913",
  email: "alice@example.com",
  bearer: "eyJhbGciOiJIUzI1NiJ9.payload.signature",
  privateKeyBody: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  windowsPath: "C:\\Users\\alice\\secret.txt",
};

const PRIVATE_KEY_BLOCK = `-----BEGIN PRIVATE KEY-----\n${SECRETS.privateKeyBody}\n-----END PRIVATE KEY-----`;

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

interface Fixture {
  ctx: TestContext;
  taskId: string;
  workerId: string;
  artifactRoot: string;
  traceDir: string;
  beforeBytes: Buffer;
  afterBytes: Buffer;
  reportSha: string;
  service: ReplayService;
}

const contexts: TestContext[] = [];

afterEach(async () => {
  while (contexts.length > 0) {
    const context = contexts.pop();
    if (context) await context.close();
  }
});

async function createFixture(): Promise<Fixture> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  const artifactRoot = path.join(ctx.dir, "artifacts");
  const tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    { artifactRoot },
  );
  const workers = new WorkerRepository(ctx.app.db);
  const worker = await workers.createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    capabilitySet: ["computer_use"],
  });
  await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    objective: "整理销售报表并发送给客户",
    idempotencyKey: `replay-test-${worker.id}`,
  });
  const claimed = await tasks.claimNext(ctx.vmId, worker.id);
  if (!claimed) throw new Error("task was not claimed");
  const taskId = claimed.id;
  const attempt = claimed.attemptCount;

  await ctx.app.db
    .updateTable("workers")
    .set({
      status: "running",
      current_task_id: taskId,
      current_execution_attempt: attempt,
      provider_id: "openai",
      model_id: "gpt-5-mini",
      plugin_snapshot_id: "snap-1",
    })
    .where("id", "=", worker.id)
    .execute();

  await ctx.app.db
    .insertInto("plugin_session_snapshots")
    .values({
      id: "snap-1",
      worker_id: worker.id,
      project_id: ctx.projectId,
      extensions_json: JSON.stringify([
        {
          pluginId: "excel-export",
          version: "1.2.3",
          packageSha256: "b".repeat(64),
          target: "worker",
          entryPath: "dist/worker.js",
        },
      ]),
      created_at: "2026-12-29T09:59:00.000Z",
    })
    .execute();

  const traceDir = path.join(ctx.dir, "trace", taskId);
  await mkdir(traceDir, { recursive: true });
  const beforeBytes = Buffer.from("fake-png-before-bytes");
  const afterBytes = Buffer.from("fake-png-after-bytes");

  const addScreenshot = async (
    id: string,
    kind: string,
    bytes: Buffer | null,
    capturedAt: string,
  ): Promise<void> => {
    const filePath = path.join(traceDir, `${id}.png`);
    if (bytes) await writeFile(filePath, bytes);
    await ctx.app.db
      .insertInto("cua_screenshots")
      .values({
        id,
        task_id: taskId,
        worker_id: worker.id,
        vm_id: ctx.vmId,
        execution_attempt: attempt,
        kind,
        width: 1280,
        height: 720,
        dpi: 96,
        scale_factor: 1,
        sha256: bytes ? sha256(bytes) : "d".repeat(64),
        file_path: filePath,
        size_bytes: bytes?.byteLength ?? 0,
        captured_at: capturedAt,
      })
      .execute();
  };
  await addScreenshot("shot-before", "before", beforeBytes, "2026-12-29T10:00:01.000Z");
  await addScreenshot("shot-after", "after", afterBytes, "2026-12-29T10:00:03.000Z");
  await addScreenshot("shot-missing", "observation", null, "2026-12-29T10:00:05.000Z");

  const actionPayload = {
    type: "click",
    point: { x: 12, y: 34 },
    note: `api_key=${SECRETS.apiKey}`,
  };
  await ctx.app.db
    .insertInto("cua_actions")
    .values({
      id: "action-1",
      task_id: taskId,
      worker_id: worker.id,
      vm_id: ctx.vmId,
      lease_id: "lease-1",
      execution_attempt: attempt,
      action_type: "click",
      action_json: JSON.stringify(actionPayload),
      source_screenshot_id: "shot-before",
      before_screenshot_id: "shot-before",
      after_screenshot_id: "shot-after",
      display_json: JSON.stringify({ width: 1280, height: 720, dpi: 96, scaleFactor: 1 }),
      status: "executed",
      result_json: JSON.stringify({ ok: true, message: `联系 ${SECRETS.email}` }),
      error_code: null,
      error_message: null,
      approval_id: "approval-1",
      created_at: "2026-12-29T10:00:00.500Z",
      executed_at: "2026-12-29T10:00:02.000Z",
      duration_ms: 1500,
    })
    .execute();

  await ctx.app.db
    .insertInto("cua_approvals")
    .values({
      id: "approval-1",
      task_id: taskId,
      worker_id: worker.id,
      action_id: "action-1",
      execution_attempt: attempt,
      action_type: "click",
      action_json: JSON.stringify(actionPayload),
      context_summary: `任务请求执行 click，联系人 ${SECRETS.email}`,
      status: "approved",
      requested_at: "2026-12-29T10:00:00.500Z",
      expires_at: "2026-12-29T10:05:00.000Z",
      resolved_at: "2026-12-29T10:00:01.500Z",
      resolved_by: "local-user",
      resolution_note: `批准；OTP: ${SECRETS.otp} 注意保密`,
    })
    .execute();

  await ctx.app.db
    .insertInto("conversation_messages")
    .values([
      {
        id: "msg-user",
        conversation_id: ctx.conversationId,
        worker_id: worker.id,
        task_id: taskId,
        role: "user",
        mode: "prompt",
        content: `请登录并处理：password=${SECRETS.password}，联系 ${SECRETS.email}，附件路径 ${SECRETS.windowsPath}\n<script>alert("xss")</script>\n${PRIVATE_KEY_BLOCK}`,
        created_at: "2026-12-29T10:00:00.000Z",
        idempotency_key: null,
      },
      {
        id: "msg-assistant",
        conversation_id: ctx.conversationId,
        worker_id: worker.id,
        task_id: taskId,
        role: "assistant",
        mode: "event",
        content: `已完成操作，Authorization: Bearer ${SECRETS.bearer}。访问密钥 ${SECRETS.accessKey} 请勿泄露。`,
        created_at: "2026-12-29T10:00:04.000Z",
        idempotency_key: null,
      },
    ])
    .execute();

  await mkdir(path.join(artifactRoot, "reports"), { recursive: true });
  await mkdir(path.join(artifactRoot, "docs"), { recursive: true });
  const reportBytes = Buffer.from("name,amount\nAlice,100\n");
  const reportSha = sha256(reportBytes);
  await writeFile(path.join(artifactRoot, "reports", "report.csv"), reportBytes);
  await writeFile(path.join(artifactRoot, "docs", "tampered.txt"), Buffer.from("tampered-bytes"));
  await ctx.app.db
    .insertInto("task_artifacts")
    .values([
      {
        id: "artifact-1",
        project_id: ctx.projectId,
        task_id: taskId,
        name: "report.csv",
        relative_path: "reports/report.csv",
        media_type: "text/csv",
        size_bytes: reportBytes.byteLength,
        sha256: reportSha,
        created_at: "2026-12-29T10:00:00.500Z",
        verified_at: "2026-12-29T10:00:00.500Z",
      },
      {
        id: "artifact-tampered",
        project_id: ctx.projectId,
        task_id: taskId,
        name: "tampered.txt",
        relative_path: "docs/tampered.txt",
        media_type: "text/plain",
        size_bytes: 12,
        sha256: sha256("expected-bytes"),
        created_at: "2026-12-29T10:00:04.500Z",
        verified_at: null,
      },
      {
        id: "artifact-missing",
        project_id: ctx.projectId,
        task_id: taskId,
        name: "missing.txt",
        relative_path: "docs/missing.txt",
        media_type: "text/plain",
        size_bytes: 5,
        sha256: "c".repeat(64),
        created_at: "2026-12-29T10:00:04.600Z",
        verified_at: null,
      },
    ])
    .execute();

  const addModelRequest = async (
    id: string,
    providerId: string,
    model: string,
    status: string,
    usage: Record<string, number> | null,
    createdAt: string,
  ): Promise<void> => {
    await ctx.app.db
      .insertInto("model_requests")
      .values({
        id,
        token_id: null,
        provider_id: providerId,
        model,
        worker_id: worker.id,
        task_id: taskId,
        vm_id: ctx.vmId,
        status,
        upstream_status: status === "completed" ? 200 : 500,
        attempts: 1,
        duration_ms: 120,
        usage_json: usage ? JSON.stringify(usage) : null,
        error_code: status === "failed" ? "upstream_error" : null,
        created_at: createdAt,
        completed_at: createdAt,
      })
      .execute();
  };
  await addModelRequest(
    "req-1",
    "openai",
    "gpt-5-mini",
    "completed",
    { inputTokens: 100, outputTokens: 20 },
    "2026-12-29T10:00:00.100Z",
  );
  await addModelRequest(
    "req-2",
    "openai",
    "gpt-5-mini",
    "failed",
    null,
    "2026-12-29T10:00:02.500Z",
  );
  await addModelRequest(
    "req-3",
    "anthropic",
    "claude-test",
    "completed",
    { inputTokens: 50, outputTokens: 10 },
    "2026-12-29T10:00:03.500Z",
  );

  const service = new ReplayService(ctx.app.db, {
    artifactRoot,
    productVersion: "0.3.2-test",
    now: () => new Date("2026-12-29T11:00:00.000Z"),
  });
  return {
    ctx,
    taskId,
    workerId: worker.id,
    artifactRoot,
    traceDir,
    beforeBytes,
    afterBytes,
    reportSha,
    service,
  };
}

async function tableCounts(db: Kysely<DatabaseSchema>): Promise<Record<string, number>> {
  const [
    tasks,
    actions,
    approvals,
    screenshots,
    messages,
    artifacts,
    modelRequests,
    snapshots,
    events,
    outbox,
  ] = await Promise.all([
    db
      .selectFrom("tasks")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("cua_actions")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("cua_approvals")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("cua_screenshots")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("conversation_messages")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("task_artifacts")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("model_requests")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("plugin_session_snapshots")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("task_events")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("outbox")
      .select((eb) => eb.fn.countAll<number>().as("c"))
      .executeTakeFirstOrThrow(),
  ]);
  return {
    tasks: Number(tasks.c),
    actions: Number(actions.c),
    approvals: Number(approvals.c),
    screenshots: Number(screenshots.c),
    messages: Number(messages.c),
    artifacts: Number(artifacts.c),
    modelRequests: Number(modelRequests.c),
    snapshots: Number(snapshots.c),
    events: Number(events.c),
    outbox: Number(outbox.c),
  };
}

function readZipEntries(zip: Buffer): Map<string, Buffer> {
  const eocdOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const total = zip.readUInt16LE(eocdOffset + 10);
  const centralOffset = zip.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();
  let cursor = centralOffset;
  for (let index = 0; index < total; index += 1) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = Buffer.from(zip.subarray(dataStart, dataStart + compressedSize));
    expect(method).toBe(0);
    expect(data.byteLength).toBe(uncompressedSize);
    expect(crc32(data)).toBe(crc);
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function extractPayload(html: string): {
  replay: TaskReplayView;
  images: Record<string, string>;
} {
  const match = /<script type="application\/json" id="replay-payload">([\s\S]*?)<\/script>/.exec(
    html,
  );
  expect(match).not.toBeNull();
  return JSON.parse(match?.[1] ?? "{}") as {
    replay: TaskReplayView;
    images: Record<string, string>;
  };
}

describe("ReplayService", () => {
  it("builds a chronological timeline across screenshots, actions, approvals, messages and artifacts", async () => {
    const fixture = await createFixture();
    const replay = await fixture.service.view(fixture.taskId);

    expect(replay.readOnly).toBe(true);
    expect(replay.productVersion).toBe("0.3.2-test");
    expect(replay.task.id).toBe(fixture.taskId);
    expect(replay.truncated).toBe(false);
    expect(replay.timeline.map((entry) => `${entry.kind}:${entry.sourceId}`)).toEqual([
      "message:msg-user",
      "approval:approval-1",
      "artifact:artifact-1",
      "screenshot:shot-before",
      "action:action-1",
      "screenshot:shot-after",
      "message:msg-assistant",
      "artifact:artifact-tampered",
      "artifact:artifact-missing",
      "screenshot:shot-missing",
    ]);
    const actionEntry = replay.timeline.find((entry) => entry.kind === "action");
    expect(actionEntry).toMatchObject({
      actionId: "action-1",
      beforeScreenshotId: "shot-before",
      afterScreenshotId: "shot-after",
      approvalId: "approval-1",
      at: "2026-12-29T10:00:02.000Z",
    });

    expect(replay.model.telemetry).toBe("recorded");
    expect(replay.model.configured).toEqual({ providerId: "openai", model: "gpt-5-mini" });
    expect(replay.model.observed).toEqual([
      {
        providerId: "anthropic",
        model: "claude-test",
        requestCount: 1,
        completedCount: 1,
        failedCount: 0,
        cancelledCount: 0,
        inputTokens: 50,
        outputTokens: 10,
        firstRequestAt: "2026-12-29T10:00:03.500Z",
        lastRequestAt: "2026-12-29T10:00:03.500Z",
      },
      {
        providerId: "openai",
        model: "gpt-5-mini",
        requestCount: 2,
        completedCount: 1,
        failedCount: 1,
        cancelledCount: 0,
        inputTokens: 100,
        outputTokens: 20,
        firstRequestAt: "2026-12-29T10:00:00.100Z",
        lastRequestAt: "2026-12-29T10:00:02.500Z",
      },
    ]);
    expect(replay.plugins).toMatchObject({
      workerPluginSnapshotId: "snap-1",
      snapshotId: "snap-1",
      snapshotCreatedAt: "2026-12-29T09:59:00.000Z",
      status: "recorded",
      scope: "worker_session_snapshot",
    });
    expect(replay.plugins.extensions).toEqual([
      {
        pluginId: "excel-export",
        version: "1.2.3",
        packageSha256: "b".repeat(64),
        target: "worker",
        entryPath: "dist/worker.js",
      },
    ]);
    expect(replay.approvals).toHaveLength(1);
    expect(replay.approvals[0]).toMatchObject({
      id: "approval-1",
      actionId: "action-1",
      status: "approved",
      resolvedBy: "local-user",
      requestedAt: "2026-12-29T10:00:00.500Z",
      resolvedAt: "2026-12-29T10:00:01.500Z",
    });
    expect(replay.approvals[0]?.action).toEqual({
      type: "click",
      point: { x: 12, y: 34 },
      note: `api_key=${SECRETS.apiKey}`,
    });
    expect(replay.messages.map((message) => message.id)).toEqual(["msg-user", "msg-assistant"]);
    expect(replay.artifacts.map((artifact) => artifact.id)).toEqual([
      "artifact-1",
      "artifact-tampered",
      "artifact-missing",
    ]);
    // Host screenshot paths never enter the replay view.
    expect(JSON.stringify(replay)).not.toContain(fixture.traceDir);
  });

  it("preflight reports sensitive content without echoing raw secrets", async () => {
    const fixture = await createFixture();
    const scan = await fixture.service.preflight(fixture.taskId);
    expect(scan.safe).toBe(false);
    expect(scan.binaryContentScanned).toBe(false);
    expect(scan.summary.byCategory.private_key).toBeGreaterThanOrEqual(1);
    expect(scan.summary.byCategory.credential).toBeGreaterThanOrEqual(6);
    expect(scan.summary.byCategory.personal_contact).toBeGreaterThanOrEqual(2);
    expect(scan.summary.byCategory.local_path).toBeGreaterThanOrEqual(1);
    expect(scan.findings.some((finding) => finding.entryId === "action:action-1")).toBe(true);
    expect(scan.findings.some((finding) => finding.entryId === "approval:approval-1")).toBe(true);
    expect(scan.findings.some((finding) => finding.entryId === "message:msg-user")).toBe(true);
    const serialized = JSON.stringify(scan);
    for (const secret of Object.values(SECRETS)) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("exports redacted offline ZIP without mutating task state", async () => {
    const fixture = await createFixture();
    const beforeCounts = await tableCounts(fixture.ctx.app.db);
    const beforeTask = await fixture.ctx.app.db
      .selectFrom("tasks")
      .selectAll()
      .where("id", "=", fixture.taskId)
      .executeTakeFirstOrThrow();
    const beforeApproval = await fixture.ctx.app.db
      .selectFrom("cua_approvals")
      .selectAll()
      .where("id", "=", "approval-1")
      .executeTakeFirstOrThrow();

    const bundle = await fixture.service.export(fixture.taskId, { mode: "redacted" });
    const entries = readZipEntries(bundle.data);
    expect([...entries.keys()].sort()).toEqual([
      "artifact-manifest.json",
      "replay.html",
      "replay.json",
    ]);
    const jsonBuffer = entries.get("replay.json");
    const manifestBuffer = entries.get("artifact-manifest.json");
    const htmlBuffer = entries.get("replay.html");
    expect(jsonBuffer && manifestBuffer && htmlBuffer).toBeTruthy();
    const jsonText = (jsonBuffer ?? Buffer.alloc(0)).toString("utf8");
    const manifestText = (manifestBuffer ?? Buffer.alloc(0)).toString("utf8");
    const html = (htmlBuffer ?? Buffer.alloc(0)).toString("utf8");
    const exportJson = JSON.parse(jsonText) as ReplayExportJson;
    const manifest = JSON.parse(manifestText) as ReplayArtifactManifest;

    expect(bundle.mimeType).toBe("application/zip");
    expect(bundle.filename).toMatch(/^agent-in-box-replay-.+-2026-12-29T11-00-00-000Z\.zip$/);
    expect(exportJson.export).toMatchObject({
      schemaVersion: 1,
      kind: "agent-in-box.replay.export",
      exportedAt: "2026-12-29T11:00:00.000Z",
      productVersion: "0.3.2-test",
      readOnly: true,
      taskId: fixture.taskId,
      mode: "redacted",
      redactionApplied: true,
      acknowledgedFindings: false,
      complete: true,
      files: {
        html: "replay.html",
        json: "replay.json",
        artifactManifest: "artifact-manifest.json",
      },
    });
    expect(exportJson.replay.readOnly).toBe(true);
    expect(exportJson.replay.timeline).toHaveLength(10);
    expect(exportJson.redaction.applied).toBe(true);
    expect(exportJson.redaction.replacements).toBeGreaterThan(0);
    expect(exportJson.export.sensitiveScan.summary.total).toBeGreaterThan(0);
    expect(exportJson.export.integrity.missingScreenshots).toEqual(["shot-missing"]);
    expect(exportJson.export.integrity.missingArtifacts).toEqual(["artifact-missing"]);
    expect(exportJson.export.integrity.hashMismatches).toEqual(["artifact:artifact-tampered"]);

    expect(manifest.kind).toBe("agent-in-box.replay.artifact-manifest");
    expect(manifest.taskId).toBe(fixture.taskId);
    expect(manifest.artifacts.map((artifact) => [artifact.id, artifact.fileState])).toEqual([
      ["artifact-1", "verified"],
      ["artifact-tampered", "hash_mismatch"],
      ["artifact-missing", "missing"],
    ]);
    expect(manifest.artifacts[0]?.currentSha256).toBe(fixture.reportSha);
    expect(manifest.artifacts[0]?.sha256).toBe(fixture.reportSha);
    expect(manifest.artifacts[0]?.fileState).toBe("verified");
    expect(
      manifest.screenshots.map((shot) => [
        shot.id,
        shot.fileAvailable,
        shot.hashMatches,
        shot.embeddedInHtml,
      ]),
    ).toEqual([
      ["shot-before", true, true, true],
      ["shot-after", true, true, true],
      ["shot-missing", false, null, false],
    ]);

    // Redacted content must not leak any raw secret into any of the three files.
    const everything = `${jsonText}\n${manifestText}\n${html}`;
    for (const secret of Object.values(SECRETS)) {
      expect(everything).not.toContain(secret);
    }
    expect(exportJson.replay.approvals[0]?.resolutionNote).toContain("[REDACTED]");
    expect(exportJson.replay.approvals[0]?.status).toBe("approved");
    expect(exportJson.replay.approvals[0]?.resolvedBy).toBe("local-user");
    expect(exportJson.replay.approvals[0]?.action).toMatchObject({
      type: "click",
      point: { x: 12, y: 34 },
    });
    expect((exportJson.replay.approvals[0]?.action as { note?: string }).note).toMatch(
      /^api_key=\[REDACTED/,
    );
    expect(exportJson.replay.messages[1]?.content).toContain("[REDACTED_ACCESS_KEY]");
    expect(exportJson.replay.messages[1]?.content).toContain("Bearer [REDACTED]");
    expect(exportJson.replay.messages[0]?.content).toContain("[REDACTED_PRIVATE_KEY]");
    expect(exportJson.replay.messages[0]?.content).toContain("[REDACTED_EMAIL]");
    expect(exportJson.replay.messages[0]?.content).toContain("[REDACTED_PATH]");
    expect(exportJson.replay.artifacts[0]?.sha256).toBe(fixture.reportSha);
    expect(exportJson.replay.model.observed).toHaveLength(2);
    expect(exportJson.replay.plugins.extensions[0]?.version).toBe("1.2.3");

    // Offline HTML: self-contained, CSP locked down, embedded screenshots, escaped payload.
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("只读");
    expect(html).toContain("不会重新执行任何旧动作");
    expect(html).toContain("gpt-5-mini");
    expect(html).toContain("claude-test");
    expect(html).toContain("excel-export");
    expect(html).toContain("1.2.3");
    expect(html).toContain("b".repeat(64));
    expect(html).toContain(fixture.reportSha);
    expect(html).toContain("local-user");
    expect(html).not.toContain(fixture.ctx.dir);
    expect(html).not.toContain(path.join(fixture.traceDir, "shot-before.png"));
    expect(html).not.toContain("file_path");
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain('<link rel="stylesheet"');
    expect(html).not.toContain("<script src=");
    expect(html).toContain("data:image/png;base64,");
    expect(html).toContain(fixture.beforeBytes.toString("base64"));
    expect(html).toContain(fixture.afterBytes.toString("base64"));
    expect(html).toContain("截图文件缺失或无法读取");

    const payload = extractPayload(html);
    expect(payload.images["shot-before"]).toBe(
      `data:image/png;base64,${fixture.beforeBytes.toString("base64")}`,
    );
    expect(payload.replay.messages[0]?.content).toContain('<script>alert("xss")</script>');
    expect(payload.replay.messages[1]?.content).toContain("[REDACTED_ACCESS_KEY]");

    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1] ?? "",
    );
    expect(inlineScripts).toHaveLength(1);
    expect(() => new Function(inlineScripts[0] ?? "")).not.toThrow();

    // Replay, preflight and export are strictly read-only at the database level.
    const afterCounts = await tableCounts(fixture.ctx.app.db);
    expect(afterCounts).toEqual(beforeCounts);
    const afterTask = await fixture.ctx.app.db
      .selectFrom("tasks")
      .selectAll()
      .where("id", "=", fixture.taskId)
      .executeTakeFirstOrThrow();
    expect(afterTask).toEqual(beforeTask);
    const afterApproval = await fixture.ctx.app.db
      .selectFrom("cua_approvals")
      .selectAll()
      .where("id", "=", "approval-1")
      .executeTakeFirstOrThrow();
    expect(afterApproval).toEqual(beforeApproval);
  });

  it("requires acknowledgement before raw export with sensitive findings", async () => {
    const fixture = await createFixture();
    await expect(fixture.service.export(fixture.taskId, { mode: "raw" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      fixture.service.export(fixture.taskId, { mode: "nonsense" as "raw" }),
    ).rejects.toMatchObject({ code: "validation_failed" });

    const raw = await fixture.service.export(fixture.taskId, {
      mode: "raw",
      acknowledgeFindings: true,
    });
    const entries = readZipEntries(raw.data);
    const rawJson = JSON.parse(
      entries.get("replay.json")?.toString("utf8") ?? "{}",
    ) as ReplayExportJson;
    const rawHtml = entries.get("replay.html")?.toString("utf8") ?? "";
    expect(raw.metadata.mode).toBe("raw");
    expect(raw.metadata.redactionApplied).toBe(false);
    expect(raw.metadata.acknowledgedFindings).toBe(true);
    expect(rawJson.redaction).toEqual({ applied: false, replacements: 0 });
    expect(rawJson.replay.messages[0]?.content).toContain(SECRETS.password);
    expect(rawJson.replay.approvals[0]?.resolutionNote).toContain(SECRETS.otp);
    // Even raw exports escape embedded script payload and never include host paths.
    expect(rawHtml).not.toContain('<script>alert("xss")</script>');
    expect(rawHtml).not.toContain("<script>alert(");
    expect(rawHtml).not.toContain(fixture.ctx.dir);
    expect(extractPayload(rawHtml).images["shot-before"]).toContain("data:image/png;base64,");
  });

  it("returns not_found for unknown tasks and handles telemetry without model requests", async () => {
    const fixture = await createFixture();
    await expect(fixture.service.view("missing-task")).rejects.toMatchObject({ code: "not_found" });
    await fixture.ctx.app.db
      .deleteFrom("model_requests")
      .where("task_id", "=", fixture.taskId)
      .execute();
    const replay = await fixture.service.view(fixture.taskId);
    expect(replay.model.telemetry).toBe("none");
    expect(replay.model.observed).toEqual([]);
    expect(replay.model.configured).toEqual({ providerId: "openai", model: "gpt-5-mini" });
  });
});
