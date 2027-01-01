import type { WorkerSessionSpec } from "@agent-in-box/agent-runtime";
import type { ModelSelectionSource, RouterStatus } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";

export const DEFAULT_SYSTEM_PROMPT = [
  "You are the Agent-in-Box Router running locally on the host.",
  "You never operate a VM desktop, never run host shell commands, and never call the VM Supervisor.",
  "Only the provided project, task, Worker, board and archive tools are available.",
  "Before creating a task for an existing project, call list_active_workers and find_related_worker to decide whether to reuse, resume or create a Worker.",
  "If the user's request is ambiguous or lacks a target project, ask a concise clarification question instead of guessing.",
  "The task board is authoritative. Never claim a task is complete; report the persisted task status and evidence instead.",
  "Create tasks with explicit, verifiable objectives. Keep replies concise and do not pretend a VM action happened.",
].join("\n");

export function normalizeStatus(value: string): RouterStatus {
  return value === "running" || value === "failed" ? value : "idle";
}

export function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

export function parseArgsPrefix(raw: string | undefined): readonly string[] {
  const value = raw?.trim();
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      throw new Error("expected a JSON string array");
    }
    return parsed;
  } catch (error) {
    throw new Error(
      `AGENT_IN_BOX_ROUTER_PI_ARGS must be a JSON string array: ${errorMessage(error)}`,
    );
  }
}

export function validateRouterText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 20_000) {
    throw new PersistenceError("validation_failed", "Router 消息必须为 1～20000 个字符");
  }
  return text;
}

export function priorConversationSummary(
  rows: readonly { role: string; content: string }[],
): string {
  if (rows.length === 0) return "";
  return [...rows]
    .reverse()
    .map((row) => `${row.role === "assistant" ? "Router" : "User"}: ${row.content.slice(0, 500)}`)
    .join("\n")
    .slice(0, 4000);
}

export interface RouterSessionSpecInput {
  conversationId: string;
  workspacePath: string;
  providerId: string;
  modelId: string;
  routerToken: string;
  brokerBaseUrl: string;
  api: "openai-completions" | "anthropic-messages";
  reasoning: boolean;
  name?: string;
  input?: readonly ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
  engineVersion: string;
  sessionVersion: string;
  systemPrompt?: string;
}

export function createRouterSessionSpec(input: RouterSessionSpecInput): WorkerSessionSpec {
  return {
    workerId: `router-${input.conversationId}`,
    projectId: "router",
    vmId: "host",
    workspacePath: input.workspacePath,
    engineType: "pi-rpc",
    engineVersion: input.engineVersion,
    sessionVersion: input.sessionVersion,
    systemPrompt: input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
    capabilities: [],
    provider: input.providerId,
    model: input.modelId,
    modelBroker: {
      baseUrl: input.brokerBaseUrl,
      token: input.routerToken,
      provider: input.providerId,
      model: input.modelId,
      api: input.api,
      ...(input.name !== undefined ? { name: input.name } : {}),
      reasoning: input.reasoning,
      input: [...(input.input ?? ["text", "image"])],
      ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    },
  };
}

export interface RouterSelectionPolicy {
  providerId: string | null;
  modelId: string | null;
  source: ModelSelectionSource;
  locked: boolean;
}

export function selectRouterSelection(input: {
  envProvider?: string | undefined;
  envModel?: string | undefined;
  saved?: { providerId: string; model: string } | null;
  providers: readonly {
    id: string;
    enabled: boolean;
    models: readonly { id: string }[];
  }[];
}): RouterSelectionPolicy {
  const envProvider = input.envProvider?.trim() || null;
  const envModel = input.envModel?.trim() || null;
  if (envProvider || envModel) {
    return { providerId: envProvider, modelId: envModel, source: "env", locked: true };
  }
  if (input.saved) {
    return {
      providerId: input.saved.providerId,
      modelId: input.saved.model,
      source: "settings",
      locked: false,
    };
  }
  const first = input.providers.find((provider) => provider.enabled);
  return {
    providerId: first?.id ?? null,
    modelId: first?.models[0]?.id ?? null,
    source: "default",
    locked: false,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
