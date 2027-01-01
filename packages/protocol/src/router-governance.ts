// Router governance: decision principles and decision log, task acceptance
// criteria and reviews, task handoffs and the autonomous-turn event inbox.

import type { Id, IsoTimestamp } from "./common";

export const ROUTER_PRINCIPLE_SCOPES = [
  "general",
  "risk",
  "dispatch",
  "acceptance",
  "communication",
  "cost",
] as const;
export type RouterPrincipleScope = (typeof ROUTER_PRINCIPLE_SCOPES)[number];

export function isRouterPrincipleScope(value: unknown): value is RouterPrincipleScope {
  return (
    typeof value === "string" && (ROUTER_PRINCIPLE_SCOPES as readonly string[]).includes(value)
  );
}

export const ROUTER_PRINCIPLE_SOURCES = ["builtin", "user", "router"] as const;
export type RouterPrincipleSource = (typeof ROUTER_PRINCIPLE_SOURCES)[number];

export function isRouterPrincipleSource(value: unknown): value is RouterPrincipleSource {
  return (
    typeof value === "string" && (ROUTER_PRINCIPLE_SOURCES as readonly string[]).includes(value)
  );
}

export const ROUTER_PRINCIPLE_STATUSES = ["active", "proposed", "deprecated"] as const;
export type RouterPrincipleStatus = (typeof ROUTER_PRINCIPLE_STATUSES)[number];

export function isRouterPrincipleStatus(value: unknown): value is RouterPrincipleStatus {
  return (
    typeof value === "string" && (ROUTER_PRINCIPLE_STATUSES as readonly string[]).includes(value)
  );
}

export const ROUTER_DECISION_CONFIDENCES = ["low", "medium", "high"] as const;
export type RouterDecisionConfidence = (typeof ROUTER_DECISION_CONFIDENCES)[number];

export function isRouterDecisionConfidence(value: unknown): value is RouterDecisionConfidence {
  return (
    typeof value === "string" && (ROUTER_DECISION_CONFIDENCES as readonly string[]).includes(value)
  );
}

export const ACCEPTANCE_METHODS = [
  "file",
  "process",
  "command",
  "screenshot",
  "human",
  "review",
] as const;
export type AcceptanceMethod = (typeof ACCEPTANCE_METHODS)[number];

export function isAcceptanceMethod(value: unknown): value is AcceptanceMethod {
  return typeof value === "string" && (ACCEPTANCE_METHODS as readonly string[]).includes(value);
}

export const ACCEPTANCE_CRITERION_STATUSES = ["pending", "passed", "failed", "waived"] as const;
export type AcceptanceCriterionStatus = (typeof ACCEPTANCE_CRITERION_STATUSES)[number];

export function isAcceptanceCriterionStatus(value: unknown): value is AcceptanceCriterionStatus {
  return (
    typeof value === "string" &&
    (ACCEPTANCE_CRITERION_STATUSES as readonly string[]).includes(value)
  );
}

export const TASK_DECISION_REQUEST_STATUSES = ["pending", "approved", "rejected"] as const;
export type TaskDecisionRequestStatus = (typeof TASK_DECISION_REQUEST_STATUSES)[number];

export function isTaskDecisionRequestStatus(value: unknown): value is TaskDecisionRequestStatus {
  return (
    typeof value === "string" &&
    (TASK_DECISION_REQUEST_STATUSES as readonly string[]).includes(value)
  );
}

export const TASK_REVIEWERS = ["router", "human"] as const;
export type TaskReviewer = (typeof TASK_REVIEWERS)[number];

export function isTaskReviewer(value: unknown): value is TaskReviewer {
  return typeof value === "string" && (TASK_REVIEWERS as readonly string[]).includes(value);
}

export const TASK_REVIEW_VERDICTS = ["accepted", "rejected", "needs_human"] as const;
export type TaskReviewVerdict = (typeof TASK_REVIEW_VERDICTS)[number];

export function isTaskReviewVerdict(value: unknown): value is TaskReviewVerdict {
  return typeof value === "string" && (TASK_REVIEW_VERDICTS as readonly string[]).includes(value);
}

export const ROUTER_EVENT_KINDS = [
  "task_completed",
  "task_failed",
  "task_blocked",
  "task_waiting_human",
  "worker_archived",
  "startup_acceptance",
  "decision_requested",
] as const;
export type RouterEventKind = (typeof ROUTER_EVENT_KINDS)[number];

export function isRouterEventKind(value: unknown): value is RouterEventKind {
  return typeof value === "string" && (ROUTER_EVENT_KINDS as readonly string[]).includes(value);
}

export const ROUTER_EVENT_STATUSES = [
  "pending",
  "processing",
  "done",
  "failed",
  "skipped",
] as const;
export type RouterEventStatus = (typeof ROUTER_EVENT_STATUSES)[number];

export function isRouterEventStatus(value: unknown): value is RouterEventStatus {
  return typeof value === "string" && (ROUTER_EVENT_STATUSES as readonly string[]).includes(value);
}

export interface RouterPrincipleRecord {
  id: Id;
  title: string;
  statement: string;
  scope: RouterPrincipleScope;
  priority: number;
  source: RouterPrincipleSource;
  status: RouterPrincipleStatus;
  version: number;
  rationale: string | null;
  evidence: unknown[];
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  approvedAt: IsoTimestamp | null;
  deprecatedAt: IsoTimestamp | null;
}

export interface RouterDecisionRecord {
  id: Id;
  conversationId: Id;
  turnId: string | null;
  taskId: Id | null;
  decision: string;
  alternatives: unknown[];
  principleIds: string[];
  confidence: RouterDecisionConfidence;
  escalated: boolean;
  outcome: string | null;
  createdAt: IsoTimestamp;
}

export interface TaskAcceptanceCriterionRecord {
  id: Id;
  taskId: Id;
  ordinal: number;
  statement: string;
  method: AcceptanceMethod;
  spec: Record<string, unknown>;
  required: boolean;
  status: AcceptanceCriterionStatus;
  evidence: unknown[];
  verifiedAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface TaskReviewRecord {
  id: Id;
  taskId: Id;
  reviewer: TaskReviewer;
  verdict: TaskReviewVerdict;
  gaps: unknown[];
  notes: string | null;
  createdAt: IsoTimestamp;
}

export interface TaskDecisionRequestRecord {
  id: Id;
  taskId: Id;
  workerId: string | null;
  requestId: string;
  what: string;
  why: string;
  impact: string;
  status: TaskDecisionRequestStatus;
  createdAt: IsoTimestamp;
  resolvedAt: IsoTimestamp | null;
  resolvedBy: "router" | "human" | null;
  resolutionNote: string | null;
}

export interface TaskDecisionResolveRequest {
  approve: boolean;
  note?: string;
}

export interface TaskHandoffContent {
  done: string;
  left: string;
  where: string;
  gotchas: string;
  next: string;
}

export interface TaskHandoffRecord {
  id: Id;
  taskId: Id;
  workerId: Id | null;
  content: TaskHandoffContent;
  createdAt: IsoTimestamp;
}

export interface RouterEventRecord {
  id: Id;
  conversationId: Id;
  kind: RouterEventKind;
  payload: Record<string, unknown>;
  status: RouterEventStatus;
  dedupeKey: string | null;
  turnId: string | null;
  errorMessage: string | null;
  createdAt: IsoTimestamp;
  processedAt: IsoTimestamp | null;
}

export interface RouterPrincipleCreateRequest {
  title: string;
  statement: string;
  scope?: RouterPrincipleScope;
  priority?: number;
  rationale?: string | null;
  evidence?: unknown[];
}

export interface RouterPrincipleUpdateRequest {
  title?: string;
  statement?: string;
  scope?: RouterPrincipleScope;
  priority?: number;
  rationale?: string | null;
  evidence?: unknown[];
  status?: RouterPrincipleStatus;
}

export interface RouterDecisionCreateRequest {
  conversationId: Id;
  turnId?: string | null;
  taskId?: Id | null;
  decision: string;
  alternatives?: unknown[];
  principleIds?: string[];
  confidence: RouterDecisionConfidence;
  escalated?: boolean;
  outcome?: string | null;
}

export interface TaskAcceptanceCriterionInput {
  statement: string;
  method: AcceptanceMethod;
  spec?: Record<string, unknown>;
  required?: boolean;
}

export interface TaskAcceptanceCriterionResultInput {
  id: Id;
  status: AcceptanceCriterionStatus;
  evidence?: unknown[];
}

export interface TaskReviewCreateRequest {
  taskId: Id;
  reviewer: TaskReviewer;
  verdict: TaskReviewVerdict;
  gaps?: unknown[];
  notes?: string | null;
}

/**
 * Body for a human-submitted review over HTTP. The server always records the
 * reviewer as `human` and settles the task atomically with the review.
 */
export interface TaskReviewSubmitRequest {
  verdict: TaskReviewVerdict;
  gaps?: unknown[];
  notes?: string | null;
  reworkInstruction?: string;
  /** Optional criterion results applied in the same transaction before gates run. */
  results?: TaskAcceptanceCriterionResultInput[];
}

export interface TaskHandoffUpsertRequest {
  content: TaskHandoffContent;
}

export interface RouterEventCreateRequest {
  conversationId: Id;
  kind: RouterEventKind;
  payload: Record<string, unknown>;
  dedupeKey?: string | null;
}
