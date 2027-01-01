import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  AGENT_PROFILE_DEFAULT_ID,
  isAgentCostTier,
  isAgentCredentialMode,
  isAgentCredentialRef,
  isAgentEngineType,
  isAgentModelSource,
  isAgentToolPolicy,
  type AgentProfileCreateRequest,
  type AgentProfileRecord,
  type AgentProfileUpdateRequest,
} from "@agent-in-box/protocol";
import { ModelProviderService, type ResolvedModel } from "../models/model-provider.service";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { AgentProfileUpdateFields } from "../persistence/repositories/agent-profile-repository";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { nowIso } from "../persistence/time";

const MAX_NAME_LENGTH = 80;
const MAX_CAPABILITIES = 50;
const MAX_CAPABILITY_LENGTH = 64;
const CAPABILITY_PATTERN = /^[a-z][a-z0-9_]*$/;
const MAX_MEMORY_ESTIMATE_BYTES = 64 * 1024 ** 3;
const MAX_DESCRIPTION_LENGTH = 500;

interface AgentProfileFieldsInput {
  name: unknown;
  engineType: unknown;
  enabled: unknown;
  modelSource: unknown;
  providerId: unknown;
  modelId: unknown;
  credentialMode: unknown;
  credentialRef: unknown;
  toolPolicy: unknown;
  capabilities: unknown;
  costTier: unknown;
  memoryEstimateBytes: unknown;
  description: unknown;
}

interface NormalizedAgentProfileFields {
  name: string;
  engine_type: string;
  enabled: number;
  model_source: string;
  provider_id: string | null;
  model_id: string | null;
  credential_mode: string;
  credential_ref: string | null;
  tool_policy: string;
  capabilities_json: string;
  cost_tier: string | null;
  memory_estimate_bytes: number;
  description: string | null;
}

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(`${label}不能为空`);
  }
  return value.trim();
}

function normalizeName(value: unknown): string {
  if (typeof value !== "string") {
    throw validationError("档案名称必须为字符串");
  }
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw validationError(`档案名称必须为 1～${MAX_NAME_LENGTH} 个字符`);
  }
  return name;
}

function normalizeEngineType(value: unknown): string {
  if (!isAgentEngineType(value)) {
    throw validationError("Agent 引擎类型无效");
  }
  return value;
}

function normalizeModelSource(value: unknown): string {
  if (!isAgentModelSource(value)) {
    throw validationError("模型来源无效");
  }
  return value;
}

function normalizeCredentialMode(value: unknown): string {
  if (!isAgentCredentialMode(value)) {
    throw validationError("凭据模式无效");
  }
  return value;
}

function normalizeToolPolicy(value: unknown): string {
  if (!isAgentToolPolicy(value)) {
    throw validationError("工具策略无效");
  }
  return value;
}

function normalizeCredentialRef(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw validationError("档案凭据引用必须是字符串或 null");
  }
  const ref = value.trim();
  if (!ref) return null;
  if (!isAgentCredentialRef(ref)) {
    throw validationError(
      "档案凭据引用无效（须以小写字母或数字开头，只能包含小写字母、数字、下划线和连字符，长度不超过 40）",
    );
  }
  return ref;
}

function normalizeCostTier(value: unknown): string | null {
  if (value === null) return null;
  if (!isAgentCostTier(value)) {
    throw validationError("成本等级无效");
  }
  return value;
}

function normalizeCapabilities(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw validationError("能力标签必须是字符串数组");
  }
  if (value.length > MAX_CAPABILITIES) {
    throw validationError(`能力标签最多 ${MAX_CAPABILITIES} 个`);
  }
  const seen = new Set<string>();
  const capabilities: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length < 1 ||
      item.length > MAX_CAPABILITY_LENGTH ||
      !CAPABILITY_PATTERN.test(item)
    ) {
      throw validationError(
        `能力标签无效：${String(item)}（须以小写字母开头，只能包含小写字母、数字和下划线，长度 1～${MAX_CAPABILITY_LENGTH}）`,
      );
    }
    if (seen.has(item)) continue;
    seen.add(item);
    capabilities.push(item);
  }
  return capabilities;
}

function normalizeMemoryEstimate(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_MEMORY_ESTIMATE_BYTES
  ) {
    throw validationError("内存估算必须是 0～64 GiB 之间的整数字节数（0 表示尚未测量）");
  }
  return value;
}

function normalizeDescription(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw validationError("档案描述必须是字符串或 null");
  }
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw validationError(`档案描述不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符`);
  }
  return description || null;
}

function normalizeModelRef(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw validationError(`${label}必须是字符串或 null`);
  }
  return value.trim() || null;
}

/**
 * Agent profiles are the reusable, enable/disable configuration of a Worker
 * agent: engine, model source, credential mode, tool policy, cost tier and
 * memory estimate. Later batches consume this service to build Workers and
 * route models.
 */
@Injectable()
export class AgentProfileService {
  constructor(
    private readonly profiles: AgentProfileRepository,
    private readonly providers: ModelProviderService,
  ) {}

  list(): Promise<AgentProfileRecord[]> {
    return this.profiles.list();
  }

  async get(id: string): Promise<AgentProfileRecord> {
    return this.requireById(requireId(id, "Agent 档案 ID"));
  }

  async create(input: AgentProfileCreateRequest): Promise<AgentProfileRecord> {
    const record = asRecord(input);
    // Defaults apply only to omitted fields; an explicit null is validated.
    const fields = await this.buildFields(
      {
        name: record.name,
        engineType: record.engineType,
        enabled: record.enabled === undefined ? true : record.enabled,
        modelSource: record.modelSource === undefined ? "follow_router" : record.modelSource,
        providerId: record.providerId === undefined ? null : record.providerId,
        modelId: record.modelId === undefined ? null : record.modelId,
        credentialMode: record.credentialMode === undefined ? "broker" : record.credentialMode,
        credentialRef: record.credentialRef === undefined ? null : record.credentialRef,
        toolPolicy: record.toolPolicy === undefined ? "brokered" : record.toolPolicy,
        capabilities: record.capabilities === undefined ? [] : record.capabilities,
        costTier: record.costTier === undefined ? null : record.costTier,
        memoryEstimateBytes:
          record.memoryEstimateBytes === undefined ? 0 : record.memoryEstimateBytes,
        description: record.description === undefined ? null : record.description,
      },
      null,
    );
    const now = nowIso();
    const id = randomUUID();
    await this.profiles.insert({
      id,
      ...fields,
      memory_estimate_manual: fields.memory_estimate_bytes > 0 ? 1 : 0,
      created_at: now,
      updated_at: now,
    });
    return this.requireById(id);
  }

  async update(id: string, patch: AgentProfileUpdateRequest): Promise<AgentProfileRecord> {
    const profileId = requireId(id, "Agent 档案 ID");
    const existing = await this.requireById(profileId);
    const record = asRecord(patch);
    const fields = await this.buildFields(
      {
        name: record.name !== undefined ? record.name : existing.name,
        engineType: record.engineType !== undefined ? record.engineType : existing.engineType,
        enabled: record.enabled !== undefined ? record.enabled : existing.enabled,
        modelSource: record.modelSource !== undefined ? record.modelSource : existing.modelSource,
        providerId: record.providerId !== undefined ? record.providerId : existing.providerId,
        modelId: record.modelId !== undefined ? record.modelId : existing.modelId,
        credentialMode:
          record.credentialMode !== undefined ? record.credentialMode : existing.credentialMode,
        credentialRef:
          record.credentialRef !== undefined ? record.credentialRef : existing.credentialRef,
        toolPolicy: record.toolPolicy !== undefined ? record.toolPolicy : existing.toolPolicy,
        capabilities:
          record.capabilities !== undefined ? record.capabilities : existing.capabilities,
        costTier: record.costTier !== undefined ? record.costTier : existing.costTier,
        memoryEstimateBytes:
          record.memoryEstimateBytes !== undefined
            ? record.memoryEstimateBytes
            : existing.memoryEstimateBytes,
        description: record.description !== undefined ? record.description : existing.description,
      },
      existing,
    );
    const update: AgentProfileUpdateFields = { ...fields, updated_at: nowIso() };
    // Only an explicit memoryEstimateBytes patch changes provenance. Omitting the
    // field (e.g. editing description) leaves the manual flag and RSS window alone.
    if (record.memoryEstimateBytes !== undefined) {
      update.memory_estimate_manual = fields.memory_estimate_bytes > 0 ? 1 : 0;
      if (fields.memory_estimate_bytes === 0) {
        // Explicit reset to "unmeasured": clear old samples so fresh RSS P95 can backfill.
        update.memory_rss_samples_json = "[]";
      }
    }
    await this.profiles.update(profileId, update);
    return this.requireById(profileId);
  }

  async delete(id: string): Promise<void> {
    const profileId = requireId(id, "Agent 档案 ID");
    const existing = await this.requireById(profileId);
    if (existing.id === AGENT_PROFILE_DEFAULT_ID) {
      throw new PersistenceError("conflict", "内置默认档案不能删除");
    }
    await this.profiles.delete(profileId);
  }

  /**
   * Resolves the model an agent built from this profile should run:
   * follow_router delegates to the Router's model selection, custom resolves
   * the profile's own provider and model.
   */
  async resolveModel(id: string): Promise<ResolvedModel> {
    const profile = await this.get(id);
    if (profile.modelSource === "follow_router") {
      // The standalone Worker preference is an override for bundled Pi only.
      return this.providers.resolve(
        undefined,
        undefined,
        id === AGENT_PROFILE_DEFAULT_ID ? "worker" : "router",
      );
    }
    if (!profile.providerId || !profile.modelId) {
      throw validationError("自定义模型档案缺少 Provider 或模型");
    }
    return this.providers.resolve(profile.providerId, profile.modelId, "worker");
  }

  private async requireById(id: string): Promise<AgentProfileRecord> {
    const profile = await this.profiles.getById(id);
    if (!profile) {
      throw new NotFoundError(`Agent 档案不存在：${id}`);
    }
    return profile;
  }

  /**
   * Validates the full profile shape. Updates pass the merged record so a
   * patch can never leave the stored row in an invalid combination.
   */
  private async buildFields(
    input: AgentProfileFieldsInput,
    existing: AgentProfileRecord | null,
  ): Promise<NormalizedAgentProfileFields> {
    const name = normalizeName(input.name);
    const engineType = normalizeEngineType(input.engineType);
    if (typeof input.enabled !== "boolean") {
      throw validationError("启用状态必须为布尔值");
    }
    const enabled = input.enabled;
    const modelSource = normalizeModelSource(input.modelSource);
    const credentialMode = normalizeCredentialMode(input.credentialMode);
    const credentialRef = normalizeCredentialRef(input.credentialRef);
    const toolPolicy = normalizeToolPolicy(input.toolPolicy);
    const capabilities = normalizeCapabilities(input.capabilities);
    const costTier = normalizeCostTier(input.costTier);
    const memoryEstimateBytes = normalizeMemoryEstimate(input.memoryEstimateBytes);
    const description = normalizeDescription(input.description);

    if (existing?.id === AGENT_PROFILE_DEFAULT_ID) {
      if (!enabled) {
        throw new PersistenceError("conflict", "内置默认档案不能停用");
      }
      if (engineType !== existing.engineType) {
        throw new PersistenceError("conflict", "内置默认档案不能更改引擎类型");
      }
    }

    const owner = await this.profiles.getByName(name);
    if (owner && owner.id !== (existing?.id ?? null)) {
      throw new PersistenceError("conflict", `档案名称已存在：${name}`);
    }

    let providerId: string | null = null;
    let modelId: string | null = null;
    if (modelSource === "custom") {
      providerId = normalizeModelRef(input.providerId, "模型 Provider ID");
      modelId = normalizeModelRef(input.modelId, "模型 ID");
    }
    // A direct (offline) profile pins one gateway: its sub-key is issued by
    // that gateway and must never be sent to another one.
    if (credentialMode === "direct" && (modelSource !== "custom" || !providerId || !modelId)) {
      throw validationError("直连档案必须指定自己的网关与模型");
    }
    if (modelSource === "custom") {
      if (!providerId || !modelId) {
        throw validationError("自定义模型必须同时指定 Provider 和模型");
      }
      // Reuse provider resolution so a disabled provider or a model outside
      // the provider whitelist is rejected before the profile is stored.
      const resolved = await this.providers.resolve(providerId, modelId, "worker");
      if (credentialMode === "direct" && resolved.provider.credentialCapability === "none") {
        throw validationError(
          "无鉴权（credentialCapability=none）网关首版只支持隧道模式，禁止直连档案",
        );
      }
    }

    return {
      name,
      engine_type: engineType,
      enabled: enabled ? 1 : 0,
      model_source: modelSource,
      provider_id: providerId,
      model_id: modelId,
      credential_mode: credentialMode,
      credential_ref: credentialRef,
      tool_policy: toolPolicy,
      capabilities_json: JSON.stringify(capabilities),
      cost_tier: costTier,
      memory_estimate_bytes: memoryEstimateBytes,
      description,
    };
  }
}
