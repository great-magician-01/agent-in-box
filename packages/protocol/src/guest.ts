// Guest Agent RPC, desktop capture and console action contracts.

import type { Id, IsoTimestamp, OsFamily } from "./common";

export type GuestMethod =
  | "health"
  | "getCapabilities"
  | "captureScreen"
  | "getDesktopState"
  | "executeInput"
  | "transferFileIn"
  | "getProcessHealth";

export interface GuestRpcRequest<T = unknown> {
  id: string;
  method: GuestMethod;
  params: T;
  protocolVersion: string;
}

export interface GuestRpcError {
  code: string;
  message: string;
  retryable: boolean;
}

export type GuestRpcResponse<T = unknown> =
  { id: string; ok: true; result: T } | { id: string; ok: false; error: GuestRpcError };

export interface DisplayInfo {
  displayId: number;
  width: number;
  height: number;
  scaleFactor: number;
  primary: boolean;
}

export interface ScreenCapture {
  displayId: number;
  width: number;
  height: number;
  scaleFactor: number;
  mimeType: "image/png" | "image/jpeg";
  dataBase64: string;
  capturedAt: IsoTimestamp;
}

export interface DesktopState {
  displays: DisplayInfo[];
  activeWindowTitle: string | null;
  sessionLocked: boolean;
}

export interface GuestCapabilities {
  protocolVersion: string;
  platform: OsFamily;
  canCaptureScreen: boolean;
  canInjectInput: boolean;
  canTransferFiles: boolean;
}

/* Phase 4: authenticated consoles, guest RPC and unified execution control. */
export type VmControlState = "idle" | "ai" | "human";
export type ExecutionLeaseOwner = "worker" | "human";

export interface ExecutionLeaseView {
  id: Id;
  vmId: Id;
  owner: ExecutionLeaseOwner;
  taskId: Id | null;
  acquiredAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
}

export interface VmControlView {
  vmId: Id;
  state: VmControlState;
  lease: ExecutionLeaseView | null;
}

export interface WorkerLeaseRequest {
  taskId: Id;
  ttlMs?: number;
}

export interface VmConsoleSession {
  vmId: Id;
  /** Relative loopback WebSocket URL containing a short-lived, one-time ticket. */
  webSocketUrl: string;
  /** Null for a passive view-only session; interactive sessions hold a human lease. */
  lease: ExecutionLeaseView | null;
  viewOnly: boolean;
  ticketExpiresAt: IsoTimestamp;
}

export interface GuestPoint {
  x: number;
  y: number;
}

export interface GuestInputAction {
  type: "move" | "click" | "drag" | "scroll" | "type_text" | "keypress" | "wait";
  point?: GuestPoint;
  button?: "left" | "middle" | "right";
  count?: number;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  keys?: string[];
  from?: GuestPoint;
  to?: GuestPoint;
  milliseconds?: number;
}

export interface GuestActionRequest {
  leaseId: Id;
  actionId?: string;
  timeoutMs?: number;
  action: GuestInputAction;
}

export interface GuestActionResult {
  actionId: Id;
  ok: boolean;
  error?: string;
  startedAt: IsoTimestamp;
  durationMs: number;
}

export type GuestSessionState = "interactive" | "locked" | "secure_desktop";

export interface GuestAgentCapabilities {
  protocolVersion: string;
  agentVersion?: string;
  platform?: OsFamily;
  displayServer: string;
  screenshot: boolean;
  input: boolean;
  unicodeInput: boolean;
  sessionState?: GuestSessionState;
  updateSupported?: boolean;
  /** Guest Agent supports /v1/files/upload and /v1/files/download. */
  fileTransfer?: boolean;
}

export interface GuestDesktopInfo {
  displayServer: string;
  width: number;
  height: number;
  dpi?: number;
  scaleFactor?: number;
  sessionState?: GuestSessionState;
  locked?: boolean;
  secureDesktop?: boolean;
}

export interface GuestVersionHandshake {
  agentVersion: string;
  protocolVersion: string;
  minimumProtocolVersion: string;
  maximumProtocolVersion: string;
  requestedProtocolVersion?: string;
  compatible: boolean;
  compatibilityError?: string;
}

export interface GuestMemoryStats {
  totalBytes: number;
  availableBytes: number;
  source: "proc_meminfo" | "global_memory_status" | "unavailable";
}

export interface GuestHeartbeat {
  status: "ok" | "degraded";
  protocolVersion: string;
  agentVersion: string;
  now: IsoTimestamp;
  uptimeSeconds: number;
  compatible: boolean;
  desktopAvailable: boolean;
  platform?: OsFamily;
  requestedProtocolVersion?: string;
  compatibilityError?: string;
  displayServer?: string;
  sessionState?: GuestSessionState;
  desktopError?: string;
  /** Guest memory telemetry; absent when talking to an older Guest Agent. */
  memory?: GuestMemoryStats;
}

export interface GuestScreenshot {
  actionId: Id;
  width: number;
  height: number;
  capturedAt: IsoTimestamp;
  dataBase64: string;
}

export type GuestVerifyCheck =
  | { type: "file"; path: string; sha256?: string; sizeBytes?: number }
  | { type: "process"; name: string };

export interface GuestVerifyRequest {
  actionId?: Id;
  timeoutMs?: number;
  checks: GuestVerifyCheck[];
}

export interface GuestVerifyCheckResult {
  type: "file" | "process";
  ok: boolean;
  errorCode?: string;
  error?: string;
  path?: string;
  sizeBytes?: number;
  sha256?: string;
  modifiedAt?: IsoTimestamp;
  pids?: number[];
}

export interface GuestVerifyResult {
  actionId: Id;
  ok: boolean;
  checks: GuestVerifyCheckResult[];
  error?: string;
}
