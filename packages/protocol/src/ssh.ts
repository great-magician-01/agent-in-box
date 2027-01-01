// Outbound SSH connection profiles, host-key trust, remote execution targets and terminals.
import type { Id, IsoTimestamp } from "./common";
import type { ExecutionLeaseView } from "./guest";

export const SSH_AUTH_TYPES = ["password", "private_key", "agent"] as const;
export type SshAuthType = (typeof SSH_AUTH_TYPES)[number];

export function isSshAuthType(value: unknown): value is SshAuthType {
  return typeof value === "string" && (SSH_AUTH_TYPES as readonly string[]).includes(value);
}

export const SSH_COMMAND_APPROVAL_MODES = ["non_readonly", "all", "none"] as const;
export type SshCommandApprovalMode = (typeof SSH_COMMAND_APPROVAL_MODES)[number];

export function isSshCommandApprovalMode(value: unknown): value is SshCommandApprovalMode {
  return (
    typeof value === "string" && (SSH_COMMAND_APPROVAL_MODES as readonly string[]).includes(value)
  );
}

export type SshTargetKind = "vm" | "ssh";
export type SshTargetConnectionPhase =
  "disconnected" | "connecting" | "connected" | "stopping" | "error";

export interface SshProfileView {
  id: Id;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
  defaultWorkspacePath: string | null;
  commandApproval: SshCommandApprovalMode;
  readOnly: boolean;
  connectTimeoutMs: number;
  execTimeoutMs: number;
  rootWarning: boolean;
  linkedTargetId: Id | null;
  hostKeyPinned: boolean;
  lastTestAt: IsoTimestamp | null;
  lastTestStatus: "ok" | "failed" | null;
  lastTestMessage: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface SshProfileCreateRequest {
  name: string;
  host: string;
  port?: number;
  username: string;
  authType: SshAuthType;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  defaultWorkspacePath?: string | null;
  commandApproval?: SshCommandApprovalMode;
  readOnly?: boolean;
  connectTimeoutMs?: number;
  execTimeoutMs?: number;
}

export interface SshProfileUpdateRequest {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  authType?: SshAuthType;
  password?: string | null;
  privateKey?: string | null;
  passphrase?: string | null;
  defaultWorkspacePath?: string | null;
  commandApproval?: SshCommandApprovalMode;
  readOnly?: boolean;
  connectTimeoutMs?: number;
  execTimeoutMs?: number;
}

export interface SshPrecheckCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface SshProfileTestResult {
  profileId: Id;
  ok: true;
  os: string;
  arch: string;
  libc: "glibc" | "musl" | "unknown";
  shell: string;
  homeDir: string;
  latencyMs: number;
  hostKeyType: string;
  hostKeyFingerprint: string;
  supported: boolean;
  warning: string | null;
  checks?: SshPrecheckCheck[];
  workspacePath?: string | null;
  sftpOk?: boolean;
  forwardingOk?: boolean;
  localBundleReady?: boolean;
}

export interface SshHostKeyView {
  id: Id;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  source: "tofu" | "known_hosts";
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface SshHostKeyChallengeDetails {
  reason: "ssh_host_key_untrusted";
  challengeId: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
}

export interface SshHostKeyMismatchDetails {
  reason: "ssh_host_key_mismatch";
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  expectedFingerprint: string;
}

export interface SshTargetCapabilities {
  shellWorkspace: true;
  interactiveTerminal: true;
  computerUse: false;
  snapshots: false;
  suspend: false;
  powerOff: false;
  projectBackup: false;
}

export interface SshTargetInfo {
  /** Equals the owning vm_instances.id (execution target id / vmId on the wire). */
  targetId: Id;
  name?: string;
  profileId: Id | null;
  profileName: string | null;
  host: string;
  port: number;
  username: string;
  defaultWorkspacePath: string | null;
  remoteRuntimeRoot: string | null;
  additionalAllowedRoots: string[];
  maxToolCalls: number;
  maxDurationMs: number;
  maxTransferBytes: number;
  desiredState: "connected" | "disconnected";
  connectionPhase: SshTargetConnectionPhase;
  progressMessage: string | null;
  lastError: string | null;
  workerRpcHealthy: boolean;
  remoteArch: string | null;
  libc: string | null;
  shellPath: string | null;
  installedBundleSha256: string | null;
  lastConnectedAt: IsoTimestamp | null;
  capabilities: SshTargetCapabilities;
  progressStep?: SshTargetProgressStep | null;
  progressPercent?: number | null;
  /** Present when a background/reconnect attempt stopped on an untrusted host key. */
  hostKeyChallenge?: SshHostKeyChallengeDetails | null;
}

export type SshTargetProgressStep =
  "host_key" | "login" | "platform" | "workspace" | "runtime" | "tunnel" | "agent" | "ready";

export interface SshTargetCreateRequest {
  profileId: Id;
  name?: string;
  defaultWorkspacePath?: string | null;
}

export interface SshTargetUpdateRequest {
  name?: string;
  defaultWorkspacePath?: string | null;
  remoteRuntimeRoot?: string | null;
  additionalAllowedRoots?: string[];
  maxToolCalls?: number;
  maxDurationMs?: number;
  maxTransferBytes?: number;
}

export interface SshTargetConnectRequest {
  /** When true, start (or join) deployment in background and return current phase immediately. */
  background?: boolean;
  /** Set true to retry a previously failed connection (clears transient error state). */
  retry?: boolean;
}

export interface SshTargetDisconnectRequest {
  stopRemoteWorker?: boolean;
}

export interface SshWorkspaceCheckRequest {
  path?: string | null;
  create?: boolean;
}

export interface SshWorkspaceCheckResult {
  targetId: Id;
  path: string;
  created: boolean;
  writable: boolean;
  noexec: boolean;
}

export interface SshTargetRebindRequest {
  profileId: Id;
}

export interface SshTargetEnsureResponse {
  targetId: Id;
  created: boolean;
}

export interface SshTerminalOpenRequest {
  cols?: number;
  rows?: number;
}

export interface SshTerminalSession {
  /** Execution target id (vm_instances.id), usable with existing lease release routes. */
  vmId: Id;
  webSocketUrl: string;
  lease: ExecutionLeaseView | null;
  viewOnly: false;
  ticketExpiresAt: IsoTimestamp;
  protocol: "ssh";
}

export interface SshFileTransferView {
  id: Id;
  taskId: Id;
  direction: "push" | "pull";
  remotePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  status: "completed" | "failed";
  createdAt: IsoTimestamp;
}

export const SSH_TARGET_CAPABILITIES: SshTargetCapabilities = {
  shellWorkspace: true,
  interactiveTerminal: true,
  computerUse: false,
  snapshots: false,
  suspend: false,
  powerOff: false,
  projectBackup: false,
};
