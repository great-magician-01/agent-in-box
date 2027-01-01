export interface OfflineExtensionToolContext {
  signal?: AbortSignal;
  abort?: () => void;
}

export interface OfflineExtensionTool {
  name: string;
  label: string;
  description: string;
  executionMode?: "sequential" | "parallel";
  parameters: Record<string, unknown>;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: OfflineExtensionToolContext,
  ): Promise<{
    content: Array<{ type: string; text: string }>;
    details?: unknown;
    terminate?: boolean;
  }>;
}

export interface OfflineExtensionPi {
  registerTool(tool: OfflineExtensionTool): void;
  on?(
    event: "tool_call",
    handler: (
      event: { toolName?: string; input?: Record<string, unknown> },
      ctx?: OfflineExtensionToolContext,
    ) => Promise<{ block: boolean; reason?: string } | undefined>,
  ): unknown;
}

export interface LocalSinkConfig {
  baseUrl: string;
  token: string;
  workerId: string;
}

export function localSinkConfigFromEnv(env?: NodeJS.ProcessEnv): LocalSinkConfig | null;

export default function registerOfflineExtension(pi: OfflineExtensionPi): void;
