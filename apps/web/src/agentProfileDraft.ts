import type {
  AgentCostTier,
  AgentCredentialMode,
  AgentEngineType,
  AgentModelSource,
  AgentProfileCreateRequest,
  AgentProfileRecord,
  AgentToolPolicy,
  ModelCredentialCapability,
} from "@agent-in-box/protocol";
import { isAgentCredentialRef } from "@agent-in-box/protocol";

/** Mirrors AGENT_PROFILE_DEFAULT_ID from the protocol contract. */
export const AGENT_PROFILE_DEFAULT_ID = "pi-default";

export interface AgentProfileDraft {
  name: string;
  engineType: AgentEngineType;
  modelSource: AgentModelSource;
  providerId: string;
  modelId: string;
  credentialMode: AgentCredentialMode;
  credentialRef: string;
  toolPolicy: AgentToolPolicy;
  costTier: "" | AgentCostTier;
  memoryMiB: string;
  capabilities: string;
  description: string;
  enabled: boolean;
}

export const AGENT_ENGINE_LABELS: Record<AgentEngineType, string> = {
  "pi-rpc": "Pi RPC",
  "claude-code": "Claude Code",
  codex: "Codex",
  dsh: "DSH",
};

export const AGENT_MODEL_SOURCE_LABELS: Record<AgentModelSource, string> = {
  follow_router: "跟随 Router",
  custom: "自定义网关",
};

export const AGENT_CREDENTIAL_MODE_LABELS: Record<AgentCredentialMode, string> = {
  broker: "控制平面代理凭据",
  direct: "Worker 直接使用凭据",
};

export const AGENT_TOOL_POLICY_LABELS: Record<AgentToolPolicy, string> = {
  brokered: "代理工具调用",
  native: "使用引擎原生工具",
};

export const AGENT_COST_TIER_LABELS: Record<AgentCostTier, string> = {
  low: "低",
  medium: "中",
  high: "高",
};

const BYTES_PER_MIB = 1024 * 1024;
const MAX_MEMORY_ESTIMATE_BYTES = 64 * 1024 ** 3;
const MAX_NAME_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_CAPABILITIES = 50;
const MAX_CAPABILITY_LENGTH = 64;
const CAPABILITY_PATTERN = /^[a-z][a-z0-9_]*$/;

/** Shown when a direct profile's sub-key reference fails isAgentCredentialRef. */
export const AGENT_CREDENTIAL_REF_ERROR =
  "子密钥引用 ID 须以小写字母或数字开头，只包含小写字母、数字、下划线和短横线，最长 40 个字符";

/** Direct profiles must target their own gateway and model so the sub-key can never leak elsewhere. */
export const AGENT_DIRECT_MODEL_ERROR = "直连档案必须选择自己的网关与模型";

/** Unauthenticated gateways only support tunnel mode in v1; direct profiles must never hand out keys. */
export const AGENT_DIRECT_NONE_CREDENTIAL_ERROR =
  "无鉴权（credentialCapability=none）网关首版只支持隧道模式，禁止保存直连档案，也不会读取或交出任何密钥；请改用隧道（控制平面代理凭据）";

/** Suggests a fresh sub-key reference id; the value is a lookup key, never a secret. */
export function suggestAgentCredentialRef(): string {
  const bytes = new Uint8Array(4);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `subkey-${hex}`;
}

export function isBuiltinAgentProfile(profile: Pick<AgentProfileRecord, "id">): boolean {
  return profile.id === AGENT_PROFILE_DEFAULT_ID;
}

export function bytesToMiBText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  return String(Number((bytes / BYTES_PER_MIB).toFixed(2)));
}

export function parseMemoryMiB(raw: string): { bytes: number; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { bytes: 0, error: null };
  const mib = Number(trimmed);
  if (!Number.isFinite(mib) || mib < 0) {
    return { bytes: 0, error: "内存估算必须是非负数字（单位 MiB），留空或 0 表示未测量" };
  }
  const bytes = Math.round(mib * BYTES_PER_MIB);
  if (bytes > MAX_MEMORY_ESTIMATE_BYTES) {
    return { bytes: 0, error: "内存估算不能超过 64 GiB" };
  }
  return { bytes, error: null };
}

export function parseCapabilitiesText(raw: string): {
  capabilities: string[];
  error: string | null;
} {
  const items = raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const capabilities: string[] = [];
  for (const item of items) {
    if (!CAPABILITY_PATTERN.test(item) || item.length > MAX_CAPABILITY_LENGTH) {
      return {
        capabilities: [],
        error: `能力标签无效：${item}（须以小写字母开头，只能包含小写字母、数字和下划线）`,
      };
    }
    if (!seen.has(item)) {
      seen.add(item);
      capabilities.push(item);
    }
  }
  if (capabilities.length > MAX_CAPABILITIES) {
    return { capabilities: [], error: `能力标签最多 ${MAX_CAPABILITIES} 个` };
  }
  return { capabilities, error: null };
}

export function emptyAgentProfileDraft(): AgentProfileDraft {
  return {
    name: "",
    engineType: "pi-rpc",
    modelSource: "follow_router",
    providerId: "",
    modelId: "",
    credentialMode: "broker",
    credentialRef: "",
    toolPolicy: "brokered",
    costTier: "",
    memoryMiB: "",
    capabilities: "",
    description: "",
    enabled: true,
  };
}

export function agentProfileDraftFromRecord(record: AgentProfileRecord): AgentProfileDraft {
  return {
    name: record.name,
    engineType: record.engineType,
    modelSource: record.modelSource,
    providerId: record.providerId ?? "",
    modelId: record.modelId ?? "",
    credentialMode: record.credentialMode,
    credentialRef: record.credentialRef ?? "",
    toolPolicy: record.toolPolicy,
    costTier: record.costTier ?? "",
    memoryMiB: bytesToMiBText(record.memoryEstimateBytes),
    capabilities: record.capabilities.join(", "),
    description: record.description ?? "",
    enabled: record.enabled,
  };
}

export function validateAgentProfileDraft(
  draft: AgentProfileDraft,
  providerCredentialCapability?: ModelCredentialCapability | null,
): string | null {
  const name = draft.name.trim();
  if (!name) return "请填写档案名称";
  if (name.length > MAX_NAME_LENGTH) return `档案名称不能超过 ${MAX_NAME_LENGTH} 个字符`;
  if (draft.credentialMode === "direct") {
    if (draft.modelSource !== "custom" || !draft.providerId.trim() || !draft.modelId.trim()) {
      return AGENT_DIRECT_MODEL_ERROR;
    }
    if (providerCredentialCapability === "none") {
      return AGENT_DIRECT_NONE_CREDENTIAL_ERROR;
    }
  }
  if (draft.modelSource === "custom") {
    if (!draft.providerId.trim() || !draft.modelId.trim()) {
      return "自定义模型必须同时选择 Provider 和模型";
    }
  }
  if (draft.credentialMode === "direct") {
    const credentialRef = draft.credentialRef.trim();
    if (credentialRef && !isAgentCredentialRef(credentialRef)) {
      return AGENT_CREDENTIAL_REF_ERROR;
    }
  }
  const capabilities = parseCapabilitiesText(draft.capabilities);
  if (capabilities.error) return capabilities.error;
  const memory = parseMemoryMiB(draft.memoryMiB);
  if (memory.error) return memory.error;
  if (draft.description.trim().length > MAX_DESCRIPTION_LENGTH) {
    return `档案描述不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符`;
  }
  return null;
}

/** Full payload for create and update; the server merges partial patches. */
export function buildAgentProfilePayload(draft: AgentProfileDraft): AgentProfileCreateRequest {
  const custom = draft.modelSource === "custom";
  return {
    name: draft.name.trim(),
    engineType: draft.engineType,
    enabled: draft.enabled,
    modelSource: draft.modelSource,
    providerId: custom ? draft.providerId.trim() || null : null,
    modelId: custom ? draft.modelId.trim() || null : null,
    credentialMode: draft.credentialMode,
    credentialRef: draft.credentialMode === "direct" ? draft.credentialRef.trim() || null : null,
    toolPolicy: draft.toolPolicy,
    capabilities: parseCapabilitiesText(draft.capabilities).capabilities,
    costTier: draft.costTier === "" ? null : draft.costTier,
    memoryEstimateBytes: parseMemoryMiB(draft.memoryMiB).bytes,
    description: draft.description.trim() || null,
  };
}

export function agentModelSourceSummary(
  profile: Pick<AgentProfileRecord, "modelSource" | "providerId" | "modelId">,
): string {
  if (profile.modelSource === "follow_router") {
    return AGENT_MODEL_SOURCE_LABELS.follow_router;
  }
  const provider = profile.providerId ?? "未指定 Provider";
  const model = profile.modelId ?? "未指定模型";
  return `${AGENT_MODEL_SOURCE_LABELS.custom} · ${provider} / ${model}`;
}
