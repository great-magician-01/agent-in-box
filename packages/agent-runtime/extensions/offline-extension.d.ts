export interface OfflineExtensionTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>;
}

export interface OfflineExtensionPi {
  registerTool(tool: OfflineExtensionTool): void;
}

export interface LocalSinkConfig {
  baseUrl: string;
  token: string;
  workerId: string;
}

export function localSinkConfigFromEnv(env?: NodeJS.ProcessEnv): LocalSinkConfig | null;

export default function registerOfflineExtension(pi: OfflineExtensionPi): void;
