export declare const MAX_LOG_BYTES: number;
export declare const RESTART_WINDOW_MS: number;
export declare const MAX_RESTARTS_PER_WINDOW: number;
export declare const MAX_PROC_CHILDREN: number;

export interface SupervisorConfig {
  versionDir: string;
  nodePath: string;
  workerMainPath: string;
  piScriptPath: string;
  tokenFile: string;
  sessionRoot: string;
  port: number;
  bundleSha256: string;
  statusPath: string;
  logPath: string;
  host: "127.0.0.1";
  piVersion?: string;
  claudeBinary?: string;
  claudeVersion?: string;
  browserBinary?: string;
}

export declare function validateConfig(raw: unknown): SupervisorConfig;
export declare function buildWorkerEnv(
  config: SupervisorConfig,
  baseEnv?: Record<string, string | undefined>,
): Record<string, string>;
export declare function rotateLogIfNeeded(logPath: string, maxBytes?: number): boolean;
export declare function pruneRestartTimes(
  times: number[],
  now: number,
  windowMs?: number,
): number[];
export declare function restartDelayMs(restartIndex: number): number;
export declare function nextRestartPlan(
  history: number[],
  now: number,
  options?: { windowMs?: number; maxRestarts?: number },
): { allowed: boolean; history: number[]; delayMs: number };
export declare function writeStatusAtomic(
  statusPath: string,
  status: Record<string, unknown>,
): void;
export declare function readTokenFile(tokenFile: string): string;
export declare function isDirectRun(metaUrl: string, argv1?: string): boolean;

export interface SupervisorHostMemory {
  totalBytes: number;
  availableBytes: number;
}

export interface SupervisorResourceTelemetry {
  memory: SupervisorHostMemory | null;
  workerRssBytes: number | null;
}

export interface SupervisorStatus {
  supervisorPid: number;
  workerPid: number | null;
  port: number;
  bundleSha256: string;
  versionDir: string;
  state: string;
  startedAt: string;
  restartCount: number;
  lastExitCode: number | null;
  lastError: string | null;
  memory: SupervisorHostMemory | null;
  workerRssBytes: number | null;
}

export declare function parseHostMemInfo(content: string): SupervisorHostMemory | null;
export declare function readHostMemory(options?: {
  meminfoPath?: string;
}): SupervisorHostMemory | null;
export declare function readWorkerRssBytes(
  pid: number,
  options?: { procRoot?: string },
): number | null;
export declare function collectResourceTelemetry(
  workerPid: number | null,
  options?: {
    readMemory?: () => SupervisorHostMemory | null;
    readWorkerRssBytes?: (pid: number) => number | null;
  },
): SupervisorResourceTelemetry;
export declare function createSupervisorStatus(
  config: SupervisorConfig,
  options?: { supervisorPid?: number; startedAt?: string },
): SupervisorStatus;
export declare function runSupervisor(config: SupervisorConfig): void;
