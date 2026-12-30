export declare const WORKSPACE_ENV: {
  readonly url: "AGENT_IN_BOX_WORKSPACE_URL";
  readonly token: "AGENT_IN_BOX_WORKSPACE_TOKEN";
  readonly allowImages: "AGENT_IN_BOX_WORKSPACE_ALLOW_IMAGES";
};

export interface WorkspaceConfig {
  baseUrl: string;
  token: string;
  allowImages: boolean;
}

export declare function workspaceConfigFromEnv(
  env?: Record<string, string | undefined>,
): WorkspaceConfig | null;

export declare function actionIdFor(toolCallId: unknown): string;

export type CallJson = (
  pathname: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

export declare function createBrokerFetch(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}): { callJson: CallJson };

export interface BashOpsOptions {
  onData: (chunk: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

export interface BrokerBashOperations {
  exec(command: string, cwd: string, options: BashOpsOptions): Promise<{ exitCode: number | null }>;
}

export declare function createBashOps(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  toolCallId: string;
  source?: string;
}): BrokerBashOperations;

export interface BrokerReadOperations {
  readFile(p: string): Promise<Buffer>;
  access(p: string): Promise<void>;
  detectImageMimeType(p: string): Promise<string | null>;
}

export declare function createReadOps(options: {
  callJson: CallJson;
  toolCallId?: string;
  allowImages?: boolean;
  hashCache?: Map<string, string>;
}): BrokerReadOperations;

export interface BrokerWriteOperations {
  writeFile(p: string, content: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
}

export declare function createWriteOps(options: {
  callJson: CallJson;
  toolCallId: string;
  operation?: "write" | "edit";
  hashCache?: Map<string, string>;
  lastReadPathRef?: { current?: string };
}): BrokerWriteOperations;

export interface BrokerEditReadOperations {
  readFile(p: string): Promise<Buffer>;
  access(p: string): Promise<void>;
}

export declare function createEditReadOps(options: {
  callJson: CallJson;
  toolCallId: string;
  hashCache?: Map<string, string>;
}): BrokerEditReadOperations;

export declare function createEditOps(options: {
  callJson: CallJson;
  toolCallId: string;
  hashCache?: Map<string, string>;
}): BrokerEditReadOperations & { writeFile(p: string, content: string): Promise<void> };

export declare function createLsOps(options: { callJson: CallJson }): {
  exists(p: string): Promise<boolean>;
  stat(p: string): Promise<{ isDirectory(): boolean }>;
  readdir(p: string): Promise<string[]>;
};

export declare function createFindOps(options: { callJson: CallJson }): {
  exists(p: string): Promise<boolean>;
  glob(
    pattern: string,
    cwd: string,
    options: { ignore: string[]; limit: number },
  ): Promise<string[]>;
};

export declare function formatGrepToolResult(
  payload: {
    outputLines?: string[];
    matchCount?: number;
    limitReached?: boolean;
    linesTruncated?: boolean;
  },
  effectiveLimit: number,
  helpers: {
    truncateHead: (
      content: string,
      options?: { maxLines?: number; maxBytes?: number },
    ) => {
      content: string;
      truncated: boolean;
      [key: string]: unknown;
    };
    formatSize: (bytes: number) => string;
    DEFAULT_MAX_BYTES: number;
  },
): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown> | undefined;
};
