import type {
  ModelConfigurationUpdate,
  ModelConfigurationView,
  ModelDefinition,
  ModelDraftValidationRequest,
  ModelDraftValidationResult,
  ModelInputModality,
  ModelProviderUpsert,
  ModelProviderView,
  ModelSelection,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { normalizeProvider } from "./providerDraft";
import { CUSTOM_PRESET_ID, PROVIDER_PRESETS } from "./provider-presets";

export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

export type { ModelDraftValidationRequest, ModelDraftValidationResult };

export interface ModelConfigurationUpdateWithApply extends ModelConfigurationUpdate {
  applyRouter?: boolean;
}

/** Thin wrappers so components and tests share one validation/config entry point. */
export function validateModelDraft(
  body: ModelDraftValidationRequest,
): Promise<ModelDraftValidationResult> {
  return api.validateModelDraft(body);
}

export function updateModelConfigurationWithApply(
  body: ModelConfigurationUpdateWithApply,
): Promise<ModelConfigurationView> {
  return api.updateModelConfiguration(body);
}

export interface ModelConnectionDraft {
  id: string;
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  credentialCapability: NonNullable<ModelProviderUpsert["credentialCapability"]>;
  models: ModelDefinition[];
  enabled: boolean;
}

export function declaredImageSupport(model: ModelDefinition | undefined): boolean {
  if (!model) return false;
  // Undeclared input defaults to text+image, matching backend policy.
  return (model.input ?? ["text", "image"]).includes("image");
}

export function cloneModels(models: readonly ModelDefinition[]): ModelDefinition[] {
  return models.map((model) => ({
    ...model,
    ...(model.input ? { input: [...model.input] } : {}),
  }));
}

export function preferredPresetModel(models: readonly ModelDefinition[]): string {
  return (models.find((item) => declaredImageSupport(item)) ?? models[0])?.id.trim() ?? "";
}

export function providerIdSlug(raw: string, fallback = "custom"): string {
  let slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[_-]+$/, "");
  if (!slug) slug = fallback;
  if (slug.startsWith("bot-")) slug = `p-${slug}`.slice(0, 40);
  return slug.slice(0, 40);
}

export function suggestBaseProviderId(presetId: string, baseUrl: string): string {
  if (presetId !== CUSTOM_PRESET_ID) {
    const preset = PROVIDER_PRESETS.find((item) => item.id === presetId);
    if (preset) return providerIdSlug(preset.id);
  }
  const value = baseUrl.trim();
  if (URL.canParse(value)) {
    const host = new URL(value).hostname.toLowerCase();
    const parts = host
      .split(".")
      .map((part) => part.replace(/[^a-z0-9_-]/g, ""))
      .filter(Boolean);
    const meaningful = parts.filter(
      (part) => !["www", "api", "com", "net", "org", "cn"].includes(part),
    );
    const first = meaningful[0] ?? parts[0];
    if (first) {
      const base = /^\d+$/.test(first) ? `local-${first}` : first;
      return providerIdSlug(base, "custom");
    }
  }
  return "custom";
}

export function uniqueProviderId(
  baseCandidate: string,
  providers: readonly Pick<ModelProviderView, "id">[],
  excludeId?: string | null,
): string {
  const existing = new Set(
    providers.filter((provider) => provider.id !== excludeId).map((provider) => provider.id),
  );
  const base = providerIdSlug(baseCandidate).slice(0, 36) || "custom";
  if (PROVIDER_ID_PATTERN.test(base) && !existing.has(base)) return base;
  const trimmedBase = (base || "custom").slice(0, 36);
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${trimmedBase}-${suffix}`;
    if (candidate.length <= 40 && !existing.has(candidate)) return candidate;
  }
  return `p-${Date.now().toString(36)}`.slice(0, 40);
}

export function uniqueCredentialSlot(
  baseCandidate: string,
  providers: readonly Pick<ModelProviderView, "credentialProviderId">[],
): string {
  const existing = new Set(providers.map((provider) => provider.credentialProviderId));
  const base = providerIdSlug(baseCandidate).slice(0, 32);
  for (let suffix = 0; suffix < 10_000; suffix += 1) {
    const randomPart =
      suffix === 0 ? randomToken() : `${suffix.toString(36)}${randomToken().slice(0, 4)}`;
    const candidate = `${base}-${randomPart}`.slice(0, 40);
    if (
      PROVIDER_ID_PATTERN.test(candidate) &&
      !candidate.startsWith("bot-") &&
      !existing.has(candidate)
    ) {
      return candidate;
    }
  }
  return `p-${Date.now().toString(36)}`.slice(0, 40);
}

function randomToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  }
  return Math.random().toString(36).slice(2, 14);
}

export function providerViewToUpsert(provider: ModelProviderView): ModelProviderUpsert {
  return {
    baseUrl: provider.baseUrl,
    api: provider.api,
    credentialProviderId: provider.credentialProviderId,
    credentialCapability: provider.credentialCapability,
    models: cloneModels(provider.models),
    enabled: provider.enabled,
  };
}

export interface ConnectionDraftInput {
  id: string;
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  credentialCapability: NonNullable<ModelProviderUpsert["credentialCapability"]>;
  enabled: boolean;
  models: readonly ModelDefinition[];
  model: string;
  manualImage: boolean;
  presetId: string;
  workspaceId?: string;
  idEdited: boolean;
  credentialEdited: boolean;
}

export function buildNormalizedConnection(input: ConnectionDraftInput): {
  id: string;
  model: string;
  body: ModelProviderUpsert;
  declaredImage: boolean;
} {
  const model = input.model.trim();
  if (!model) throw new Error("请填写或选择模型 ID");
  if (!MODEL_ID_PATTERN.test(model)) {
    throw new Error("模型 ID 格式不正确：需以字母或数字开头，可包含 . _ : / -，最长 200 字符");
  }
  let baseUrlInput = input.baseUrl.trim();
  if (baseUrlInput.includes("{WorkspaceId}") && input.workspaceId?.trim()) {
    baseUrlInput = baseUrlInput.replace("{WorkspaceId}", input.workspaceId.trim());
  }
  if (baseUrlInput.includes("{WorkspaceId}")) {
    throw new Error("请输入阿里云百炼业务空间 ID");
  }

  const models = mergeTargetModel(input.models, model, input.manualImage, input.presetId);
  const existingInList = input.models.find((item) => item.id.trim() === model);
  const targetDefinition = models.find((item) => item.id === model) ?? existingInList;
  const credentialProviderId = input.credentialProviderId.trim() || input.id.trim();
  const body = normalizeProvider({
    id: input.id.trim(),
    baseUrl: baseUrlInput,
    api: input.api,
    credentialProviderId,
    credentialCapability: input.credentialCapability,
    enabled: input.enabled,
    models,
  });
  return {
    id: input.id.trim(),
    model,
    body,
    declaredImage: declaredImageSupport(
      targetDefinition ?? body.models.find((item) => item.id === model),
    ),
  };
}

function mergeTargetModel(
  sourceModels: readonly ModelDefinition[],
  targetId: string,
  manualImage: boolean,
  presetId: string,
): ModelDefinition[] {
  const nonEmpty = sourceModels.filter((item) => item.id.trim() !== "");
  const existingIndex = nonEmpty.findIndex((item) => item.id.trim() === targetId);
  if (existingIndex >= 0) {
    return nonEmpty.map((item, index) =>
      index === existingIndex ? { ...item, id: targetId } : { ...item, id: item.id.trim() },
    );
  }
  if (nonEmpty.length >= 50) {
    throw new Error("模型列表已满（50 个），请在高级设置的模型列表中移除不用的模型");
  }
  const preset =
    presetId !== CUSTOM_PRESET_ID ? PROVIDER_PRESETS.find((p) => p.id === presetId) : null;
  // Hand-typed or newly discovered models default to text-only unless the user
  // explicitly declares image input. Preset templates already contribute their
  // declared model entries above.
  const inputModalities: ModelInputModality[] = manualImage ? ["text", "image"] : ["text"];
  const entry: ModelDefinition = { id: targetId, input: inputModalities };
  if (!preset && nonEmpty.length === 0) return [entry];
  return [...nonEmpty, entry];
}

export function effectiveModelSelection(
  providerId: string,
  model: string,
  providers: readonly ModelProviderView[],
): ModelSelection | null {
  if (!providerId || !model) return null;
  const provider = providers.find((candidate) => candidate.id === providerId && candidate.enabled);
  if (!provider?.models.some((candidate) => candidate.id === model)) return null;
  return { providerId, model };
}

export function suggestedSelection(
  providers: readonly ModelProviderView[],
  prefer?: ModelSelection | null,
): ModelSelection | null {
  if (prefer) {
    const valid = effectiveModelSelection(prefer.providerId, prefer.model, providers);
    if (valid) return valid;
  }
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const imageModel = provider.models.find((model) => declaredImageSupport(model) && model.id);
    if (imageModel) return { providerId: provider.id, model: imageModel.id };
  }
  for (const provider of providers) {
    if (provider.enabled && provider.models[0]?.id) {
      return { providerId: provider.id, model: provider.models[0].id };
    }
  }
  return null;
}

export interface ConnectionCapabilityFlags {
  supportsImage: boolean;
  toolsVerified?: boolean | undefined;
  imageVerified?: boolean | undefined;
}

export function capabilitySummaryLines(flags: ConnectionCapabilityFlags): {
  tools: string;
  image: string;
  toolsTone: "ok" | "warn" | "muted";
  imageTone: "ok" | "warn" | "muted";
} {
  const tools =
    flags.toolsVerified === true
      ? "工具调用：实测通过"
      : flags.toolsVerified === false
        ? "工具调用：实测未通过"
        : "工具调用：未实测";
  const toolsTone =
    flags.toolsVerified === true ? "ok" : flags.toolsVerified === false ? "warn" : "muted";

  let image: string;
  let imageTone: "ok" | "warn" | "muted";
  if (flags.imageVerified === true) {
    image = "图片输入：实测通过";
    imageTone = "ok";
  } else if (flags.imageVerified === false) {
    image = "图片输入：实测未通过";
    imageTone = "warn";
  } else if (flags.supportsImage) {
    image = "图片输入：已声明支持（未实测）";
    imageTone = "muted";
  } else {
    image = "图片输入：未声明（按纯文本模型处理）";
    imageTone = "muted";
  }
  return { tools, image, toolsTone, imageTone };
}
