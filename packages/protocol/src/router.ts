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

export interface RouterMessageRecord {
  id: Id;
  conversationId: Id;
  role: "user" | "assistant";
  content: string;
  createdAt: IsoTimestamp;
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
