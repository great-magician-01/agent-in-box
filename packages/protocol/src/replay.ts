// Read-only task replay timeline and offline export evidence.
import type { Id, IsoTimestamp } from "./common";
import type {
  ComputerActionType,
  CuaActionRecord,
  CuaActionStatus,
  CuaApprovalRecord,
  CuaApprovalStatus,
  CuaScreenshotKind,
  CuaScreenshotRecord,
  TaskExecutionStateView,
} from "./computer-use";
import type { TaskArtifactRecord } from "./projects";
import type { TaskRecord } from "./records";
import type { ConversationMessageRecord } from "./workers";

/* Task replay and offline export: read-only evidence timeline. */

export type ReplayTimelineKind = "screenshot" | "action" | "approval" | "message" | "artifact";

export interface ReplayTimelineBase {
  /** Stable id: `<kind>:<sourceId>`. */
  id: string;
  at: IsoTimestamp;
  sourceId: Id;
}

export interface ReplayScreenshotEntry extends ReplayTimelineBase {
  kind: "screenshot";
  screenshotId: Id;
  screenshotKind: CuaScreenshotKind;
}

export interface ReplayActionEntry extends ReplayTimelineBase {
  kind: "action";
  actionId: Id;
  actionType: ComputerActionType;
  status: CuaActionStatus;
  sourceScreenshotId: Id | null;
  beforeScreenshotId: Id | null;
  afterScreenshotId: Id | null;
  approvalId: Id | null;
}

export interface ReplayApprovalEntry extends ReplayTimelineBase {
  kind: "approval";
  approvalId: Id;
  actionId: Id;
  actionType: ComputerActionType;
  status: CuaApprovalStatus;
}

export interface ReplayMessageEntry extends ReplayTimelineBase {
  kind: "message";
  messageId: Id;
  role: ConversationMessageRecord["role"];
  mode: ConversationMessageRecord["mode"];
}

export interface ReplayArtifactEntry extends ReplayTimelineBase {
  kind: "artifact";
  artifactId: Id;
}

export type ReplayTimelineEntry =
  | ReplayScreenshotEntry
  | ReplayActionEntry
  | ReplayApprovalEntry
  | ReplayMessageEntry
  | ReplayArtifactEntry;

export interface ReplayApprovalRecord extends CuaApprovalRecord {
  /** Parsed action snapshot from cua_approvals.action_json, preserved as approval evidence. */
  action: unknown;
}

export interface ReplayModelUsage {
  providerId: string;
  model: string;
  requestCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  firstRequestAt: IsoTimestamp | null;
  lastRequestAt: IsoTimestamp | null;
}

export interface ReplayModelEvidence {
  /** Worker's configured provider/model at read time; may differ from historical requests. */
  configured: { providerId: string | null; model: string | null };
  /** Distinct models observed in model_requests broker telemetry for this task. */
  observed: ReplayModelUsage[];
  /** "none" means broker telemetry is absent (for example pruned after retention). */
  telemetry: "recorded" | "none";
}

export interface ReplayPluginExtension {
  pluginId: string;
  version: string;
  packageSha256: string;
  target: string;
  entryPath: string;
}

export interface ReplayPluginEvidence {
  /** workers.plugin_snapshot_id at read time. */
  workerPluginSnapshotId: Id | null;
  snapshotId: Id | null;
  snapshotCreatedAt: IsoTimestamp | null;
  /** "missing" means the worker linked a snapshot row that no longer exists. */
  status: "recorded" | "missing" | "none";
  /** The snapshot belongs to the Worker session, not pinned to a single task attempt. */
  scope: "worker_session_snapshot";
  extensions: ReplayPluginExtension[];
}

export interface ReplayScreenshotIntegrity {
  screenshotId: Id;
  storedSha256: string;
  currentSha256: string | null;
  sizeBytes: number | null;
  fileAvailable: boolean;
  hashMatches: boolean | null;
}

export type ReplayArtifactFileState = "verified" | "hash_mismatch" | "missing";

export interface ReplayArtifactIntegrity {
  artifactId: Id;
  relativePath: string;
  storedSha256: string;
  currentSha256: string | null;
  sizeBytes: number | null;
  fileState: ReplayArtifactFileState;
}

export interface ReplayExportIntegrity {
  checkedAt: IsoTimestamp;
  screenshots: ReplayScreenshotIntegrity[];
  artifacts: ReplayArtifactIntegrity[];
  missingScreenshots: Id[];
  missingArtifacts: Id[];
  hashMismatches: string[];
}

export interface TaskReplayView {
  schemaVersion: 1;
  readOnly: true;
  generatedAt: IsoTimestamp;
  productVersion: string;
  task: TaskRecord;
  execution: TaskExecutionStateView | null;
  project: { id: Id; name: string } | null;
  vm: { id: Id; name: string } | null;
  worker: {
    id: Id;
    status: string;
    engineType: string;
    engineVersion: string;
    providerId: string | null;
    modelId: string | null;
  } | null;
  model: ReplayModelEvidence;
  plugins: ReplayPluginEvidence;
  screenshots: CuaScreenshotRecord[];
  actions: CuaActionRecord[];
  approvals: ReplayApprovalRecord[];
  messages: ConversationMessageRecord[];
  artifacts: TaskArtifactRecord[];
  timeline: ReplayTimelineEntry[];
  /** True when any evidence source hit the read cap; export marks itself incomplete. */
  truncated: boolean;
}

export type ReplaySensitiveCategory =
  "private_key" | "credential" | "personal_contact" | "local_path";
export type ReplaySensitiveSeverity = "high" | "medium" | "low";

export interface ReplaySensitiveFinding {
  id: string;
  category: ReplaySensitiveCategory;
  severity: ReplaySensitiveSeverity;
  label: string;
  /** JSON-ish path inside replay.json, for example actions[0].action.text. */
  path: string;
  /** Source entity id when the finding belongs to a timeline entity. */
  entryId: string | null;
  /** Already-masked context; never contains the raw matched secret. */
  preview: string;
  matchLength: number;
  /** Placeholder substituted when exporting in redacted mode. */
  replacement: string;
}

export interface ReplaySensitiveScan {
  scannerVersion: string;
  scannedAt: IsoTimestamp;
  safe: boolean;
  scannedStrings: number;
  findings: ReplaySensitiveFinding[];
  summary: {
    total: number;
    high: number;
    medium: number;
    low: number;
    byCategory: Record<ReplaySensitiveCategory, number>;
  };
  truncated: boolean;
  /** Screenshots and artifact binaries are not OCR/content scanned. */
  binaryContentScanned: false;
  note: string;
}

export interface ReplayExportRequest {
  /** redacted (default) scrubs findings before generating files; raw keeps content. */
  mode?: "redacted" | "raw";
  /** Required for raw export when the preflight found sensitive content. */
  acknowledgeFindings?: boolean;
}

export interface ReplayExportMetadata {
  schemaVersion: 1;
  kind: "agent-in-box.replay.export";
  exportedAt: IsoTimestamp;
  productVersion: string;
  readOnly: true;
  taskId: Id;
  mode: "redacted" | "raw";
  redactionApplied: boolean;
  acknowledgedFindings: boolean;
  sensitiveScan: ReplaySensitiveScan;
  integrity: ReplayExportIntegrity;
  complete: boolean;
  files: {
    html: "replay.html";
    json: "replay.json";
    artifactManifest: "artifact-manifest.json";
  };
}

export interface ReplayArtifactManifestItem extends TaskArtifactRecord {
  fileState: ReplayArtifactFileState;
  currentSha256: string | null;
}

export interface ReplayScreenshotManifestItem extends CuaScreenshotRecord {
  fileAvailable: boolean;
  currentSha256: string | null;
  hashMatches: boolean | null;
  /** Screenshots are embedded into replay.html as data URIs, never host paths. */
  embeddedInHtml: boolean;
}

export interface ReplayArtifactManifest {
  schemaVersion: 1;
  kind: "agent-in-box.replay.artifact-manifest";
  taskId: Id;
  generatedAt: IsoTimestamp;
  artifacts: ReplayArtifactManifestItem[];
  screenshots: ReplayScreenshotManifestItem[];
}

export interface ReplayExportJson {
  export: ReplayExportMetadata;
  replay: TaskReplayView;
  artifactManifest: ReplayArtifactManifest;
  redaction: {
    applied: boolean;
    replacements: number;
  };
}
