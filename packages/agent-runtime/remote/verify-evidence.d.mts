export declare const MAX_FILES: number;
export declare const MAX_PROCESSES: number;
export declare const MAX_TOTAL_ITEMS: number;
export declare const MAX_HASH_BYTES: number;
export declare const PROCESS_NAME_PATTERN: RegExp;

export declare function validatePayload(payload: unknown): {
  allowedRoots: string[];
  files: Array<{ id: string; path: string }>;
  processes: Array<{ id: string; name: string }>;
};

export declare function isWithinAllowedRoots(realPath: string, roots: string[]): boolean;

export declare function matchProcessEntries(
  entries: Array<{ pid: number; comm?: string; exe?: string }>,
  names: string[],
): Array<{ name: string; pids: number[] }>;

export declare function scanProcProcesses(
  procRoot?: string,
): Promise<Array<{ pid: number; comm: string; exe: string }>>;

export declare function verifyOneFile(
  item: { id: string; path: string },
  realRoots: string[],
  maxBytes?: number,
): Promise<Record<string, unknown>>;

export declare function isDirectRun(metaUrl: string, argv1?: string): boolean;
