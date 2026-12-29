// Local-first diagnostics report.

import type { IsoTimestamp } from "./common";
// Type-only, so the barrel stays the single source of the version literal.
import type { ProtocolVersion } from "./index";
import type { ResourcePolicy, SecuritySettings, WorkerLifecyclePolicy } from "./host";
import type { DataRootSource } from "./settings";

/* Phase 12: local-first diagnostics. The report never leaves the machine. */

export type DiagnosticsCheckStatus = "ok" | "warning" | "error";

export interface DiagnosticsCheck {
  name: string;
  status: DiagnosticsCheckStatus;
  detail: string;
}

export interface DiagnosticsLogFile {
  name: string;
  bytes: number;
  truncated: boolean;
}

export interface DiagnosticsMigrationBackup {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  createdAt: IsoTimestamp;
}

/** SQLite file layout, so a growing database can be told apart from a reclaimable one. */
export interface DiagnosticsDatabaseSpace {
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  /** Bytes an incremental vacuum can still return to the operating system. */
  reclaimableBytes: number;
  autoVacuum: "none" | "full" | "incremental";
}

/** Rows deleted and pages reclaimed by the last retention pass. */
export interface DiagnosticsRetentionRun {
  processedEvents: number;
  idempotencyKeys: number;
  workerInputs: number;
  resumeContexts: number;
  conversationMessages: number;
  routerMessages: number;
  routerToolCalls: number;
  botOutbound: number;
  botTurns: number;
  reclaimedPages: number;
  walTruncated: boolean;
}

export interface DiagnosticsRetention {
  /** Windows in force, in days. conversationDays 0 keeps chat forever. */
  historyDays: number;
  conversationDays: number;
  dedupDays: number;
  idempotencyDays: number;
  botDays: number;
  /** True when stored retention settings are corrupt; pruning skips chat. */
  corrupted: boolean;
  lastRunAt: IsoTimestamp | null;
  lastRun: DiagnosticsRetentionRun | null;
}

/** Runtime health of one periodic background task. */
export interface DiagnosticsScheduledTask {
  name: string;
  intervalMs: number;
  active: boolean;
  runs: number;
  failures: number;
  skipped: number;
  lastStartedAt: IsoTimestamp | null;
  lastFinishedAt: IsoTimestamp | null;
  lastDurationMs: number | null;
  maxDurationMs: number | null;
  lastError: string | null;
}

export interface DiagnosticsReport {
  generatedAt: IsoTimestamp;
  warning: string;
  product: {
    version: string;
    protocolVersion: ProtocolVersion;
    nodeVersion: string;
    pid: number;
    uptimeSeconds: number;
  };
  runtime: {
    platform: string;
    architecture: string;
    release: string;
    hostname: string;
    dataRoot: string;
    dataRootSource: DataRootSource;
    configPath: string;
    databasePath: string;
    logsPath: string;
    loopbackOnly: boolean;
  };
  database: {
    sizeBytes: number;
    walBytes: number;
    shmBytes: number;
    appliedMigrations: string[];
    pendingMigrations: string[];
    quickCheck: string;
    tableCounts: Record<string, number>;
    migrationBackups: DiagnosticsMigrationBackup[];
    space: DiagnosticsDatabaseSpace;
    retention: DiagnosticsRetention;
  };
  storage: {
    freeBytes: number;
    totalBytes: number;
  };
  state: {
    tasksByStatus: Record<string, number>;
    vmsByPower: Record<string, number>;
    workersByStatus: Record<string, number>;
    imagesByStatus: Record<string, number>;
    pendingOutbox: number;
    unreadNotifications: number;
  };
  scheduler: DiagnosticsScheduledTask[];
  settings: {
    resourcePolicy: ResourcePolicy;
    security: SecuritySettings;
    workerLifecycle: WorkerLifecyclePolicy;
    preferredModelProvider: string | null;
    credentialsConfigured: boolean;
  };
  logs: {
    files: DiagnosticsLogFile[];
    content: string;
    truncated: boolean;
  };
  checks: DiagnosticsCheck[];
}
