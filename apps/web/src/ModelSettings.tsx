/* eslint-disable react-hooks/set-state-in-effect -- settings load from server snapshots */
import { useCallback, useEffect, useState } from "react";
import type {
  DesktopBridge,
  DesktopCredentialStatus,
  DiscoveredModel,
  ModelConfigurationUpdate,
  ModelConfigurationView,
  ModelCredentialCapability,
  ModelDefinition,
  ModelDiscoveryRequest,
  ModelProviderView,
  ModelSelection,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import { Cpu, Eye, EyeOff, Pencil, Plus, Sparkles, X } from "lucide-react";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { credentialStatus } from "./desktop";
import { ProviderModels } from "./ProviderModels";
import { normalizeProvider, providerBaseUrl } from "./providerDraft";
import { Select } from "./Select";
import { CUSTOM_PRESET_ID, PROVIDER_PRESETS } from "./provider-presets";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, useToast } from "./ui";

interface ModelSettingsProps {
  bridge: DesktopBridge | null;
  revision?: number;
  onChanged?(): void;
}

const EMPTY_MODELS: ModelDefinition[] = [{ id: "", input: ["text"] }];

const API_LABELS: Record<WorkerModelApi, string> = {
  "openai-completions": "OpenAI 兼容",
  "anthropic-messages": "Anthropic Messages",
};

interface ProviderDraft {
  id: string;
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  credentialCapability: ModelCredentialCapability;
  models: ModelDefinition[];
  enabled: boolean;
}

function emptyDraft(): ProviderDraft {
  return {
    id: "",
    baseUrl: "",
    api: "openai-completions",
    credentialProviderId: "",
    credentialCapability: "main_only",
    models: [...EMPTY_MODELS],
    enabled: true,
  };
}

function draftFromProvider(provider: ModelProviderView): ProviderDraft {
  return {
    id: provider.id,
    baseUrl: provider.baseUrl,
    api: provider.api,
    credentialProviderId: provider.credentialProviderId,
    credentialCapability: provider.credentialCapability,
    models: provider.models.map((model) => ({ ...model })),
    enabled: provider.enabled,
  };
}

function selectionFrom(
  providerId: string,
  model: string,
  providers: readonly ModelProviderView[],
): ModelSelection | null {
  if (!providerId || !model) return null;
  const provider = providers.find((candidate) => candidate.id === providerId);
  if (!provider?.models.some((candidate) => candidate.id === model)) return null;
  return { providerId, model };
}

export function ModelSettings({
  bridge,
  revision = 0,
  onChanged,
}: ModelSettingsProps): React.JSX.Element {
  const [configuration, setConfiguration] = useState<ModelConfigurationView | null>(null);
  const [credentials, setCredentials] = useState<DesktopCredentialStatus | null>(null);
  const [draft, setDraft] = useState<ProviderDraft>(emptyDraft);
  const [editorOpen, setEditorOpen] = useState(false);
  const [workerProvider, setWorkerProvider] = useState("");
  const [workerModel, setWorkerModel] = useState("");
  const [routerProvider, setRouterProvider] = useState("");
  const [routerModel, setRouterModel] = useState("");
  const [routerRunning, setRouterRunning] = useState(false);
  const [secret, setSecret] = useState("");
  const [secretVisible, setSecretVisible] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [presetValue, setPresetValue] = useState<string>(CUSTOM_PRESET_ID);
  const [credentialToRemove, setCredentialToRemove] = useState<string | null>(null);
  const [confirmReplaceCredential, setConfirmReplaceCredential] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredModel[] | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [confirmDiscover, setConfirmDiscover] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const toast = useToast();

  const applyConfiguration = useCallback((next: ModelConfigurationView): void => {
    setConfiguration(next);
    const worker = next.selection.worker ?? fallbackSelection(next.providers);
    const router = next.selection.router ?? fallbackSelection(next.providers);
    setWorkerProvider(worker?.providerId ?? "");
    setWorkerModel(worker?.model ?? "");
    setRouterProvider(router?.providerId ?? "");
    setRouterModel(router?.model ?? "");
  }, []);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [next, credentialState, routerView] = await Promise.all([
        api.modelConfiguration(),
        credentialStatus(bridge).catch(() => null),
        api.router().catch(() => null),
      ]);
      applyConfiguration(next);
      setCredentials(credentialState);
      setRouterRunning(routerView?.status === "running");
      setLoadError(null);
    } catch (cause) {
      setLoadError(apiErrorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [applyConfiguration, bridge]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  function clearKey() {
    setSecret("");
    setSecretVisible(false);
  }
  function resetDiscovery() {
    setDiscovered(null);
    setDiscoverError(null);
    setConfirmDiscover(false);
  }
  function updateDraft(patch: Partial<ProviderDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setProviderError(null);
    // A fetched list only describes the endpoint and credential it was requested with.
    if (
      "baseUrl" in patch ||
      "api" in patch ||
      "id" in patch ||
      "credentialProviderId" in patch ||
      "credentialCapability" in patch
    )
      resetDiscovery();
  }
  function applyPreset(id: string) {
    clearKey();
    resetDiscovery();
    setPresetValue(id);
    setProviderError(null);
    const preset = PROVIDER_PRESETS.find((item) => item.id === id);
    setDraft(
      preset
        ? {
            ...emptyDraft(),
            id: preset.id,
            api: preset.api,
            baseUrl: preset.baseUrl,
            models: preset.models.map((model) => ({ ...model })),
          }
        : emptyDraft(),
    );
  }
  function openEditor(provider?: ModelProviderView) {
    clearKey();
    resetDiscovery();
    setProviderError(null);
    setEditingId(provider?.id ?? null);
    setPresetValue(CUSTOM_PRESET_ID);
    setDraft(provider ? draftFromProvider(provider) : emptyDraft());
    setEditorOpen(true);
  }
  function closeEditor() {
    clearKey();
    resetDiscovery();
    setEditorOpen(false);
    setEditingId(null);
    setProviderError(null);
  }
  const providers = configuration?.providers ?? [];
  const selectedProvider = providers.find((provider) => provider.id === editingId);
  const credentialId = draft.credentialProviderId.trim() || draft.id.trim();
  const credentialIds = new Set(
    credentials?.providers.filter((item) => item.kind === "model").map((item) => item.providerId),
  );
  const saved = credentialIds.has(credentialId);
  const canStore = Boolean(bridge && credentials?.secureStorageAvailable);
  const authenticated = draft.credentialCapability !== "none";
  const shared = providers
    .filter(
      (p) =>
        p.credentialProviderId === credentialId &&
        p.id !== editingId &&
        p.credentialCapability !== "none",
    )
    .map((p) => p.id);
  const changedTarget =
    selectedProvider?.baseUrl !== draft.baseUrl.trim().replace(/[/]$/, "") ||
    selectedProvider?.credentialProviderId !== credentialId ||
    selectedProvider?.credentialCapability === "none";
  const newKey = authenticated ? secret.trim() : "";
  const keyImpact = shared.length ? "其他使用该密钥的服务商：" + shared.join("、") + "。" : "";
  async function discoverModels(confirmed = false): Promise<void> {
    setDiscoverError(null);
    setConfirmDiscover(false);
    let baseUrl: string;
    try {
      baseUrl = providerBaseUrl(draft.baseUrl);
    } catch (cause) {
      setDiscoverError(apiErrorMessage(cause));
      return;
    }
    const typedKey = authenticated ? newKey : "";
    // Same credential decision as saveProvider: a typed key wins, a stored key
    // may exist for the reference, and desktop knows when the reference is new.
    const storedKeyMayExist = saved || !credentials || Boolean(selectedProvider);
    if (authenticated && !typedKey && !storedKeyMayExist) {
      setDiscoverError("请先填写 API Key，或勾选无需 API Key");
      return;
    }
    // A stored key must never be sent to an endpoint the operator has not confirmed.
    if (!typedKey && storedKeyMayExist && changedTarget && !confirmed) {
      setConfirmDiscover(true);
      return;
    }
    const request: ModelDiscoveryRequest = { baseUrl, api: draft.api };
    if (typedKey) request.secret = typedKey;
    else if (authenticated && storedKeyMayExist) request.credentialProviderId = credentialId;
    setBusy(true);
    setDiscovering(true);
    try {
      const result = await api.discoverModels(request);
      if (result.ok) setDiscovered(result.models);
      else setDiscoverError(result.error?.message ?? "服务商没有返回模型列表");
    } catch (cause) {
      setDiscoverError(apiErrorMessage(cause));
    } finally {
      setBusy(false);
      setDiscovering(false);
    }
  }
  async function saveProvider(confirmed = false) {
    setProviderError(null);
    setConfirmReplaceCredential(false);
    const id = draft.id.trim();
    let writtenSlot: string | undefined;
    try {
      const body = normalizeProvider({ ...draft, id, credentialProviderId: credentialId });
      if (!editingId && providers.some((item) => item.id === id))
        throw new Error("服务商 ID 已存在，请使用其他 ID 或编辑已有服务商");
      if (authenticated && canStore && !saved && !newKey)
        throw new Error("请填写 API Key，或选择无鉴权");
      if (newKey && (!bridge || !canStore)) throw new Error("请在安全存储可用的桌面应用中保存密钥");
      if (newKey && (newKey.length < 8 || newKey.length > 16384))
        throw new Error("API Key 长度应为 8 至 16384 个字符");
      if (
        !confirmed &&
        authenticated &&
        ((newKey && (saved || shared.length)) ||
          (!newKey && changedTarget && (saved || !credentials || Boolean(selectedProvider))))
      ) {
        setConfirmReplaceCredential(true);
        return;
      }
      setBusy(true);
      // A key already in use must never be temporarily routed to another endpoint.
      // Stage a new slot when moving a provider and rotating its key together.
      if (newKey && bridge) {
        if (
          selectedProvider &&
          selectedProvider.credentialProviderId === credentialId &&
          selectedProvider.baseUrl !== body.baseUrl &&
          selectedProvider.credentialCapability !== "none"
        ) {
          body.credentialProviderId = id.slice(0, 24) + "-" + crypto.randomUUID().slice(0, 12);
        }
        const next = await bridge.credentials.save({
          kind: "model",
          providerId: body.credentialProviderId,
          secret: newKey,
        });
        setCredentials(next);
        writtenSlot = body.credentialProviderId;
        if (writtenSlot !== credentialId) updateDraft({ credentialProviderId: writtenSlot });
        clearKey();
      }
      await api.upsertModelProvider(id, body);
      closeEditor();
      toast.success("服务商 " + id + " 已保存");
      await load();
      onChanged?.();
    } catch (cause) {
      setProviderError(
        writtenSlot
          ? "API Key 已写入安全存储（" +
              writtenSlot +
              "），服务商配置未确认。留空密钥重试。" +
              apiErrorMessage(cause)
          : apiErrorMessage(cause),
      );
    } finally {
      setBusy(false);
    }
  }
  async function removeCredential(providerId: string): Promise<void> {
    if (!bridge) return;
    setBusy(true);
    setConfirmError(null);
    try {
      setCredentials(await bridge.credentials.remove("model", providerId));
      setCredentialToRemove(null);
      toast.success(`已删除 ${providerId} 的长期密钥`);
    } catch (cause) {
      setConfirmError(apiErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function saveSelection(applyRouter: boolean): Promise<void> {
    setSelectionError(null);
    if (!workerProvider || !workerModel) {
      setSelectionError("请选择 Worker 默认 Provider 和模型");
      return;
    }
    const worker = selectionFrom(workerProvider, workerModel, providers);
    if (!worker) {
      setSelectionError("请选择该服务商下的模型");
      return;
    }
    const router = selectionFrom(routerProvider, routerModel, providers);
    if (applyRouter) {
      if (!routerProvider || !routerModel) {
        setSelectionError("请选择 Router Provider 和模型");
        return;
      }
      if (!router) {
        setSelectionError("请选择该服务商下的模型");
        return;
      }
    } else if (!configuration?.routerLockedByEnv && (routerProvider || routerModel) && !router) {
      setSelectionError("请选择该服务商下的模型");
      return;
    }
    setBusy(true);
    try {
      if (applyRouter && router) {
        await api.routerConfigure(router);
      }
      const body: ModelConfigurationUpdate = { worker };
      if (!configuration?.routerLockedByEnv) body.router = router;
      const next = await api.updateModelConfiguration(body);
      applyConfiguration(next);
      toast.success(
        applyRouter ? "Worker 默认与 Router 模型已保存" : "Worker 默认模型已保存",
        applyRouter ? { description: "Router 空闲时会使用新模型启动会话。" } : undefined,
      );
      onChanged?.();
    } catch (cause) {
      setSelectionError(apiErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function validateSelected(): Promise<void> {
    setSelectionError(null);
    if (!workerProvider || !workerModel) {
      setSelectionError("请选择要验证的 Worker Provider 和模型");
      return;
    }
    const selected = selectionFrom(workerProvider, workerModel, providers);
    if (!selected) {
      setSelectionError("请选择该服务商下的模型");
      return;
    }
    setBusy(true);
    try {
      const result = await api.validateModel(selected);
      if (!result.ok) {
        setSelectionError(
          result.error?.message ?? "模型验证失败，请检查服务商配置与 API Key 后重试",
        );
      } else {
        toast.success("模型验证通过", {
          description: `响应 ${result.latencyMs ?? 0} ms · ${
            result.supportsImage ? "支持虚拟机图片输入" : "仅适合文本对话"
          }`,
        });
      }
    } catch (cause) {
      setSelectionError(apiErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  function providerOptions(): ModelProviderView[] {
    return providers.filter((provider) => provider.enabled);
  }

  function modelsFor(providerId: string): ModelDefinition[] {
    return providerOptions().find((provider) => provider.id === providerId)?.models ?? [];
  }

  function changeWorkerProvider(providerId: string): void {
    setWorkerProvider(providerId);
    setWorkerModel(modelsFor(providerId)[0]?.id ?? "");
    setSelectionError(null);
  }

  function changeRouterProvider(providerId: string): void {
    setRouterProvider(providerId);
    setRouterModel(modelsFor(providerId)[0]?.id ?? "");
    setSelectionError(null);
  }

  const routerLocked = configuration?.routerLockedByEnv === true;
  const trimmedBaseUrl = draft.baseUrl.trim();
  const httpBaseUrl = URL.canParse(trimmedBaseUrl) && new URL(trimmedBaseUrl).protocol === "http:";

  if (loading && !configuration) {
    return (
      <div className="stack lg model-settings">
        <section className="card">
          <LoadingState label="正在读取模型配置…" />
        </section>
      </div>
    );
  }

  if (!configuration) {
    return (
      <div className="stack lg model-settings">
        {loadError ? (
          <ErrorState
            title="模型配置没有加载出来"
            message={loadError}
            onRetry={() => {
              setLoading(true);
              void load();
            }}
          />
        ) : (
          <section className="card">
            <EmptyState
              icon={<Sparkles aria-hidden="true" />}
              title="还没有读到模型配置"
              description="重新读取服务端配置；如果仍然为空，请检查桌面应用与控制平面是否已启动。"
              action={
                <button
                  type="button"
                  className="btn secondary sm"
                  onClick={() => {
                    setLoading(true);
                    void load();
                  }}
                >
                  重新读取
                </button>
              }
            />
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="stack lg model-settings">
      {loadError && (
        <ErrorState
          title="模型配置没有刷新完成"
          message={loadError}
          onRetry={() => {
            setLoading(true);
            void load();
          }}
        />
      )}

      {!editorOpen && (
        <section className="card">
          <div className="card-h">
            <Sparkles aria-hidden="true" />
            <h2>服务商</h2>
            <span className="spacer" />
            <span className="muted small">{providers.length} 套配置</span>
            <button type="button" className="btn primary sm" onClick={() => openEditor()}>
              <Plus aria-hidden="true" />
              添加服务商
            </button>
          </div>
          <div className="card-b tight">
            {providers.length === 0 ? (
              <EmptyState
                icon={<Sparkles aria-hidden="true" />}
                title="还没有服务商"
                description="添加服务商，配置连接地址、API Key 和可用模型。"
              />
            ) : (
              providers.map((provider) => (
                <div className="prov" key={provider.id}>
                  <div className="prov-main">
                    <h3>
                      {provider.id}
                      {provider.enabled ? (
                        <span className="pill ok">已启用</span>
                      ) : (
                        <span className="pill">已停用</span>
                      )}
                      {provider.credentialCapability === "none" ? (
                        <span className="pill">无鉴权</span>
                      ) : !credentials ? (
                        <span className="pill">密钥状态未知</span>
                      ) : credentialIds.has(provider.credentialProviderId) ? (
                        <span className="pill ok">密钥已保存</span>
                      ) : (
                        <span className="pill warn">未保存密钥</span>
                      )}
                    </h3>
                    <p>
                      {provider.baseUrl} · {API_LABELS[provider.api]} · {provider.models.length}{" "}
                      个模型
                    </p>
                    <div className="models">
                      {provider.models.map((model) => (
                        <span className="tagchip" key={model.id}>
                          {model.name ? `${model.name} · ${model.id}` : model.id}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="prov-actions">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => openEditor(provider)}
                    >
                      <Pencil aria-hidden="true" />
                      编辑
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      )}
      {editorOpen && (
        <section className="card" aria-labelledby="model-editor-title">
          <div className="card-h">
            <Pencil aria-hidden="true" />
            <h2 id="model-editor-title">
              {selectedProvider ? `编辑 ${selectedProvider.id}` : "添加服务商"}
            </h2>
            <span className="spacer" />
            <button type="button" className="btn ghost sm" disabled={busy} onClick={closeEditor}>
              <X aria-hidden="true" />
              收起
            </button>
          </div>
          <fieldset className="card-b provider-editor" disabled={busy}>
            {!editingId && (
              <label className="field">
                <span>服务商预设</span>
                <Select
                  value={presetValue}
                  aria-label="选择服务商预设"
                  onChange={(event) => applyPreset(event.target.value)}
                >
                  <option value={CUSTOM_PRESET_ID}>自定义</option>
                  {PROVIDER_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            <div className="sp-form-grid">
              <label className="field">
                <span>服务商 ID</span>
                <input
                  className="input"
                  value={draft.id}
                  disabled={Boolean(editingId)}
                  onChange={(event) => updateDraft({ id: event.target.value })}
                />
              </label>
              <label className="field">
                <span>API 类型</span>
                <Select
                  value={draft.api}
                  aria-label="API 类型"
                  onChange={(event) => updateDraft({ api: event.target.value as WorkerModelApi })}
                >
                  <option value="openai-completions">OpenAI 兼容</option>
                  <option value="anthropic-messages">Anthropic Messages</option>
                </Select>
              </label>
              <label className="field span-2">
                <span>Base URL</span>
                <input
                  className="input"
                  aria-label="Base URL"
                  placeholder="https://api.example.com/v1"
                  value={draft.baseUrl}
                  spellCheck={false}
                  onChange={(event) => updateDraft({ baseUrl: event.target.value })}
                />
                <small className="muted">
                  {httpBaseUrl
                    ? "当前使用 HTTP：API Key 与请求内容会明文传输，请只在可信网络中使用。"
                    : "支持 HTTP 与 HTTPS；HTTP 会明文传输，仅建议在可信网络中使用。"}
                </small>
                {draft.baseUrl.includes("{WorkspaceId}") && (
                  <small className="muted">
                    将 {"{WorkspaceId}"} 替换为百炼业务空间 ID；API Key 必须与所选地域一致。
                  </small>
                )}
              </label>

              <div className="field span-2">
                <div className="provider-key-label">
                  <strong>{authenticated ? "API Key" : "无鉴权"}</strong>
                  {authenticated && saved && <span className="pill ok">已保存</span>}
                  <label className="sp-check">
                    <input
                      type="checkbox"
                      checked={!authenticated}
                      onChange={(event) => {
                        clearKey();
                        updateDraft({
                          credentialCapability: event.target.checked
                            ? "none"
                            : selectedProvider?.credentialCapability === "scoped"
                              ? "scoped"
                              : "main_only",
                        });
                      }}
                    />
                    无需 API Key
                  </label>
                </div>
                {authenticated ? (
                  <>
                    <div className="input-affix">
                      <input
                        className="input"
                        type={secretVisible ? "text" : "password"}
                        value={secret}
                        autoComplete="off"
                        aria-label="服务商 API Key"
                        disabled={!canStore}
                        placeholder={saved ? "留空沿用已保存的密钥" : "粘贴 API Key"}
                        onChange={(event) => setSecret(event.target.value)}
                      />
                      <button
                        type="button"
                        className="ibtn"
                        aria-label={secretVisible ? "隐藏密钥" : "显示密钥"}
                        title={secretVisible ? "隐藏密钥" : "显示密钥"}
                        onClick={() => setSecretVisible((current) => !current)}
                      >
                        {secretVisible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                      </button>
                    </div>
                    <small className="muted">
                      {canStore
                        ? "密钥保存在系统安全存储中，不会回显。"
                        : "仅桌面应用可写入安全存储。当前只能保存非密钥配置。"}
                    </small>
                  </>
                ) : (
                  <small className="muted">
                    无鉴权网关首版只支持隧道模式，禁止直连档案。请求不读取也不发送密钥。
                  </small>
                )}
              </div>
            </div>
            <ProviderModels
              models={draft.models}
              onChange={(models) => updateDraft({ models })}
              discovery={{
                models: discovered,
                busy: discovering,
                error: discoverError,
                onFetch: () => void discoverModels(),
              }}
            />
            <details className="provider-advanced">
              <summary>高级设置 · 启用状态与凭据</summary>
              <div className="sp-form-grid">
                <div className="row sp-row-inline">
                  <div className="row-main">
                    <strong>启用此配置</strong>
                    <span>停用后不会出现在默认模型的选择列表里。</span>
                  </div>
                  <div className="row-ctl">
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-checked={draft.enabled}
                      aria-label="启用此服务商配置"
                      onClick={() => updateDraft({ enabled: !draft.enabled })}
                    />
                  </div>
                </div>
                {authenticated && (
                  <>
                    <label className="field">
                      <span>直连 Worker 凭据</span>
                      <Select
                        aria-label="直连 Worker 凭据"
                        value={draft.credentialCapability}
                        onChange={(event) =>
                          updateDraft({
                            credentialCapability: event.target.value as ModelCredentialCapability,
                          })
                        }
                      >
                        <option value="main_only">仅主密钥</option>
                        <option value="scoped">可签发子密钥</option>
                      </Select>
                      <small className="muted">
                        {draft.credentialCapability === "scoped"
                          ? "直连时使用独立子密钥。"
                          : "直连时 Worker 会收到主密钥。"}
                      </small>
                    </label>
                    <label className="field">
                      <span>密钥引用 ID</span>
                      <input
                        className="input"
                        placeholder={draft.id || "默认与服务商 ID 相同"}
                        value={draft.credentialProviderId}
                        onChange={(event) => {
                          clearKey();
                          updateDraft({ credentialProviderId: event.target.value });
                        }}
                      />
                      <small className="muted">
                        {keyImpact || "需要共享密钥时，填写已有引用 ID。"}
                      </small>
                    </label>
                    {saved && canStore && (
                      <div className="sp-actions">
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => {
                            setConfirmError(null);
                            setCredentialToRemove(credentialId);
                          }}
                        >
                          删除已保存的密钥
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </details>
            {providerError && <ErrorState title="保存未完成" message={providerError} />}
            <div className="sp-actions sp-editor-actions">
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => void saveProvider()}
              >
                {busy ? "保存中…" : "保存配置"}
              </button>
              <button type="button" className="btn ghost" onClick={closeEditor}>
                取消
              </button>
            </div>
          </fieldset>
        </section>
      )}

      <section className="card model-default" aria-labelledby="model-default-title">
        <div className="card-h">
          <Cpu aria-hidden="true" />
          <h2 id="model-default-title">默认模型</h2>
          <span className="spacer" />
          {routerRunning && <span className="pill warn">Router 会话运行中</span>}
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>Worker 默认模型</strong>
              <span>执行桌面任务的 Worker 使用，必须支持图片输入。</span>
            </div>
            <div className="row-ctl model-pick">
              <Select
                value={workerProvider}
                aria-label="Worker 默认服务商"
                onChange={(event) => changeWorkerProvider(event.target.value)}
              >
                <option value="">选择服务商</option>
                {providerOptions().map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.id}
                  </option>
                ))}
              </Select>
              <Select
                value={workerModel}
                aria-label="Worker 默认模型"
                onChange={(event) => {
                  setWorkerModel(event.target.value);
                  setSelectionError(null);
                }}
              >
                <option value="">选择模型</option>
                {modelsFor(workerProvider).map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name ? `${model.name} · ${model.id}` : model.id}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          <div className="row">
            <div className="row-main">
              <strong>Router 模型</strong>
              <span>
                {routerLocked
                  ? "由环境变量锁定，界面只能查看。"
                  : "主会话使用；切换后会在空闲时重建会话。"}
              </span>
            </div>
            <div className="row-ctl model-pick">
              <Select
                value={routerProvider}
                aria-label="Router 服务商"
                disabled={routerLocked}
                onChange={(event) => changeRouterProvider(event.target.value)}
              >
                <option value="">选择服务商</option>
                {providerOptions().map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.id}
                  </option>
                ))}
              </Select>
              <Select
                value={routerModel}
                aria-label="Router 模型"
                disabled={routerLocked}
                onChange={(event) => {
                  setRouterModel(event.target.value);
                  setSelectionError(null);
                }}
              >
                <option value="">选择模型</option>
                {modelsFor(routerProvider).map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name ? `${model.name} · ${model.id}` : model.id}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          {selectionError && <ErrorState title="默认模型设置没有完成" message={selectionError} />}
          <div className="sp-actions sp-block-actions">
            <button
              type="button"
              className="btn secondary"
              disabled={busy || routerRunning || routerLocked}
              onClick={() => void saveSelection(true)}
            >
              {routerRunning
                ? "Router 运行中，暂不可应用"
                : routerLocked
                  ? "Router 已锁定"
                  : "保存并应用"}
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => void saveSelection(false)}
            >
              仅保存 Worker 默认
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={busy || !workerProvider || !workerModel}
              onClick={() => void validateSelected()}
            >
              验证 Worker 模型
            </button>
          </div>
        </div>
      </section>

      <ConfirmDialog
        open={credentialToRemove !== null}
        title="删除长期密钥？"
        description={
          credentialToRemove
            ? `将删除系统安全存储中 ${credentialToRemove} 的 API Key。删除后，该服务商的模型请求会立即失败，直到重新保存密钥。${keyImpact}`
            : ""
        }
        confirmLabel="删除密钥"
        danger
        busy={busy}
        error={confirmError}
        onConfirm={() => {
          if (credentialToRemove) void removeCredential(credentialToRemove);
        }}
        onCancel={() => {
          setCredentialToRemove(null);
          setConfirmError(null);
        }}
      />

      <ConfirmDialog
        open={confirmReplaceCredential}
        title={newKey ? "确认保存新密钥？" : "确认沿用已有密钥？"}
        description={
          (newKey
            ? "将为 " +
              draft.baseUrl +
              " 保存新密钥。" +
              (selectedProvider?.baseUrl !== draft.baseUrl &&
              selectedProvider?.credentialProviderId === credentialId
                ? "原密钥将保留在旧引用中。"
                : "同一引用中的旧密钥将被替换。")
            : "将向 " +
              draft.baseUrl +
              " 发送引用 " +
              credentialId +
              " 对应的密钥。请确认该地址可信。") + keyImpact
        }
        confirmLabel="确认保存"
        busy={busy}
        onConfirm={() => void saveProvider(true)}
        onCancel={() => setConfirmReplaceCredential(false)}
      />

      <ConfirmDialog
        open={confirmDiscover}
        title="确认拉取模型列表？"
        description={
          "将向 " +
          trimmedBaseUrl +
          " 发送引用 " +
          credentialId +
          " 对应的密钥以读取模型列表。请确认该地址可信。" +
          keyImpact
        }
        confirmLabel="确认拉取"
        busy={busy}
        onConfirm={() => void discoverModels(true)}
        onCancel={() => setConfirmDiscover(false)}
      />
    </div>
  );
}

function fallbackSelection(providers: ModelProviderView[]): ModelSelection | null {
  const provider = providers.find((candidate) => candidate.enabled);
  const model = provider?.models[0];
  return provider && model ? { providerId: provider.id, model: model.id } : null;
}
