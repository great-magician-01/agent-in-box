import type { ModelProviderUpsert } from "@agent-in-box/protocol";

// Mirrors the control plane so the editor fails before writing to desktop secure
// storage. HTTP is allowed on any host; discovery uses the same rules.
export function providerBaseUrl(value: string): string {
  const baseUrl = value.trim();
  if (/\{[^}]+\}/.test(baseUrl)) throw new Error("请替换 Base URL 中的业务空间占位符");
  if (!URL.canParse(baseUrl)) throw new Error("请填写完整的 Base URL");
  const url = new URL(baseUrl);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new Error("Base URL 只支持 HTTP 或 HTTPS，不能包含凭据、查询参数或锚点");
  return baseUrl.replace(/\/$/, "");
}

// Check the complete draft before making a separate write to desktop secure storage.
export function normalizeProvider(
  draft: Required<ModelProviderUpsert> & { id: string },
): ModelProviderUpsert {
  const validId = /^[a-z0-9][a-z0-9_-]{0,39}$/;
  if (
    !validId.test(draft.id) ||
    !validId.test(draft.credentialProviderId) ||
    draft.credentialProviderId.startsWith("bot-")
  )
    throw new Error(
      "服务商和密钥引用 ID 应为 1–40 位小写字母、数字、短横线或下划线，以字母或数字开头。密钥引用不能以 bot- 开头。",
    );
  const baseUrl = providerBaseUrl(draft.baseUrl);
  if (!draft.models.length || draft.models.length > 50)
    throw new Error("每个服务商需配置 1–50 个模型");
  const seen = new Set<string>();
  const models = draft.models.map((model, index) => {
    const id = model.id.trim(),
      name = model.name?.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(id))
      throw new Error(`第 ${index + 1} 个模型 ID 为空或格式不正确`);
    if (seen.has(id)) throw new Error(`模型 ID 重复：${id}`);
    seen.add(id);
    if (name && name.length > 200) throw new Error(`${id} 的显示名称不能超过 200 个字符`);
    const { contextWindow, maxTokens } = model;
    for (const n of [contextWindow, maxTokens])
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 1))
        throw new Error(`${id} 的上下文长度和单次回复上限必须为正整数`);
    if (contextWindow && maxTokens && maxTokens > contextWindow)
      throw new Error(`${id} 的单次回复上限不能超过上下文长度`);
    return {
      id,
      ...(name ? { name } : {}),
      ...(model.reasoning ? { reasoning: true } : {}),
      ...(model.input ? { input: model.input } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    };
  });
  const { api, credentialProviderId, credentialCapability, enabled } = draft;
  return {
    api,
    baseUrl,
    credentialProviderId,
    credentialCapability,
    enabled,
    models,
  };
}
