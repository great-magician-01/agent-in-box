import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely, Selectable } from "kysely";
import type {
  ComputerActionType,
  TaskArtifactRecord,
  ConversationMessageRecord,
  CuaActionRecord,
  CuaApprovalStatus,
  CuaApprovalRecord,
  CuaScreenshotKind,
  CuaScreenshotRecord,
  ReplayActionEntry,
  ReplayApprovalEntry,
  ReplayApprovalRecord,
  ReplayArtifactEntry,
  ReplayArtifactIntegrity,
  ReplayArtifactManifest,
  ReplayExportIntegrity,
  ReplayExportJson,
  ReplayExportMetadata,
  ReplayExportRequest,
  ReplayMessageEntry,
  ReplayModelEvidence,
  ReplayModelUsage,
  ReplayPluginEvidence,
  ReplayPluginExtension,
  ReplayScreenshotEntry,
  ReplayScreenshotIntegrity,
  ReplaySensitiveScan,
  ReplayTimelineEntry,
  TaskExecutionStateView,
  TaskReplayView,
  TaskRecord,
} from "@agent-in-box/protocol";
import { toActionRecord, toScreenshotRecord } from "../computer-use/cua-execution.policy";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { toTaskArtifactRecord, toTaskRecord } from "../persistence/mappers";
import type { DatabaseSchema, TaskExecutionStateTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { renderReplayHtml } from "./replay.html";
import { redactReplayView, scanReplayView } from "./replay.scanner";
import { createReplayZip } from "./replay.zip";

export const REPLAY_OPTIONS = Symbol("AGENT_IN_BOX_REPLAY_OPTIONS");

export interface ReplayOptions {
  artifactRoot?: string;
  now?: () => Date;
  productVersion?: string;
}

export interface ReplayExportBundle {
  filename: string;
  mimeType: "application/zip";
  data: Buffer;
  metadata: ReplayExportMetadata;
  scan: ReplaySensitiveScan;
}

/** Hard cap per evidence source so one runaway task cannot exhaust memory. */
export const MAX_REPLAY_ROWS = 5000;
/** Raw screenshot bytes embedded into one offline HTML export. */
export const MAX_EXPORT_SCREENSHOT_BYTES = 64 * 1024 * 1024;

interface ReplaySnapshot {
  view: TaskReplayView;
  /** Host paths are kept out of the replay view and only used to read export bytes. */
  screenshotFiles: Map<string, string>;
}

interface ScreenshotCollection {
  integrity: ReplayScreenshotIntegrity[];
  images: Map<string, string>;
}

interface ArtifactCollection {
  integrity: ReplayArtifactIntegrity[];
}

interface WorkerRow {
  id: string;
  status: string;
  engine_type: string;
  engine_version: string;
  provider_id: string | null;
  model_id: string | null;
  plugin_snapshot_id: string | null;
}

interface ModelTelemetryRow {
  provider_id: string;
  model: string;
  status: string;
  usage_json: string | null;
  created_at: string;
}

const packageRequire = createRequire(__filename);

function readProductVersion(): string {
  try {
    const packageJson = packageRequire(path.join(__dirname, "..", "package.json")) as {
      version?: unknown;
    };
    return typeof packageJson.version === "string" ? packageJson.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function parseJson(raw: string | null): unknown {
  if (raw === null || raw === "") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function asScreenshotKind(value: string): CuaScreenshotKind {
  return value === "observation" ||
    value === "before" ||
    value === "after" ||
    value === "completion"
    ? value
    : "observation";
}

function asApprovalStatus(value: string): CuaApprovalStatus {
  return value === "pending" ||
    value === "approved" ||
    value === "rejected" ||
    value === "timed_out" ||
    value === "cancelled"
    ? value
    : "pending";
}

function asMessageRole(value: string): ConversationMessageRecord["role"] {
  return value === "assistant" ? "assistant" : "user";
}

function asMessageMode(value: string): ConversationMessageRecord["mode"] {
  return value === "prompt" || value === "steer" || value === "follow_up" || value === "event"
    ? value
    : "event";
}

function parsePluginExtensions(raw: string): ReplayPluginExtension[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return [];
  const extensions: ReplayPluginExtension[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.pluginId !== "string" || typeof record.version !== "string") continue;
    extensions.push({
      pluginId: record.pluginId,
      version: record.version,
      packageSha256: typeof record.packageSha256 === "string" ? record.packageSha256 : "",
      target: typeof record.target === "string" ? record.target : "worker",
      entryPath: typeof record.entryPath === "string" ? record.entryPath : "",
    });
  }
  return extensions;
}

function aggregateModelTelemetry(rows: ModelTelemetryRow[]): ReplayModelUsage[] {
  const byModel = new Map<string, ReplayModelUsage>();
  for (const row of rows) {
    const key = `${row.provider_id}\u0000${row.model}`;
    let entry = byModel.get(key);
    if (!entry) {
      entry = {
        providerId: row.provider_id,
        model: row.model,
        requestCount: 0,
        completedCount: 0,
        failedCount: 0,
        cancelledCount: 0,
        inputTokens: null,
        outputTokens: null,
        firstRequestAt: null,
        lastRequestAt: null,
      };
      byModel.set(key, entry);
    }
    entry.requestCount += 1;
    if (row.status === "completed") entry.completedCount += 1;
    else if (row.status === "failed") entry.failedCount += 1;
    else if (row.status === "cancelled") entry.cancelledCount += 1;
    if (!entry.firstRequestAt) entry.firstRequestAt = row.created_at;
    entry.lastRequestAt = row.created_at;
    if (row.usage_json) {
      const usage = parseJson(row.usage_json);
      if (usage !== null && typeof usage === "object") {
        const record = usage as Record<string, unknown>;
        const input = typeof record.inputTokens === "number" ? record.inputTokens : null;
        const output = typeof record.outputTokens === "number" ? record.outputTokens : null;
        if (input !== null) entry.inputTokens = (entry.inputTokens ?? 0) + input;
        if (output !== null) entry.outputTokens = (entry.outputTokens ?? 0) + output;
      }
    }
  }
  return [...byModel.values()].sort(
    (left, right) =>
      left.providerId.localeCompare(right.providerId) || left.model.localeCompare(right.model),
  );
}

function compareTimeline(left: ReplayTimelineEntry, right: ReplayTimelineEntry): number {
  const leftTime = Date.parse(left.at);
  const rightTime = Date.parse(right.at);
  if (!Number.isNaN(leftTime) && !Number.isNaN(rightTime) && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  if (left.at !== right.at) return left.at < right.at ? -1 : 1;
  const rank: Record<ReplayTimelineEntry["kind"], number> = {
    approval: 0,
    message: 1,
    screenshot: 2,
    action: 3,
    artifact: 4,
  };
  if (rank[left.kind] !== rank[right.kind]) return rank[left.kind] - rank[right.kind];
  return left.sourceId.localeCompare(right.sourceId);
}

function toExecutionView(row: Selectable<TaskExecutionStateTable>): TaskExecutionStateView {
  return {
    taskId: row.task_id,
    workerId: row.worker_id,
    vmId: row.vm_id,
    executionAttempt: row.execution_attempt,
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    stepCount: row.step_count,
    actionCount: row.action_count,
    noProgressStreak: row.no_progress_streak,
    duplicateStreak: row.duplicate_streak,
    completionAttempts: row.completion_attempts,
    requiresObservation: row.requires_observation === 1,
    endedAt: row.ended_at,
    outcome: row.outcome as TaskExecutionStateView["outcome"],
  };
}

@Injectable()
export class ReplayService {
  private readonly now: () => Date;
  private readonly artifactRoot: string | null;
  private readonly productVersion: string;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Optional() @Inject(REPLAY_OPTIONS) options: ReplayOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.artifactRoot = options.artifactRoot ?? null;
    this.productVersion = options.productVersion ?? readProductVersion();
  }

  /** Builds the read-only replay view; it never writes to SQLite or the filesystem. */
  async view(taskId: string): Promise<TaskReplayView> {
    return (await this.loadSnapshot(taskId)).view;
  }

  /** Preflight sensitive-content check for the export dialog. Never returns raw secrets. */
  async preflight(taskId: string): Promise<ReplaySensitiveScan> {
    const snapshot = await this.loadSnapshot(taskId);
    return scanReplayView(snapshot.view, this.now());
  }

  /**
   * Generates an in-memory offline bundle. This method is read-only with respect
   * to task state: no action, approval or lease is created or modified.
   */
  async export(taskId: string, request: ReplayExportRequest = {}): Promise<ReplayExportBundle> {
    const options = request ?? {};
    if (options.mode !== undefined && options.mode !== "redacted" && options.mode !== "raw") {
      throw new PersistenceError("validation_failed", "回放导出模式无效");
    }
    const mode = options.mode === "raw" ? "raw" : "redacted";
    const snapshot = await this.loadSnapshot(taskId);
    const exportedAtDate = this.now();
    const exportedAt = exportedAtDate.toISOString();
    const rawScan = scanReplayView(snapshot.view, exportedAtDate);
    if (mode === "raw" && rawScan.summary.total > 0 && options.acknowledgeFindings !== true) {
      throw new PersistenceError(
        "conflict",
        "导出内容包含潜在敏感信息，请先确认后再原样导出，或选择脱敏导出",
        { scan: rawScan },
      );
    }

    const { value: replay, replacements } =
      mode === "redacted"
        ? redactReplayView(snapshot.view)
        : { value: snapshot.view, replacements: 0 };
    const redactionApplied = mode === "redacted" && replacements > 0;
    const screenshots = await this.collectScreenshots(replay.screenshots, snapshot.screenshotFiles);
    const artifacts = await this.inspectArtifacts(replay.artifacts);
    const integrity: ReplayExportIntegrity = {
      checkedAt: exportedAt,
      screenshots: screenshots.integrity,
      artifacts: artifacts.integrity,
      missingScreenshots: screenshots.integrity
        .filter((item) => !item.fileAvailable)
        .map((item) => item.screenshotId),
      missingArtifacts: artifacts.integrity
        .filter((item) => item.fileState === "missing")
        .map((item) => item.artifactId),
      hashMismatches: [
        ...screenshots.integrity
          .filter((item) => item.hashMatches === false)
          .map((item) => `screenshot:${item.screenshotId}`),
        ...artifacts.integrity
          .filter((item) => item.fileState === "hash_mismatch")
          .map((item) => `artifact:${item.artifactId}`),
      ],
    };

    const artifactById = new Map(artifacts.integrity.map((item) => [item.artifactId, item]));
    const screenshotById = new Map(screenshots.integrity.map((item) => [item.screenshotId, item]));
    const manifest: ReplayArtifactManifest = {
      schemaVersion: 1,
      kind: "agent-in-box.replay.artifact-manifest",
      taskId,
      generatedAt: exportedAt,
      artifacts: replay.artifacts.map((artifact) => {
        const state = artifactById.get(artifact.id);
        return {
          ...artifact,
          fileState: state?.fileState ?? "missing",
          currentSha256: state?.currentSha256 ?? null,
        };
      }),
      screenshots: replay.screenshots.map((screenshot) => {
        const state = screenshotById.get(screenshot.id);
        return {
          ...screenshot,
          fileAvailable: state?.fileAvailable ?? false,
          currentSha256: state?.currentSha256 ?? null,
          hashMatches: state?.hashMatches ?? null,
          embeddedInHtml: screenshots.images.has(screenshot.id),
        };
      }),
    };

    const metadata: ReplayExportMetadata = {
      schemaVersion: 1,
      kind: "agent-in-box.replay.export",
      exportedAt,
      productVersion: replay.productVersion,
      readOnly: true,
      taskId,
      mode,
      redactionApplied,
      acknowledgedFindings:
        mode === "raw" && rawScan.summary.total > 0 && options.acknowledgeFindings === true,
      sensitiveScan: rawScan,
      integrity,
      complete: !replay.truncated,
      files: {
        html: "replay.html",
        json: "replay.json",
        artifactManifest: "artifact-manifest.json",
      },
    };
    const exportJson: ReplayExportJson = {
      export: metadata,
      replay,
      artifactManifest: manifest,
      redaction: { applied: redactionApplied, replacements },
    };
    const html = renderReplayHtml({ replay, metadata, manifest, images: screenshots.images });
    const jsonBuffer = Buffer.from(`${JSON.stringify(exportJson, null, 2)}\n`, "utf8");
    const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const htmlBuffer = Buffer.from(html, "utf8");
    const zip = createReplayZip(
      [
        { name: "replay.html", data: htmlBuffer },
        { name: "replay.json", data: jsonBuffer },
        { name: "artifact-manifest.json", data: manifestBuffer },
      ],
      exportedAtDate,
    );
    const safeTaskId = taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "task";
    const stamp = exportedAt.replace(/[:.]/g, "-");
    return {
      filename: `agent-in-box-replay-${safeTaskId}-${stamp}.zip`,
      mimeType: "application/zip",
      data: zip,
      metadata,
      scan: rawScan,
    };
  }

  private async loadSnapshot(taskId: string): Promise<ReplaySnapshot> {
    // A deferred read-only transaction gives every table one consistent snapshot
    // and cannot mutate SQLite (BEGIN IMMEDIATE would take a write lock).
    return this.db
      .transaction()
      .setAccessMode("read only")
      .execute(async (trx) => {
        const taskRow = await trx
          .selectFrom("tasks")
          .selectAll()
          .where("id", "=", taskId)
          .executeTakeFirst();
        if (!taskRow) throw new NotFoundError(`任务不存在：${taskId}`);
        const task: TaskRecord = toTaskRecord(taskRow);

        const [
          project,
          vm,
          workerRow,
          executionRow,
          screenshotRows,
          actionRows,
          approvalRows,
          messageRows,
          artifactRows,
          modelRows,
        ] = await Promise.all([
          trx
            .selectFrom("projects")
            .select(["id", "name"])
            .where("id", "=", task.projectId)
            .executeTakeFirst(),
          trx
            .selectFrom("vm_instances")
            .select(["id", "name"])
            .where("id", "=", task.vmId)
            .executeTakeFirst(),
          task.assignedWorkerId
            ? trx
                .selectFrom("workers")
                .select([
                  "id",
                  "status",
                  "engine_type",
                  "engine_version",
                  "provider_id",
                  "model_id",
                  "plugin_snapshot_id",
                ])
                .where("id", "=", task.assignedWorkerId)
                .executeTakeFirst()
            : Promise.resolve(undefined),
          trx
            .selectFrom("task_execution_state")
            .selectAll()
            .where("task_id", "=", taskId)
            .executeTakeFirst(),
          trx
            .selectFrom("cua_screenshots")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("captured_at", "asc")
            .orderBy("id", "asc")
            .limit(MAX_REPLAY_ROWS + 1)
            .execute(),
          trx
            .selectFrom("cua_actions")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(MAX_REPLAY_ROWS + 1)
            .execute(),
          trx
            .selectFrom("cua_approvals")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("requested_at", "asc")
            .orderBy("id", "asc")
            .limit(MAX_REPLAY_ROWS + 1)
            .execute(),
          trx
            .selectFrom("conversation_messages")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(MAX_REPLAY_ROWS + 1)
            .execute(),
          trx
            .selectFrom("task_artifacts")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(MAX_REPLAY_ROWS + 1)
            .execute(),
          trx
            .selectFrom("model_requests")
            .select(["provider_id", "model", "status", "usage_json", "created_at"])
            .where("task_id", "=", taskId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(MAX_REPLAY_ROWS + 1)
            .execute(),
        ]);

        const worker = workerRow as WorkerRow | undefined;
        let pluginEvidence: ReplayPluginEvidence;
        if (!worker || !worker.plugin_snapshot_id) {
          pluginEvidence = {
            workerPluginSnapshotId: worker?.plugin_snapshot_id ?? null,
            snapshotId: null,
            snapshotCreatedAt: null,
            status: "none",
            scope: "worker_session_snapshot",
            extensions: [],
          };
        } else {
          const snapshotRow = await trx
            .selectFrom("plugin_session_snapshots")
            .select(["id", "created_at", "extensions_json"])
            .where("id", "=", worker.plugin_snapshot_id)
            .executeTakeFirst();
          pluginEvidence = snapshotRow
            ? {
                workerPluginSnapshotId: worker.plugin_snapshot_id,
                snapshotId: snapshotRow.id,
                snapshotCreatedAt: snapshotRow.created_at,
                status: "recorded",
                scope: "worker_session_snapshot",
                extensions: parsePluginExtensions(snapshotRow.extensions_json),
              }
            : {
                workerPluginSnapshotId: worker.plugin_snapshot_id,
                snapshotId: null,
                snapshotCreatedAt: null,
                status: "missing",
                scope: "worker_session_snapshot",
                extensions: [],
              };
        }

        let truncated =
          screenshotRows.length > MAX_REPLAY_ROWS ||
          actionRows.length > MAX_REPLAY_ROWS ||
          approvalRows.length > MAX_REPLAY_ROWS ||
          messageRows.length > MAX_REPLAY_ROWS ||
          artifactRows.length > MAX_REPLAY_ROWS ||
          modelRows.length > MAX_REPLAY_ROWS;

        const screenshotFileMap = new Map<string, string>();
        const screenshots: CuaScreenshotRecord[] = screenshotRows
          .slice(0, MAX_REPLAY_ROWS)
          .map((row) => {
            screenshotFileMap.set(row.id, row.file_path);
            return toScreenshotRecord({
              ...row,
              kind: asScreenshotKind(row.kind),
            });
          });
        const actions: CuaActionRecord[] = actionRows
          .slice(0, MAX_REPLAY_ROWS)
          .map((row) => toActionRecord(row));
        const approvals: ReplayApprovalRecord[] = approvalRows
          .slice(0, MAX_REPLAY_ROWS)
          .map((row) => {
            const base: CuaApprovalRecord = {
              id: row.id,
              taskId: row.task_id,
              workerId: row.worker_id,
              actionId: row.action_id,
              executionAttempt: row.execution_attempt,
              actionType: row.action_type as ComputerActionType,
              contextSummary: row.context_summary,
              status: asApprovalStatus(row.status),
              requestedAt: row.requested_at,
              expiresAt: row.expires_at,
              resolvedAt: row.resolved_at,
              resolvedBy: row.resolved_by,
              resolutionNote: row.resolution_note,
            };
            return { ...base, action: parseJson(row.action_json) };
          });
        const messages: ConversationMessageRecord[] = messageRows
          .slice(0, MAX_REPLAY_ROWS)
          .map((row) => ({
            id: row.id,
            conversationId: row.conversation_id,
            workerId: row.worker_id,
            taskId: row.task_id,
            role: asMessageRole(row.role),
            mode: asMessageMode(row.mode),
            content: row.content,
            createdAt: row.created_at,
          }));
        const artifacts = artifactRows.slice(0, MAX_REPLAY_ROWS).map(toTaskArtifactRecord);
        const modelEvidence: ReplayModelEvidence = {
          configured: {
            providerId: worker?.provider_id ?? null,
            model: worker?.model_id ?? null,
          },
          observed: aggregateModelTelemetry(modelRows.slice(0, MAX_REPLAY_ROWS)),
          telemetry: modelRows.length > 0 ? "recorded" : "none",
        };
        if (modelRows.length > MAX_REPLAY_ROWS) truncated = true;

        const timeline: ReplayTimelineEntry[] = [];
        for (const screenshot of screenshots) {
          const entry: ReplayScreenshotEntry = {
            kind: "screenshot",
            id: `screenshot:${screenshot.id}`,
            at: screenshot.capturedAt,
            sourceId: screenshot.id,
            screenshotId: screenshot.id,
            screenshotKind: screenshot.kind,
          };
          timeline.push(entry);
        }
        for (const action of actions) {
          const entry: ReplayActionEntry = {
            kind: "action",
            id: `action:${action.id}`,
            at: action.executedAt ?? action.createdAt,
            sourceId: action.id,
            actionId: action.id,
            actionType: action.type,
            status: action.status,
            sourceScreenshotId: action.sourceScreenshotId,
            beforeScreenshotId: action.beforeScreenshotId,
            afterScreenshotId: action.afterScreenshotId,
            approvalId: action.approvalId,
          };
          timeline.push(entry);
        }
        for (const approval of approvals) {
          const entry: ReplayApprovalEntry = {
            kind: "approval",
            id: `approval:${approval.id}`,
            at: approval.requestedAt,
            sourceId: approval.id,
            approvalId: approval.id,
            actionId: approval.actionId,
            actionType: approval.actionType,
            status: approval.status,
          };
          timeline.push(entry);
        }
        for (const message of messages) {
          const entry: ReplayMessageEntry = {
            kind: "message",
            id: `message:${message.id}`,
            at: message.createdAt,
            sourceId: message.id,
            messageId: message.id,
            role: message.role,
            mode: message.mode,
          };
          timeline.push(entry);
        }
        for (const artifact of artifacts) {
          const entry: ReplayArtifactEntry = {
            kind: "artifact",
            id: `artifact:${artifact.id}`,
            at: artifact.createdAt,
            sourceId: artifact.id,
            artifactId: artifact.id,
          };
          timeline.push(entry);
        }
        timeline.sort(compareTimeline);

        const generatedAt = this.now().toISOString();
        const view: TaskReplayView = {
          schemaVersion: 1,
          readOnly: true,
          generatedAt,
          productVersion: this.productVersion,
          task,
          execution: executionRow ? toExecutionView(executionRow) : null,
          project: project ? { id: project.id, name: project.name } : null,
          vm: vm ? { id: vm.id, name: vm.name } : null,
          worker: worker
            ? {
                id: worker.id,
                status: worker.status,
                engineType: worker.engine_type,
                engineVersion: worker.engine_version,
                providerId: worker.provider_id,
                modelId: worker.model_id,
              }
            : null,
          model: modelEvidence,
          plugins: pluginEvidence,
          screenshots,
          actions,
          approvals,
          messages,
          artifacts,
          timeline,
          truncated,
        };
        return { view, screenshotFiles: screenshotFileMap };
      });
  }

  private async collectScreenshots(
    screenshots: CuaScreenshotRecord[],
    files: Map<string, string>,
  ): Promise<ScreenshotCollection> {
    const integrity: ReplayScreenshotIntegrity[] = [];
    const images = new Map<string, string>();
    let totalBytes = 0;
    for (const screenshot of screenshots) {
      const filePath = files.get(screenshot.id);
      let data: Buffer | null = null;
      try {
        data = filePath ? await readFile(filePath) : null;
      } catch {
        data = null;
      }
      if (!data) {
        integrity.push({
          screenshotId: screenshot.id,
          storedSha256: screenshot.sha256,
          currentSha256: null,
          sizeBytes: null,
          fileAvailable: false,
          hashMatches: null,
        });
        continue;
      }
      totalBytes += data.byteLength;
      if (totalBytes > MAX_EXPORT_SCREENSHOT_BYTES) {
        throw new PersistenceError(
          "conflict",
          `离线回放内嵌截图超过 ${Math.floor(MAX_EXPORT_SCREENSHOT_BYTES / (1024 * 1024))} MiB 上限，无法在单个 HTML 中导出，请归档后分批审计`,
        );
      }
      const currentSha256 = createHash("sha256").update(data).digest("hex");
      const hashMatches = currentSha256 === screenshot.sha256.toLowerCase();
      integrity.push({
        screenshotId: screenshot.id,
        storedSha256: screenshot.sha256,
        currentSha256,
        sizeBytes: data.byteLength,
        fileAvailable: true,
        hashMatches,
      });
      images.set(screenshot.id, `data:image/png;base64,${data.toString("base64")}`);
    }
    return { integrity, images };
  }

  private async inspectArtifacts(artifacts: TaskArtifactRecord[]): Promise<ArtifactCollection> {
    const integrity: ReplayArtifactIntegrity[] = [];
    for (const artifact of artifacts) {
      const storedSha256 = artifact.sha256.toLowerCase();
      const filePath = this.resolveArtifactPath(artifact.relativePath);
      let currentSha256: string | null = null;
      let sizeBytes: number | null = null;
      if (filePath) {
        try {
          const info = await stat(filePath);
          if (info.isFile()) {
            const rootReal = await realpath(path.resolve(this.artifactRoot ?? ""));
            const fileReal = await realpath(filePath);
            const relative = path.relative(rootReal, fileReal);
            if (
              relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative)
            ) {
              const handle = await open(
                fileReal,
                fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
              );
              try {
                const hash = createHash("sha256");
                let bytes = 0;
                for await (const chunk of handle.createReadStream()) {
                  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                  hash.update(buffer);
                  bytes += buffer.byteLength;
                }
                currentSha256 = hash.digest("hex");
                sizeBytes = bytes;
              } finally {
                await handle.close().catch(() => undefined);
              }
            }
          }
        } catch {
          currentSha256 = null;
          sizeBytes = null;
        }
      }
      const fileState =
        currentSha256 === null
          ? "missing"
          : currentSha256 === storedSha256
            ? "verified"
            : "hash_mismatch";
      integrity.push({
        artifactId: artifact.id,
        relativePath: artifact.relativePath,
        storedSha256: artifact.sha256,
        currentSha256,
        sizeBytes,
        fileState,
      });
    }
    return { integrity };
  }

  private resolveArtifactPath(relativePath: string): string | null {
    if (!this.artifactRoot) return null;
    if (
      !relativePath ||
      relativePath.includes("\\") ||
      relativePath.includes("\0") ||
      path.posix.isAbsolute(relativePath) ||
      path.win32.isAbsolute(relativePath) ||
      relativePath.split("/").some((segment) => segment === ".." || segment === "")
    ) {
      return null;
    }
    const root = path.resolve(this.artifactRoot);
    const file = path.resolve(root, ...relativePath.split("/"));
    const relative = path.relative(root, file);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return null;
    }
    return file;
  }
}
