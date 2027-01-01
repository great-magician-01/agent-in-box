import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  ModelDefinition,
  ModelInputModality,
  ModelProviderUpsert,
  ModelProviderView,
  ModelSelectionConfig,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import {
  isModelCredentialCapability,
  type ModelCredentialCapability,
} from "@agent-in-box/protocol";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import {
  normalizeModelSelectionConfig,
  SETTINGS_KEYS,
  SettingsService,
} from "../settings/settings.service";
import { readRouterEnvPin, resolveEffectiveRouterModel } from "./router-model-selection";

export interface ResolvedModel {
  provider: ModelProviderView;
  model: ModelDefinition;
}

/**
 * Model providers are operator-configured endpoints like SSH targets: intranet
 * and Tailscale gateways or local model servers are valid upstreams, while
 * link-local metadata, multicast and reserved destinations stay blocked.
 */
export const MODEL_UPSTREAM_SECURITY = { allowLoopback: true, allowPrivate: true } as const;

@Injectable()
export class ModelProviderService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Optional() private readonly settings?: SettingsService,
  ) {}

  async list(): Promise<ModelProviderView[]> {
    const rows = await this.db
      .selectFrom("model_providers")
      .selectAll()
      .orderBy("created_at", "asc")
      .execute();
    return rows.map(toView);
  }

  async get(id: string): Promise<ModelProviderView> {
    const row = await this.db
      .selectFrom("model_providers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`模型 Provider 不存在：${id}`);
    return toView(row);
  }

  async upsert(id: string, input: ModelProviderUpsert): Promise<ModelProviderView> {
    const providerId = normalizeProviderId(id);
    const baseUrl = normalizeBaseUrl(input?.baseUrl);
    const api = normalizeApi(input?.api);
    const credentialProviderId = normalizeModelCredentialId(input?.credentialProviderId);
    const existing = await this.db
      .selectFrom("model_providers")
      .select("credential_capability")
      .where("id", "=", providerId)
      .executeTakeFirst();
    const credentialCapability = normalizeCredentialCapability(
      input?.credentialCapability,
      existing ? storedCredentialCapability(existing.credential_capability) : "main_only",
    );
    const models = normalizeModels(input?.models);
    const enabled = input?.enabled !== false;
    await this.assertDefaultSelectionsKeepProvider(providerId, enabled, models);
    const now = nowIso();
    await this.db
      .insertInto("model_providers")
      .values({
        id: providerId,
        base_url: baseUrl,
        api,
        credential_provider_id: credentialProviderId,
        credential_capability: credentialCapability,
        models_json: JSON.stringify(models),
        enabled: enabled ? 1 : 0,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict.column("id").doUpdateSet({
          base_url: baseUrl,
          api,
          credential_provider_id: credentialProviderId,
          credential_capability: credentialCapability,
          models_json: JSON.stringify(models),
          enabled: enabled ? 1 : 0,
          updated_at: now,
        }),
      )
      .execute();
    return this.get(providerId);
  }

  async resolve(
    providerId?: string,
    modelId?: string,
    scope: "worker" | "router" = "worker",
  ): Promise<ResolvedModel> {
    const providers = (await this.list()).filter((provider) => provider.enabled);
    let provider = providerId
      ? providers.find((candidate) => candidate.id === providerId)
      : undefined;
    let selectedModel = modelId;
    if (!provider && !providerId) {
      const defaults = await this.settings?.modelSelection();
      const worker = scope === "worker" ? defaults?.worker : null;
      const selection = worker ?? defaults?.router;
      if (!worker) {
        const pin = readRouterEnvPin();
        if (pin.locked) {
          // An unselected Worker (default Pi) and implicit Router resolution
          // follow the exact same effective env-pinned model as Router sessions.
          return resolveEffectiveRouterModel(
            this,
            this.settings ?? { modelSelection: () => this.readModelSelection() },
            process.env,
          );
        }
      }
      if (selection) {
        provider = providers.find((candidate) => candidate.id === selection.providerId);
        if (!provider) {
          throw new PersistenceError(
            "validation_failed",
            `已选择的模型 Provider 不可用或已停用：${selection.providerId}`,
          );
        }
        selectedModel ??= selection.model;
      }
    }
    if (!provider) {
      if (providerId) {
        throw new PersistenceError("validation_failed", `模型 Provider 不可用：${providerId}`);
      }
      provider = providers[0];
    }
    if (!provider) {
      throw new PersistenceError("validation_failed", "尚未配置可用的模型 Provider");
    }
    const model = selectedModel
      ? provider.models.find((candidate) => candidate.id === selectedModel)
      : provider.models[0];
    if (!model) {
      throw new PersistenceError(
        "validation_failed",
        `模型 ${selectedModel ?? ""} 不在 Provider ${provider.id} 的白名单中`,
      );
    }
    return { provider, model };
  }

  async validateSelection(selection: {
    providerId: string;
    model: string;
  }): Promise<ResolvedModel> {
    return this.resolve(selection.providerId, selection.model, "worker");
  }

  /**
   * Deletes a provider that is not referenced by a saved default model. Model
   * selections are checked before touching SQLite; historical request telemetry
   * keeps plain string provider ids and does not block removal.
   */
  async remove(id: string): Promise<{ deleted: true; id: string }> {
    const providerId = normalizeProviderId(id);
    await this.assertProviderNotReferencedByDefaults(providerId, "删除");
    const result = await this.db
      .deleteFrom("model_providers")
      .where("id", "=", providerId)
      .executeTakeFirst();
    if (Number(result.numDeletedRows ?? 0) === 0) {
      throw new NotFoundError(`模型 Provider 不存在：${providerId}`);
    }
    return { deleted: true, id: providerId };
  }

  async delete(id: string): Promise<{ deleted: true; id: string }> {
    return this.remove(id);
  }

  private async assertDefaultSelectionsKeepProvider(
    providerId: string,
    enabled: boolean,
    models: readonly ModelDefinition[],
  ): Promise<void> {
    const references = (await this.protectedDefaultReferences()).filter(
      (ref) => ref.providerId === providerId,
    );
    if (references.length === 0) return;
    const summary = references.map((item) => `${item.label}（${item.model}）`).join("、");
    if (!enabled) {
      throw new PersistenceError(
        "conflict",
        `${summary}仍引用 Provider ${providerId}，不能停用该 Provider；请先切换默认模型`,
      );
    }
    for (const reference of references) {
      if (!models.some((model) => model.id === reference.model)) {
        throw new PersistenceError(
          "conflict",
          `${reference.label}仍引用模型 ${reference.model}，不能从白名单中删除该模型；请先切换默认模型`,
        );
      }
    }
  }

  private async assertProviderNotReferencedByDefaults(
    providerId: string,
    action: string,
  ): Promise<void> {
    const labels = [
      ...new Set(
        (await this.protectedDefaultReferences())
          .filter((ref) => ref.providerId === providerId)
          .map((ref) => ref.label),
      ),
    ];
    if (labels.length > 0) {
      throw new PersistenceError(
        "conflict",
        `该 Provider 仍被 ${labels.join("、")} 引用，不能${action}；请先切换默认模型`,
      );
    }
  }

  private async protectedDefaultReferences(): Promise<
    Array<{ label: string; providerId: string; model: string }>
  > {
    const selection = await this.readModelSelection();
    const refs: Array<{ label: string; providerId: string; model: string }> = [];
    if (selection.worker) {
      refs.push({
        label: "Worker 默认模型",
        providerId: selection.worker.providerId,
        model: selection.worker.model,
      });
    }
    const pin = readRouterEnvPin();
    if (pin.locked) {
      try {
        const resolved = await resolveEffectiveRouterModel(
          this,
          this.settings ?? { modelSelection: () => this.readModelSelection() },
          process.env,
        );
        refs.push({
          label: "环境变量锁定的 Router 默认模型",
          providerId: resolved.provider.id,
          model: resolved.model.id,
        });
      } catch {
        // An unresolvable pin still protects its concrete provider/model pair.
        const fallbackProvider = pin.providerId ?? selection.router?.providerId;
        const fallbackModel =
          pin.modelId ??
          (pin.providerId && pin.providerId === selection.router?.providerId
            ? selection.router?.model
            : undefined);
        if (fallbackProvider && fallbackModel) {
          refs.push({
            label: "环境变量锁定的 Router 默认模型",
            providerId: fallbackProvider,
            model: fallbackModel,
          });
        }
      }
    } else if (selection.router) {
      refs.push({
        label: "Router 默认模型",
        providerId: selection.router.providerId,
        model: selection.router.model,
      });
    }
    return refs;
  }

  private async readModelSelection(): Promise<ModelSelectionConfig> {
    if (this.settings) return this.settings.modelSelection();
    const row = await this.db
      .selectFrom("app_settings")
      .select("value_json")
      .where("key", "=", SETTINGS_KEYS.modelSelection)
      .executeTakeFirst();
    if (!row) return { worker: null, router: null };
    try {
      return normalizeModelSelectionConfig(JSON.parse(row.value_json));
    } catch {
      return { worker: null, router: null };
    }
  }
}

function toView(row: {
  id: string;
  base_url: string;
  api: string;
  credential_provider_id: string;
  credential_capability: string;
  models_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}): ModelProviderView {
  return {
    id: row.id,
    baseUrl: row.base_url,
    api: normalizeApi(row.api),
    credentialProviderId: row.credential_provider_id,
    credentialCapability: storedCredentialCapability(row.credential_capability),
    models: JSON.parse(row.models_json) as ModelDefinition[],
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function storedCredentialCapability(value: unknown): ModelCredentialCapability {
  // Rows created before credential capability was recorded default to main_only.
  return isModelCredentialCapability(value) ? value : "main_only";
}

export function normalizeCredentialCapability(
  value: unknown,
  fallback: ModelCredentialCapability,
): ModelCredentialCapability {
  if (value === undefined) return fallback;
  if (!isModelCredentialCapability(value)) {
    throw new PersistenceError("validation_failed", "Provider 凭据能力无效");
  }
  return value;
}

export function normalizeProviderId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(value)) {
    throw new PersistenceError("validation_failed", "Provider 标识格式无效");
  }
  return value;
}

export function normalizeModelCredentialId(value: unknown): string {
  const id = normalizeProviderId(value);
  if (id.startsWith("bot-")) {
    throw new PersistenceError("validation_failed", "模型不能引用机器人命名空间中的凭据");
  }
  return id;
}

// Both normalizers are shared with the editor's model discovery, which probes
// the same endpoint shape before a provider is saved.
export function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PersistenceError("validation_failed", "Provider baseUrl 不能为空");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PersistenceError("validation_failed", "Provider baseUrl 无效");
  }
  // HTTP is allowed on any host: intranet gateways and local model servers
  // commonly run without TLS, and the operator is the one who typed the URL.
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new PersistenceError(
      "validation_failed",
      "Provider baseUrl 只支持 HTTP 或 HTTPS，且不能包含凭据、查询或锚点",
    );
  }
  return value.replace(/\/$/, "");
}

export function normalizeApi(value: unknown): WorkerModelApi {
  if (value !== "openai-completions" && value !== "anthropic-messages") {
    throw new PersistenceError("validation_failed", "Provider API 类型不受支持");
  }
  return value;
}

export function normalizeModels(value: unknown): ModelDefinition[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new PersistenceError("validation_failed", "模型白名单必须包含 1～50 个模型");
  }
  const seen = new Set<string>();
  return value.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new PersistenceError("validation_failed", "模型定义无效");
    }
    const model = item as Record<string, unknown>;
    if (
      typeof model.id !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model.id) ||
      seen.has(model.id)
    ) {
      throw new PersistenceError("validation_failed", "模型 ID 无效或重复");
    }
    seen.add(model.id);
    if (
      (model.name !== undefined && (typeof model.name !== "string" || model.name.length > 200)) ||
      (model.reasoning !== undefined && typeof model.reasoning !== "boolean")
    ) {
      throw new PersistenceError("validation_failed", "模型名称或 reasoning 配置无效");
    }
    const input = normalizeModelInput(model.input);
    const contextWindow = normalizeModelTokenCount(model.contextWindow, "contextWindow");
    const maxTokens = normalizeModelTokenCount(model.maxTokens, "maxTokens");
    if (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow) {
      throw new PersistenceError("validation_failed", "模型 maxTokens 不能大于 contextWindow");
    }
    return {
      id: model.id,
      ...(typeof model.name === "string" ? { name: model.name } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(input ? { input } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  });
}

function normalizeModelTokenCount(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new PersistenceError("validation_failed", `模型 ${field} 必须是正安全整数`);
  }
  return value;
}

function normalizeModelInput(value: unknown): ModelInputModality[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) {
    throw new PersistenceError("validation_failed", "模型 input 必须包含 text 或 image");
  }
  const allowed = new Set<ModelInputModality>(["text", "image"]);
  const seen = new Set<ModelInputModality>();
  for (const item of value) {
    if (typeof item !== "string" || !allowed.has(item as ModelInputModality)) {
      throw new PersistenceError("validation_failed", "模型 input 只支持 text 和 image");
    }
    seen.add(item as ModelInputModality);
  }
  if (!seen.has("text")) {
    throw new PersistenceError("validation_failed", "模型 input 必须包含 text");
  }
  return [...seen];
}
