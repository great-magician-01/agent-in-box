// Agent profiles: reusable, enable/disable configuration of a Worker agent
// (engine, model source, credential mode, tool policy, cost tier, memory estimate).

import type { Id, IsoTimestamp } from "./common";

export const AGENT_ENGINE_TYPES = ["pi-rpc", "claude-code", "codex", "dsh"] as const;
export type AgentEngineType = (typeof AGENT_ENGINE_TYPES)[number];

export function isAgentEngineType(value: unknown): value is AgentEngineType {
  return typeof value === "string" && (AGENT_ENGINE_TYPES as readonly string[]).includes(value);
}

export const AGENT_MODEL_SOURCES = ["follow_router", "custom"] as const;
export type AgentModelSource = (typeof AGENT_MODEL_SOURCES)[number];

export function isAgentModelSource(value: unknown): value is AgentModelSource {
  return typeof value === "string" && (AGENT_MODEL_SOURCES as readonly string[]).includes(value);
}

export const AGENT_CREDENTIAL_MODES = ["broker", "direct"] as const;
export type AgentCredentialMode = (typeof AGENT_CREDENTIAL_MODES)[number];

export function isAgentCredentialMode(value: unknown): value is AgentCredentialMode {
  return typeof value === "string" && (AGENT_CREDENTIAL_MODES as readonly string[]).includes(value);
}

export const AGENT_TOOL_POLICIES = ["brokered", "native"] as const;
export type AgentToolPolicy = (typeof AGENT_TOOL_POLICIES)[number];

export function isAgentToolPolicy(value: unknown): value is AgentToolPolicy {
  return typeof value === "string" && (AGENT_TOOL_POLICIES as readonly string[]).includes(value);
}

export const AGENT_COST_TIERS = ["low", "medium", "high"] as const;
export type AgentCostTier = (typeof AGENT_COST_TIERS)[number];

export function isAgentCostTier(value: unknown): value is AgentCostTier {
  return typeof value === "string" && (AGENT_COST_TIERS as readonly string[]).includes(value);
}

/**
 * Reference id of a per-profile sub-key kept in the host credential store
 * under `agent_profile:<ref>`. It is never the secret itself.
 */
export const AGENT_CREDENTIAL_REF_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function isAgentCredentialRef(value: unknown): value is string {
  return typeof value === "string" && AGENT_CREDENTIAL_REF_PATTERN.test(value);
}

/** Built-in profile seeded by migration 027. */
export const AGENT_PROFILE_DEFAULT_ID = "pi-default" as const;

export interface AgentProfileRecord {
  id: Id;
  name: string;
  engineType: AgentEngineType;
  enabled: boolean;
  modelSource: AgentModelSource;
  providerId: string | null;
  modelId: string | null;
  credentialMode: AgentCredentialMode;
  toolPolicy: AgentToolPolicy;
  /**
   * Sub-key this profile hands to a direct (offline) Worker. null means the
   * Worker receives the Provider's main key instead.
   */
  credentialRef: string | null;
  capabilities: string[];
  costTier: AgentCostTier | null;
  /**
   * Estimated memory footprint in bytes. 0 means "not measured", never
   * "uses no memory".
   */
  memoryEstimateBytes: number;
  description: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface AgentProfileCreateRequest {
  name: string;
  engineType: AgentEngineType;
  enabled?: boolean;
  modelSource?: AgentModelSource;
  providerId?: string | null;
  modelId?: string | null;
  credentialMode?: AgentCredentialMode;
  toolPolicy?: AgentToolPolicy;
  credentialRef?: string | null;
  capabilities?: string[];
  costTier?: AgentCostTier | null;
  memoryEstimateBytes?: number;
  description?: string | null;
}

export interface AgentProfileUpdateRequest {
  name?: string;
  engineType?: AgentEngineType;
  enabled?: boolean;
  modelSource?: AgentModelSource;
  providerId?: string | null;
  modelId?: string | null;
  credentialMode?: AgentCredentialMode;
  toolPolicy?: AgentToolPolicy;
  credentialRef?: string | null;
  capabilities?: string[];
  costTier?: AgentCostTier | null;
  memoryEstimateBytes?: number;
  description?: string | null;
}
