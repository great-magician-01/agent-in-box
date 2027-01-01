import { PersistenceError } from "../persistence/errors";
import type { ModelProviderService, ResolvedModel } from "./model-provider.service";

export interface RouterEnvPin {
  providerId: string | null;
  modelId: string | null;
  locked: boolean;
}

/** Reads trimmed router env pins; either variable alone locks the Router model. */
export function readRouterEnvPin(env: NodeJS.ProcessEnv = process.env): RouterEnvPin {
  const providerId = env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim() || null;
  const modelId = env.AGENT_IN_BOX_ROUTER_MODEL?.trim() || null;
  return { providerId, modelId, locked: Boolean(providerId || modelId) };
}

/**
 * Single source of truth for the model an env-pinned (or saved) Router session
 * actually resolves to, including partial pins:
 * - both set: that provider + model;
 * - only envProvider: that provider's first whitelisted model;
 * - only envModel: the saved Router provider when its whitelist offers the model,
 *   otherwise the first enabled provider offering that model (and fail closed
 *   when no enabled whitelist offers it).
 *
 * With no env pin it resolves the saved Router default / enabled fallback via
 * ModelProviderService.resolve(..., "router").
 */
export async function resolveEffectiveRouterModel(
  providers: ModelProviderService,
  settings?: {
    modelSelection: () => Promise<{ router: { providerId: string; model: string } | null }>;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedModel> {
  const pin = readRouterEnvPin(env);
  if (pin.providerId) {
    return providers.resolve(pin.providerId, pin.modelId ?? undefined, "router");
  }
  if (pin.modelId) {
    const saved = (await settings?.modelSelection())?.router ?? null;
    const enabledProviders = (await providers.list()).filter((provider) => provider.enabled);
    const preferred = saved
      ? enabledProviders.find(
          (provider) =>
            provider.id === saved.providerId &&
            provider.models.some((model) => model.id === pin.modelId),
        )
      : undefined;
    const match =
      preferred ??
      enabledProviders.find((provider) =>
        provider.models.some((model) => model.id === pin.modelId),
      );
    if (match) return providers.resolve(match.id, pin.modelId, "router");
    throw new PersistenceError(
      "validation_failed",
      `模型 ${pin.modelId} 不在任何可用 Provider 的白名单中，无法满足 AGENT_IN_BOX_ROUTER_MODEL`,
    );
  }
  return providers.resolve(undefined, undefined, "router");
}
