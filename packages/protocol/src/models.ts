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
  /** Context window in tokens; positive safe integer when set. Pi default when omitted. */
  contextWindow?: number;
  /**
   * Maximum output tokens; positive safe integer when set and never greater than
   * contextWindow when both are declared. Pi default when omitted.
   */
  maxTokens?: number;
}

/**
 * What a gateway can do about credentials for direct (offline) use: issue
 * scoped sub-keys, only a main key, or no authentication at all.
 */
export const MODEL_CREDENTIAL_CAPABILITIES = ["scoped", "main_only", "none"] as const;
export type ModelCredentialCapability = (typeof MODEL_CREDENTIAL_CAPABILITIES)[number];

export function isModelCredentialCapability(value: unknown): value is ModelCredentialCapability {
  return (
    typeof value === "string" &&
    (MODEL_CREDENTIAL_CAPABILITIES as readonly string[]).includes(value)
  );
}

export interface ModelProviderView {
  id: string;
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  /** Defaults to main_only for providers created before this was recorded. */
  credentialCapability: ModelCredentialCapability;
  models: ModelDefinition[];
  enabled: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface ModelProviderUpsert {
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  credentialCapability?: ModelCredentialCapability;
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
  /**
   * Apply the effective Router selection in the same operation and restart or
   * reset the Router session only when needed. When omitted or false, the live
   * Router session is never restarted by a configuration update.
   */
  applyRouter?: boolean;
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

/** One entry of a provider's model list, as returned by `GET {baseUrl}/models`. */
export interface DiscoveredModel {
  id: string;
  /** Provider-supplied display name; absent when the upstream only lists IDs. */
  name?: string;
  /** Context window in tokens when the upstream declares one. */
  contextWindow?: number;
  /** Maximum output tokens when the upstream declares one. */
  maxTokens?: number;
}

/**
 * Validates a provider/model editor draft without writing it to the database.
 * A non-empty typed `secret` wins over the stored credential referenced by
 * `credentialProviderId` (falling back to `provider.credentialProviderId`).
 * Secrets are only placed in upstream auth headers and never returned.
 */
export interface ModelDraftValidationRequest {
  provider: ModelProviderUpsert;
  model: string;
  secret?: string;
  credentialProviderId?: string;
  /** Actually call the model with a probe tool and verify a tool call comes back. */
  probeTools?: boolean;
  /** Actually send a tiny image to the model and verify a valid reply comes back. */
  probeImage?: boolean;
}

/**
 * Draft validation result. `ok` and `supportsImage` keep ModelValidationResult
 * semantics (minimal text request accepted; declared image modality). Optional
 * probe outcomes are reported separately and are omitted when not requested.
 */
export type ModelDraftValidationResult = ModelValidationResult & {
  toolsVerified?: boolean;
  imageVerified?: boolean;
};

export type ValidateModelDraftRequest = ModelDraftValidationRequest;
export type ValidateModelDraftResult = ModelDraftValidationResult;

export interface ModelDiscoveryRequest {
  baseUrl: string;
  api: WorkerModelApi;
  /** Read the key already stored under this credential reference. */
  credentialProviderId?: string;
  /**
   * A key typed in the editor that is not stored yet. Takes precedence over
   * credentialProviderId and is only placed in an authentication header.
   */
  secret?: string;
}

/** Stable reasons returned by POST /api/v1/models/discover. */
export type ModelDiscoveryErrorCode =
  | "credential_missing"
  | "credential_unavailable"
  | "provider_authentication_failed"
  | "provider_access_denied"
  /** The base URL does not expose a models listing (404 or another client error). */
  | "models_endpoint_unsupported"
  | "models_response_invalid"
  | "provider_rate_limited"
  | "provider_timeout"
  | "provider_unreachable"
  | "provider_unavailable"
  | "provider_response_too_large";

export interface ModelDiscoveryError {
  code: ModelDiscoveryErrorCode;
  /** Chinese, user-safe text. Never contains a credential or a raw upstream body. */
  message: string;
}

/** Result of POST /api/v1/models/discover. An empty list is still a success. */
export interface ModelDiscoveryResult {
  ok: boolean;
  models: DiscoveredModel[];
  checkedAt: IsoTimestamp;
  latencyMs: number | null;
  /** HTTP status of the upstream request, when one was made. */
  upstreamStatus: number | null;
  error: ModelDiscoveryError | null;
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

export const MODEL_ANALYTICS_DIMENSIONS = ["project", "model", "worker"] as const;
export type ModelAnalyticsDimension = (typeof MODEL_ANALYTICS_DIMENSIONS)[number];

export const MODEL_ANALYTICS_RANGES = ["7d", "30d", "90d", "all"] as const;
export type ModelAnalyticsRange = (typeof MODEL_ANALYTICS_RANGES)[number];

/**
 * Aggregated model-request and task-quality metrics for one grouping bucket.
 * Rates are null when their denominator is zero, so the UI can show "—"
 * instead of a misleading 0% or 100%.
 */
export interface ModelAnalyticsMetrics {
  requestCount: number;
  completedRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  /** Requests still in the broker "started" state. */
  activeRequests: number;
  /** completedRequests / (completedRequests + failedRequests); cancelled excluded. */
  requestSuccessRate: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** inputTokens + outputTokens; cache tokens are reported separately. */
  totalTokens: number;
  /** Finished requests that recorded a duration. */
  timedRequests: number;
  totalDurationMs: number;
  avgDurationMs: number | null;
  /** Distinct tasks linked to this group's requests. */
  taskCount: number;
  completedTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  /** completedTasks / (completedTasks + failedTasks); cancelled excluded. */
  taskSuccessRate: number | null;
  /** Tasks with a task_execution_state row (CUA step tracking). */
  tasksWithSteps: number;
  totalSteps: number;
  /** Average over tasksWithSteps; null when no task recorded step counts. */
  avgSteps: number | null;
  /** Tasks with at least one human verification / takeover request. */
  tasksWithHumanTakeover: number;
  humanVerificationCount: number;
  /** tasksWithHumanTakeover / taskCount. */
  humanTakeoverRate: number | null;
}

export interface ModelAnalyticsGroup {
  key: string;
  label: string;
  detail: string | null;
  metrics: ModelAnalyticsMetrics;
}

export interface ModelAnalyticsResponse {
  dimension: ModelAnalyticsDimension;
  range: ModelAnalyticsRange;
  generatedAt: IsoTimestamp;
  /** Totals across the whole filtered dataset; never the sum of groups. */
  totals: ModelAnalyticsMetrics;
  groups: ModelAnalyticsGroup[];
}
