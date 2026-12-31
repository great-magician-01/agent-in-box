export declare const MAX_LOG_BYTES: number;
export declare const RESTART_WINDOW_MS: number;
export declare const MAX_RESTARTS_PER_WINDOW: number;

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
export declare function runSupervisor(config: SupervisorConfig): void;
