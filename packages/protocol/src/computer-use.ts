// Computer Use policy, execution trace, approvals and evidence.

import type { Id, IsoTimestamp, TaskStatus } from "./common";
import type { TaskRecord } from "./records";

/* Phase 7: Computer Use policy, execution trace, approvals and evidence. */
export const COMPUTER_ACTION_TYPES = [
  "screenshot",
  "click",
  "move",
  "scroll",
  "type_text",
  "keypress",
  "drag",
  "wait",
] as const;
export type ComputerActionType = (typeof COMPUTER_ACTION_TYPES)[number];

/** Broker-mediated remote workspace mutations recorded in the unified task trace. */
export const WORKSPACE_TRACE_ACTION_TYPES = ["bash", "write", "edit", "push_file"] as const;
export type WorkspaceTraceActionType = (typeof WORKSPACE_TRACE_ACTION_TYPES)[number];
export type TraceActionType = ComputerActionType | WorkspaceTraceActionType;

export function isWorkspaceTraceActionType(value: unknown): value is WorkspaceTraceActionType {
  return (
    typeof value === "string" && (WORKSPACE_TRACE_ACTION_TYPES as readonly string[]).includes(value)
  );
}

export interface CuaNetworkPolicy {
  /**
   * Reserved for a future host-firewall/proxy implementation. The current
   * QEMU user-network backend cannot enforce `broker_only`, so the control
   * plane rejects new values and reports `unrestricted` rather than claiming
   * isolation that does not exist.
   */
  mode: "broker_only" | "unrestricted";
  allowedHosts: string[];
}

export interface CuaFileExchangePolicy {
  enabled: boolean;
  maxBytes: number;
  /** Absolute guest roots that completion file evidence may reference. */
  allowedRoots: string[];
}

export interface CuaCredentialPolicy {
  /** Long-lived provider credentials must never enter the guest when false. */
  allowInGuest: boolean;
}

export interface CuaPolicy {
  maxSteps: number;
  maxDurationMs: number;
  noProgressLimit: number;
  duplicateActionLimit: number;
  approvalTimeoutMs: number;
  approvalActionTypes: ComputerActionType[];
  network: CuaNetworkPolicy;
  fileExchange: CuaFileExchangePolicy;
  credentials: CuaCredentialPolicy;
}

export interface CuaPolicyView {
  projectId: Id;
  policy: CuaPolicy;
  source: "default" | "project";
  updatedAt: IsoTimestamp | null;
}

export type CuaActionStatus =
  "pending_approval" | "executed" | "rejected" | "timed_out" | "cancelled" | "failed" | "blocked";

export interface CuaActionRecord {
  id: Id;
  taskId: Id;
  workerId: Id;
  vmId: Id;
  leaseId: Id;
  type: TraceActionType;
  action: unknown;
  sourceScreenshotId: Id | null;
  beforeScreenshotId: Id | null;
  afterScreenshotId: Id | null;
  display: {
    width: number;
    height: number;
    dpi: number | null;
    scaleFactor: number | null;
  };
  executionAttempt: number | null;
  status: CuaActionStatus;
  result: unknown | null;
  errorCode: string | null;
  errorMessage: string | null;
  approvalId: Id | null;
  createdAt: IsoTimestamp;
  executedAt: IsoTimestamp | null;
  durationMs: number | null;
}

export type CuaScreenshotKind = "observation" | "before" | "after" | "completion";

export interface CuaScreenshotRecord {
  id: Id;
  taskId: Id;
  workerId: Id;
  vmId: Id;
  executionAttempt: number | null;
  kind: CuaScreenshotKind;
  width: number;
  height: number;
  dpi: number | null;
  scaleFactor: number | null;
  sha256: string;
  sizeBytes: number;
  capturedAt: IsoTimestamp;
}

export type CuaApprovalStatus = "pending" | "approved" | "rejected" | "timed_out" | "cancelled";

export interface CuaApprovalRecord {
  id: Id;
  taskId: Id;
  workerId: Id;
  actionId: Id;
  executionAttempt: number | null;
  actionType: TraceActionType;
  /** Present only for brokered workspace actions (never raw CUA typed text). */
  action?: unknown;
  contextSummary: string;
  status: CuaApprovalStatus;
  requestedAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  resolvedAt: IsoTimestamp | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface CuaApprovalResolveRequest {
  note?: string;
}

export type HumanVerificationStatus = "pending" | "completed" | "cancelled";

/**
 * A Worker-reported check that needs the human's identity or device (QR scan,
 * CAPTCHA, out-of-band OTP, passkey). The host does not classify the screenshot;
 * the multimodal Worker model supplies the reason and the screenshot it used.
 */
export interface HumanVerificationRecord {
  id: Id;
  taskId: Id;
  workerId: Id;
  vmId: Id;
  executionAttempt: number | null;
  reason: string;
  screenshotId: Id;
  status: HumanVerificationStatus;
  requestedAt: IsoTimestamp;
  resolvedAt: IsoTimestamp | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface HumanVerificationResolveRequest {
  note?: string;
}

export interface HumanVerificationResolveResult {
  verification: HumanVerificationRecord;
  task: TaskRecord;
}

export interface TaskExecutionStateView {
  taskId: Id;
  workerId: Id;
  vmId: Id;
  executionAttempt: number;
  startedAt: IsoTimestamp;
  deadlineAt: IsoTimestamp;
  stepCount: number;
  actionCount: number;
  noProgressStreak: number;
  duplicateStreak: number;
  completionAttempts: number;
  requiresObservation: boolean;
  endedAt: IsoTimestamp | null;
  outcome: "completed" | "waiting_human" | "blocked" | "failed" | "cancelled" | null;
}

export interface TaskTraceView {
  taskId: Id;
  execution: TaskExecutionStateView | null;
  actions: CuaActionRecord[];
  screenshots: CuaScreenshotRecord[];
  approvals: CuaApprovalRecord[];
  humanVerifications: HumanVerificationRecord[];
  /** True when older entries exist beyond the returned page. */
  truncated: boolean;
  /**
   * Offset for the next older page (`offset` query parameter); null when the
   * returned page already reaches the oldest entry. Paging is newest-first by
   * offset and every array is returned oldest-first for display.
   */
  nextOffset: number | null;
}

export type CuaCompletionEvidence =
  | { type: "screenshot"; screenshotId: Id }
  | { type: "file"; path: string; sha256?: string; sizeBytes?: number }
  | { type: "process"; name: string };

export interface CuaArtifactInput {
  /** Absolute Guest path inside the project's allowed file-exchange roots. */
  path: string;
  sha256: string;
  sizeBytes: number;
  name?: string;
  mediaType?: string;
}

export interface CuaCompleteRequest {
  summary: string;
  evidence: CuaCompletionEvidence[];
  /** Files to pull to the host after independent evidence verification. */
  artifacts?: CuaArtifactInput[];
  requestId?: string;
  /**
   * Optional structured handoff for a successor Worker (done / left / where /
   * gotchas / next). Untrusted Worker input: the host handler validates it.
   */
  handoff?: unknown;
}

export interface CuaEvidenceResult {
  type: CuaCompletionEvidence["type"];
  verified: boolean;
  detail: string;
  screenshotId?: Id;
  path?: string;
  sha256?: string;
  sizeBytes?: number;
  pids?: number[];
}

export interface CuaCompleteResult {
  taskId: Id;
  completed: boolean;
  evidence: CuaEvidenceResult[];
}

export interface CuaPolicyUpdateRequest {
  maxSteps?: number;
  maxDurationMs?: number;
  noProgressLimit?: number;
  duplicateActionLimit?: number;
  approvalTimeoutMs?: number;
  approvalActionTypes?: ComputerActionType[];
  network?: Partial<CuaNetworkPolicy>;
  fileExchange?: Partial<CuaFileExchangePolicy>;
  credentials?: Partial<CuaCredentialPolicy>;
}

export interface TaskListFilters {
  projectId?: Id;
  vmId?: Id;
  workerId?: Id;
  statuses?: TaskStatus[];
}
