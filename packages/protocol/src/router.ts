// Local Router conversation and tool-call views.

import type { Id, IsoTimestamp } from "./common";
import type { ModelSelectionSource } from "./models";

export interface RouterToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type RouterStatus = "idle" | "running" | "failed";

export interface RouterToolCallRecord {
  id: Id;
  conversationId: Id;
  toolName: string;
  args: unknown;
  status: "ok" | "error";
  errorCode: string | null;
  errorMessage: string | null;
  durationMs: number;
  createdAt: IsoTimestamp;
}

/**
 * Provenance of a persisted Router message. Only `human_user` messages are
 * trusted as user feedback for preference learning; `system_event`, `worker`
 * and `tool_result` are never user utterances or user authorization.
 */
export const ROUTER_MESSAGE_SOURCES = [
  "human_user",
  "router",
  "worker",
  "system_event",
  "tool_result",
] as const;
export type RouterMessageSource = (typeof ROUTER_MESSAGE_SOURCES)[number];

export function isRouterMessageSource(value: unknown): value is RouterMessageSource {
  return typeof value === "string" && (ROUTER_MESSAGE_SOURCES as readonly string[]).includes(value);
}

export interface RouterMessageRecord {
  id: Id;
  conversationId: Id;
  role: "user" | "assistant";
  content: string;
  /** Persisted origin; omitted only by legacy callers that predate message provenance. */
  source?: RouterMessageSource;
  createdAt: IsoTimestamp;
}

/**
 * Live state of the turn that is currently running, if any. Additive and
 * optional: older control planes omit it and the UI treats that as "no turn".
 */
export interface TurnActivityView {
  turnId: Id;
  startedAt: IsoTimestamp;
  /** Tool call currently in flight; null while the model is thinking or writing. */
  lastTool: string | null;
  /** Assistant text produced so far in this turn, capped at the tail. */
  partialText: string;
  /** True when partialText was cut at the front to stay within the cap. */
  partialTextTruncated: boolean;
}

export interface RouterView {
  conversationId: Id;
  status: RouterStatus;
  providerId: string | null;
  modelId: string | null;
  /** Effective selection for the next Router session. */
  selectedProviderId: string | null;
  selectedModelId: string | null;
  selectionSource: ModelSelectionSource;
  /** True when AGENT_IN_BOX_ROUTER_PROVIDER/MODEL overrides settings. */
  selectionLockedByEnv: boolean;
  engineVersion: string | null;
  sessionVersion: string | null;
  lastError: string | null;
  lastActiveAt: IsoTimestamp;
  tools: RouterToolDefinition[];
  messageCount: number;
  /** Present only while a Router turn is running. */
  activity?: TurnActivityView | null;
}

export interface RouterConfigUpdate {
  providerId: string;
  model: string;
}

export interface RouterSendRequest {
  text: string;
}

export interface RouterSendResult {
  conversationId: Id;
  status: RouterStatus;
  message: RouterMessageRecord;
}
