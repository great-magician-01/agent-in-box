// Model provider configuration, selection, validation and request records.

import type { Id, IsoTimestamp } from "./common";
import type { WorkerModelApi } from "./workers";

export type ModelInputModality = "text" | "image";

export interface ModelDefinition {
  id: string;
  name?: string;
  reasoning?: boolean;
  /**
   * Declared Pi model input modalities. Defaults to text+image so a configured
   * Computer Use Worker can always see the screenshots returned by vm_* tools.
   */
  input?: ModelInputModality[];
}

export interface ModelProviderView {
  id: string;
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  models: ModelDefinition[];
  enabled: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface ModelProviderUpsert {
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  models: ModelDefinition[];
  enabled?: boolean;
}

export interface ModelSelection {
  providerId: string;
  model: string;
}

export interface ModelSelectionConfig {
  worker: ModelSelection | null;
  router: ModelSelection | null;
}

export type ModelSelectionSource = "env" | "settings" | "default";

export interface ModelConfigurationView {
  providers: ModelProviderView[];
  selection: ModelSelectionConfig;
  /** Router model selection is pinned by AGENT_IN_BOX_ROUTER_PROVIDER/MODEL. */
  routerLockedByEnv: boolean;
}

export interface ModelConfigurationUpdate {
  worker?: ModelSelection | null;
  router?: ModelSelection | null;
}

/** Stable reasons returned by POST /api/v1/models/validate. */
export type ModelValidationErrorCode =
  | "model_not_configured"
  | "credential_missing"
  | "credential_unavailable"
  | "provider_authentication_failed"
  | "provider_access_denied"
  | "model_not_found"
  | "model_invalid_request"
  | "provider_rate_limited"
  | "provider_timeout"
  | "provider_unreachable"
  | "provider_unavailable"
  | "provider_response_too_large";

/** Coarse classification that mirrors the API error code for a failed validation. */
export type ModelValidationCategory = "validation_failed" | "unavailable";

export interface ModelValidationError {
  code: ModelValidationErrorCode;
  category: ModelValidationCategory;
  /** Chinese, user-safe text. Never contains a credential or a raw upstream body. */
  message: string;
}

export interface ModelValidationRequest {
  /** Explicit provider. Omit to use the current Worker selection. */
  providerId?: string;
  /** Explicit model. Omit to use the selected or first model of the provider. */
  model?: string;
}

export interface ModelValidationResult {
  /** True only when the provider accepted the minimal upstream request. */
  ok: boolean;
  /** Resolved provider id, or the requested id when resolution failed. */
  providerId: string | null;
  /** Resolved model id, or the requested id when resolution failed. */
  model: string | null;
  /**
   * From the model's declared `input` modalities, not from an image probe.
   * Undeclared models default to text+image, matching ModelDefinition.
   */
  supportsImage: boolean;
  checkedAt: IsoTimestamp;
  latencyMs: number | null;
  /** HTTP status of the minimal upstream request, when one was made. */
  upstreamStatus: number | null;
  error: ModelValidationError | null;
}

export interface WorkerModelSwitchRequest {
  providerId: string;
  model: string;
}

export interface ModelRequestUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}

export interface ModelRequestRecord {
  id: Id;
  providerId: string;
  model: string;
  workerId: Id;
  taskId: Id | null;
  status: "started" | "completed" | "failed" | "cancelled";
  upstreamStatus: number | null;
  attempts: number;
  durationMs: number | null;
  usage: ModelRequestUsage | null;
  errorCode: string | null;
  createdAt: IsoTimestamp;
  completedAt: IsoTimestamp | null;
}
