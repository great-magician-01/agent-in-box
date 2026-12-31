export declare const MAX_FIRST_LINE_BYTES: number;
export declare const MIN_TIMEOUT_MS: number;
export declare const MAX_TIMEOUT_MS: number;
export declare const DEFAULT_TIMEOUT_MS: number;
export declare const SAFE_ENV_KEY: RegExp;

export declare function posixQuote(value: unknown): string;
export declare function clampTimeoutMs(value: unknown): number;
export declare function parseFirstLine(line: string): {
  command: string;
  cwd: string;
  timeoutMs: number;
  env: Record<string, unknown>;
};
export declare function buildCleanEnv(
  extraEnv?: Record<string, unknown>,
  baseEnv?: Record<string, string | undefined>,
): Record<string, string>;
export declare function isDirectRun(metaUrl: string, argv1?: string): boolean;
