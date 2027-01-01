// Onboarding, plugins, retention settings and runtime info.

import type { Id, IsoTimestamp } from "./common";
import type { ResourcePolicy, SecuritySettings, WorkerLifecyclePolicy } from "./host";
import type { StorageMigrationResult } from "./storage";

export type LocalUserRole = "admin";

export interface LocalUserRecord {
  id: Id;
  displayName: string;
  role: LocalUserRole;
  createdAt: IsoTimestamp;
  lastActiveAt: IsoTimestamp;
}

export type DataRootSource = "environment" | "config" | "default";

export interface OnboardingState {
  required: boolean;
  completedAt: IsoTimestamp | null;
  dataRoot: string;
  dataRootSource: DataRootSource;
  /** True when app-config.json points at a root this process has not opened yet. */
  restartRequired: boolean;
  configuredDataRoot: string | null;
  resourcePolicy: ResourcePolicy;
  security: SecuritySettings;
  localUser: LocalUserRecord | null;
  preferredModelProvider: string | null;
  credentialsConfigured: boolean;
}

export interface OnboardingCompleteRequest {
  dataRoot: string;
  resourcePolicy: ResourcePolicy;
  security: SecuritySettings;
  displayName: string;
  preferredModelProvider?: string | null;
  /** Metadata only. The secret itself must live in OS secure storage. */
  credentialsConfigured?: boolean;
}

export interface OnboardingCompleteResult {
  state: OnboardingState;
  restartRequired: boolean;
  storageMigration: StorageMigrationResult | null;
}

export type BootstrapStatus =
  | "not_started"
  | "running"
  | "waiting_user_action"
  | "retryable_failed"
  | "blocked"
  | "cancelled"
  | "execution_ready";

export type BootstrapStage =
  | "not_started"
  | "preferences_saved"
  | "validating_model"
  | "checking_host"
  | "preparing_runtime"
  | "preparing_image"
  | "creating_default_vm"
  | "provisioning_guest"
  | "creating_default_workspace"
  | "verifying_execution"
  | "execution_ready";

export type BootstrapRequiredAction =
  "configure_model" | "install_runtime" | "enable_virtualization" | "retry";

export interface BootstrapResourceRefs {
  imageId: Id | null;
  vmId: Id | null;
  projectId: Id | null;
  bindingId: Id | null;
}

export interface BootstrapState {
  status: BootstrapStatus;
  stage: BootstrapStage;
  conversationReady: boolean;
  executionReady: boolean;
  requiredAction: BootstrapRequiredAction | null;
  progress: {
    downloadedBytes?: number;
    totalBytes?: number;
    message?: string;
  };
  resources: BootstrapResourceRefs;
  error: { code: string; message: string } | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  completedAt: IsoTimestamp | null;
}

export type PluginSource = "builtin" | "user" | "ai";
export type PluginVersionStatus =
  | "validating"
  | "testing"
  | "registered"
  | "invalid"
  | "test_failed"
  | "load_failed"
  | "quarantined";
export type PluginScopeType = "project" | "worker";

export interface PluginVersionView {
  pluginId: string;
  displayName: string;
  version: string;
  status: PluginVersionStatus;
  source: PluginSource;
  packageSha256: string;
  manifest: Record<string, unknown>;
  testReport: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: IsoTimestamp;
  registeredAt: IsoTimestamp | null;
}

export interface PluginEnablementView {
  id: Id;
  pluginId: string;
  version: string;
  scopeType: PluginScopeType;
  scopeId: Id;
  enabled: boolean;
  updatedAt: IsoTimestamp;
}

export interface PluginSessionExtension {
  pluginId: string;
  version: string;
  packageSha256: string;
  target: "worker";
  entryPath: string;
}

export interface PluginSessionSnapshot {
  id: Id;
  workerId: Id;
  projectId: Id;
  extensions: PluginSessionExtension[];
  createdAt: IsoTimestamp;
}

export interface PluginRegisterRequest {
  sourcePath: string;
  source: "user" | "ai";
  testReport?: Record<string, unknown>;
}

export interface PluginEnableRequest {
  version: string;
  scopeType: PluginScopeType;
  scopeId: Id;
}

/** How long user-visible chat history is kept before the retention pass prunes it. */
export interface DataRetentionSettings {
  /**
   * Days of conversation_messages, router_messages and router_tool_calls to
   * keep. 0 keeps them forever.
   */
  chatRetentionDays: number;
}

/**
 * Router optional-autonomy policy. Open-ended proactive autonomy is opt-in and
 * disabled by default; mandatory follow-up of dispatched tasks (completion,
 * failure, blockage and acceptance) runs independently of `enabled` within
 * the configured budget.
 */
export interface RouterAutonomyPolicy {
  enabled: boolean;
  maxTurnsPerHour: number;
  maxConsecutiveNoOps: number;
  minIntervalMs: number;
}

export interface SettingsView {
  resourcePolicy: ResourcePolicy;
  security: SecuritySettings;
  workerLifecycle: WorkerLifecyclePolicy;
  retention: DataRetentionSettings;
  routerAutonomy: RouterAutonomyPolicy;
  /**
   * True when the stored retention settings were unreadable and `retention`
   * falls back to defaults. Saving a valid value through PATCH repairs it.
   */
  retentionCorrupted?: boolean;
  dataRoot: string;
  dataRootSource: DataRootSource;
  onboarding: OnboardingState;
}

export interface RuntimeInfo {
  platform: string;
  architecture: string;
  dataRoot: string;
  dataRootSource: DataRootSource;
  configPath: string;
  databasePath: string;
  storage: {
    images: string;
    downloads: string;
    vms: string;
    snapshots: string;
    artifacts: string;
    archives: string;
    inbox: string;
    backups: string;
  };
}
