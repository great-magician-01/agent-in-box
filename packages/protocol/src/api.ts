// HTTP health response and API error envelopes.

import type { IsoTimestamp } from "./common";
// Type-only, so the barrel stays the single source of the version literal.
import type { ProtocolVersion } from "./index";

export interface HealthResponse {
  status: "ok";
  service: "control-plane";
  protocolVersion: ProtocolVersion;
  startedAt: IsoTimestamp;
  now: IsoTimestamp;
  /**
   * Installation nonce injected by the desktop shell. Deprecated: it is a
   * public echo and cannot authenticate an instance. New peers use
   * instanceId + instanceProof.
   */
  instanceNonce?: string;
  /** Public identifier of the service instance. */
  instanceId?: string;
  /**
   * HMAC-SHA256(instanceKey, `${service}\n${instanceId}\n${challenge}`) where
   * challenge comes from the caller's `x-agent-in-box-challenge` header.
   */
  instanceProof?: string;
}

export type ApiErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "desktop_unavailable"
  | "validation_failed"
  | "idempotency_conflict"
  | "lease_conflict"
  | "rate_limited"
  | "internal_error"
  | "unavailable";

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
  requestId?: string;
}

export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

export interface ApiFailure {
  ok: false;
  error: ApiError;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;
