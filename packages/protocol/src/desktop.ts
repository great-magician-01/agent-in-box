// Desktop shell bridge, preferences, updates and credentials.

import type { Id, IsoTimestamp } from "./common";
import type { HealthResponse } from "./api";

export type CloseBehavior = "keep_running" | "quit";

export type ControlPlaneState =
  "starting" | "running" | "external" | "stopping" | "stopped" | "failed";

export interface ControlPlaneStatus {
  state: ControlPlaneState;
  pid: number | null;
  port: number;
  health: HealthResponse | null;
  message: string | null;
  lastExitCode: number | null;
  restarts: number;
}

export type DesktopUpdateState =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface DesktopUpdateRollbackView {
  version: string;
  installerPath: string;
  databaseBackupPath: string | null;
  createdAt: IsoTimestamp;
}

export interface DesktopUpdateStatus {
  state: DesktopUpdateState;
  currentVersion: string;
  availableVersion: string | null;
  notes: string | null;
  downloadProgress: number | null;
  error: string | null;
  readyToInstall: boolean;
  rollbackAvailable: DesktopUpdateRollbackView | null;
  checkedAt: IsoTimestamp | null;
}

export interface DesktopPreferences {
  closeBehavior: CloseBehavior;
  launchAtLogin: boolean;
  notificationsEnabled: boolean;
  /** Check for updates after startup and then periodically. */
  autoUpdateCheck: boolean;
  /** Download a found update in the background; installing still asks the user. */
  autoUpdateDownload: boolean;
  updateFeedUrl: string | null;
}

export interface DesktopPreferencesPatch {
  closeBehavior?: CloseBehavior;
  launchAtLogin?: boolean;
  notificationsEnabled?: boolean;
  autoUpdateCheck?: boolean;
  autoUpdateDownload?: boolean;
  updateFeedUrl?: string | null;
}

export interface DesktopNotificationRequest {
  notificationId: Id;
  title: string;
  body: string;
}

export interface DesktopAppStatus {
  controlPlane: ControlPlaneStatus;
  closeBehavior: CloseBehavior;
  preferences: DesktopPreferences;
  update: DesktopUpdateStatus;
  /** The feed actually in use, including the packaged default when no override is set. */
  updateFeedUrl: string | null;
  configDirectory: string;
  logDirectory: string;
  version: string;
  platform: string;
  arch: string;
}

export type DesktopVmRuntimeState = "unavailable" | "stopped" | "starting" | "running" | "error";
export type QemuToolchainState = "missing" | "managed" | "custom" | "system" | "invalid";

export interface QemuToolchainStatus {
  state: QemuToolchainState;
  path: string | null;
  version: string | null;
  message: string | null;
  managedRoot: string | null;
}

export interface VmRuntimeStatus {
  state: DesktopVmRuntimeState;
  pid: number | null;
  message: string | null;
  lastError: string | null;
  qemu: QemuToolchainStatus;
}

export type CredentialKind = "model" | "bot" | "agent_profile";

export interface DesktopCredentialProvider {
  kind: CredentialKind;
  providerId: string;
  updatedAt: IsoTimestamp;
}

export interface DesktopCredentialStatus {
  secureStorageAvailable: boolean;
  storageBackend: string | null;
  message: string | null;
  providers: DesktopCredentialProvider[];
}

export interface CredentialSaveRequest {
  kind: CredentialKind;
  providerId: string;
  secret: string;
}

/**
 * The only API the sandboxed renderer receives. Every method maps to one
 * whitelisted IPC handler; there is no generic invoke or Node access.
 */
export interface DesktopBridge {
  platform: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
  app: {
    status(): Promise<DesktopAppStatus>;
    onStatus(listener: (status: DesktopAppStatus) => void): () => void;
    restartControlPlane(): Promise<DesktopAppStatus>;
    startControlPlane(): Promise<DesktopAppStatus>;
    stopControlPlane(): Promise<DesktopAppStatus>;
    onNavigate(listener: (view: string) => void): () => void;
    quit(): Promise<void>;
    openLogs(): Promise<void>;
  };
  vm: {
    status(): Promise<VmRuntimeStatus>;
    installQemu(): Promise<VmRuntimeStatus>;
    setQemuPath(path: string | null): Promise<VmRuntimeStatus>;
    restartSupervisor(): Promise<VmRuntimeStatus>;
  };
  dialog: {
    chooseDirectory(input?: { title?: string; defaultPath?: string }): Promise<string | null>;
    /** Native picker for a project's host-local materials/deliverables folder. */
    chooseProjectDirectory?(): Promise<string | null>;
    /** Opens a host-local project folder in the system file manager; rejects on failure. */
    openProjectDirectory?(path: string): Promise<void>;
  };
  config: {
    getPreferences(): Promise<DesktopPreferences>;
    setPreferences(patch: DesktopPreferencesPatch): Promise<DesktopPreferences>;
  };
  updates: {
    status(): Promise<DesktopUpdateStatus>;
    check(): Promise<DesktopUpdateStatus>;
    download(): Promise<DesktopUpdateStatus>;
    install(): Promise<void>;
    rollback(): Promise<void>;
  };
  notifications: {
    show(request: DesktopNotificationRequest): Promise<boolean>;
    onClick(listener: (notificationId: Id) => void): () => void;
  };
  credentials: {
    status(): Promise<DesktopCredentialStatus>;
    save(request: CredentialSaveRequest): Promise<DesktopCredentialStatus>;
    remove(kind: CredentialKind, providerId: string): Promise<DesktopCredentialStatus>;
  };
  /**
   * Optional so renderers can run against an older shell that lacks the
   * handler: the native title bar then keeps following the OS theme.
   */
  theme?: {
    /** Tell the shell which theme the renderer shows so native chrome follows it. */
    set(source: "light" | "dark" | "system"): Promise<void>;
  };
  log(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}
