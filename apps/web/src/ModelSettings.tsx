/* eslint-disable react-hooks/set-state-in-effect -- settings load from server snapshots */
import { useCallback, useEffect, useState } from "react";
import type {
  DesktopBridge,
  DesktopCredentialStatus,
  ModelConfigurationUpdate,
  ModelConfigurationView,
  ModelCredentialCapability,
  ModelDefinition,
  ModelProviderView,
  ModelSelection,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import { Cpu, Eye, EyeOff, KeyRound, Pencil, Plus, Sparkles, Trash2, X } from "lucide-react";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { credentialStatus } from "./desktop";
import { formatDate } from "./format";
import { Select } from "./Select";
import { CUSTOM_PRESET_ID, PROVIDER_PRESETS } from "./provider-presets";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu, useToast } from "./ui";

interface ModelSettingsProps {
  bridge: DesktopBridge | null;
  revision?: number;
  onChanged?(): void;
}

const EMPTY_MODELS: ModelDefinition[] = [{ id: "" }];

const API_LABELS: Record<WorkerModelApi, string> = {
  "openai-completions": "OpenAI 兼容",
  "anthropic-messages": "Anthropic Messages",
};

const CREDENTIAL_CAPABILITY_LABELS: Record<ModelCredentialCapability, string> = {
  scoped: "可签子密钥",
  main_only: "仅主密钥",
  none: "无鉴权",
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
  const [credentialTarget, setCredentialTarget] = useState("");
  const [credentialToRemove, setCredentialToRemove] = useState<string | null>(null);
  const [confirmReplaceCredential, setConfirmReplaceCredential] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [credentialError, setCredentialError] = useState<string | null>(null);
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
      setCredentialTarget((current) =>
        next.providers.some((provider) => provider.id === current)
          ? current
          : (next.providers[0]?.id ?? ""),
      );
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

  function updateDraft(patch: Partial<ProviderDraft>): void {
    setDraft((current) => {
      const next = { ...current, ...patch };
      // Keep the credential slot in sync with the provider id unless the user
      // deliberately pointed it somewhere else.
      if (
        patch.id !== undefined &&
        (current.credentialProviderId === "" || current.credentialProviderId === current.id)
      ) {
        next.credentialProviderId = patch.id;
      }
      return next;
    });
  }

  function applyPreset(presetId: string): void {
    const preset = PROVIDER_PRESETS.find((candidate) => candidate.id === presetId);
    if (!preset) return;
    setDraft({
      id: preset.id,
      baseUrl: preset.baseUrl,
      api: preset.api,
      credentialProviderId: preset.id,
      credentialCapability: "main_only",
      models: preset.models.map((model) => ({ ...model })),
      enabled: true,
    });
  }

  function updateModel(index: number, patch: Partial<ModelDefinition>): void {
    setDraft((current) => ({
      ...current,
      models: current.models.map((model, modelIndex) =>
        modelIndex === index ? { ...model, ...patch } : model,
      ),
    }));
  }

  function openEditor(provider: ModelProviderView): void {
    setDraft(draftFromProvider(provider));
    setCredentialTarget(provider.id);
    setEditorOpen(true);
    setProviderError(null);
  }

  function openNewProvider(): void {
    setDraft(emptyDraft());
    setEditorOpen(true);
    setProviderError(null);
  }

  async function saveProvider(): Promise<void> {
    setProviderError(null);
    setBusy(true);
    try {
      const models = draft.models
        .map((model) => ({
          id: model.id.trim(),
          ...(model.name?.trim() ? { name: model.name.trim() } : {}),
          ...(model.reasoning === true ? { reasoning: true } : {}),
          ...(model.input ? { input: model.input } : {}),
        }))
        .filter((model) => model.id.length > 0);
      const credentialProviderId = draft.credentialProviderId.trim() || draft.id.trim();
      if (!draft.id.trim() || !draft.baseUrl.trim() || !credentialProviderId) {
        throw new Error("Provider ID、Base URL 和凭据 Provider ID 不能为空");
      }
      if (/\{[^}]+\}/.test(draft.baseUrl)) {
        throw new Error("请先把 Base URL 中的 {WorkspaceId} 替换为实际业务空间 ID");
      }
      if (models.length === 0) throw new Error("至少配置一个模型");
      const savedId = draft.id.trim();
      await api.upsertModelProvider(savedId, {
        baseUrl: draft.baseUrl.trim(),
        api: draft.api,
        credentialProviderId,
        credentialCapability: draft.credentialCapability,
        models,
        enabled: draft.enabled,
      });
      toast.success(`服务商 ${savedId} 已保存`);
      setCredentialTarget(savedId);
      setEditorOpen(false);
      await load();
      onChanged?.();
    } catch (cause) {
      setProviderError(apiErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const providers = configuration?.providers ?? [];
  const draftId = draft.id.trim();
  const presetValue = PROVIDER_PRESETS.some((preset) => preset.id === draft.id)
    ? draft.id
    : CUSTOM_PRESET_ID;
  const credentialTargets = providers.map((provider) => provider.id);
  const draftCredentialTarget =
    editorOpen && draftId && !credentialTargets.includes(draftId) ? draftId : null;
  const modelCredentials = (credentials?.providers ?? []).filter((item) => item.kind === "model");
  const credentialIds = new Set(modelCredentials.map((item) => item.providerId));

  function credentialIdFor(providerId: string): string {
    const provider = providers.find((candidate) => candidate.id === providerId);
    if (provider) return provider.credentialProviderId;
    if (providerId === draftId) return draft.credentialProviderId.trim() || draftId;
    return providerId;
  }

  async function persistCredential(providerId: string, inDialog = false): Promise<void> {
    if (!bridge) return;
    setBusy(true);
    if (inDialog) setConfirmError(null);
    else setCredentialError(null);
    try {
      const next = await bridge.credentials.save({
        kind: "model",
        providerId,
        secret: secret.trim(),
      });
      setCredentials(next);
      setSecret("");
      setSecretVisible(false);
      if (inDialog) {
        setConfirmReplaceCredential(false);
        setConfirmError(null);
      }
      toast.success(`已保存 ${providerId} 的长期密钥到系统安全存储`);
    } catch (cause) {
      const message = apiErrorMessage(cause);
      if (inDialog) setConfirmError(message);
      else setCredentialError(message);
    } finally {
      setBusy(false);
    }
  }

  async function saveCredential(): Promise<void> {
    setCredentialError(null);
    if (!bridge) {
      setCredentialError("浏览器模式不能保存长期模型密钥，请在桌面应用中配置");
      return;
    }
    const targetId = credentialTarget.trim();
    if (!targetId) {
      setCredentialError("请先选择一个服务商，或先保存服务商配置");
      return;
    }
    const providerId = credentialIdFor(targetId);
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(providerId)) {
      setCredentialError("凭据 Provider 标识必须是小写字母、数字、下划线或短横线");
      return;
    }
    if (!secret.trim()) {
      setCredentialError("请输入 API Key");
      return;
    }
    if (credentialIds.has(providerId)) {
      setConfirmError(null);
      setConfirmReplaceCredential(true);
      return;
    }
    await persistCredential(providerId);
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

  const selectedProvider = providers.find((provider) => provider.id === draft.id);
  const routerLocked = configuration?.routerLockedByEnv === true;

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

      <section className="card">
        <div className="card-h">
          <Sparkles aria-hidden="true" />
          <h2>服务商</h2>
          <span className="spacer" />
          <span className="muted small">{providers.length} 套配置</span>
          {!editorOpen && (
            <button type="button" className="btn primary sm" onClick={openNewProvider}>
              <Plus aria-hidden="true" />
              添加服务商
            </button>
          )}
        </div>
        <div className="card-b tight">
          {providers.length === 0 ? (
            <EmptyState
              icon={<Sparkles aria-hidden="true" />}
              title="还没有服务商"
              description="用右上角的「添加服务商」新增一套配置，并保存长期密钥。"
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
                    {credentialIds.has(provider.credentialProviderId) ? (
                      <span className="pill ok">密钥已保存</span>
                    ) : (
                      <span className="pill warn">未保存密钥</span>
                    )}
                  </h3>
                  <p>
                    {provider.baseUrl} · {API_LABELS[provider.api]}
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

      {editorOpen && (
        <section className="card" aria-labelledby="model-editor-title">
          <div className="card-h">
            <Pencil aria-hidden="true" />
            <h2 id="model-editor-title">
              {selectedProvider ? `编辑 ${selectedProvider.id}` : "添加服务商"}
            </h2>
            <span className="spacer" />
            <button type="button" className="btn ghost sm" onClick={() => setEditorOpen(false)}>
              <X aria-hidden="true" />
              收起
            </button>
          </div>
          <div className="card-b">
            {providerError && <ErrorState title="服务商没有保存" message={providerError} />}
            {!selectedProvider && (
              <label className="field">
                <span>从预设创建（仍可修改）</span>
                <Select
                  value={presetValue}
                  aria-label="选择服务商预设"
                  onChange={(event) => applyPreset(event.target.value)}
                >
                  <option value={CUSTOM_PRESET_ID}>选择服务商预设…</option>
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
                <span>Provider ID（配置名）</span>
                <input
                  className="input"
                  value={draft.id}
                  disabled={Boolean(selectedProvider)}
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
                  value={draft.baseUrl}
                  spellCheck={false}
                  onChange={(event) => updateDraft({ baseUrl: event.target.value })}
                />
                {draft.baseUrl.includes("{WorkspaceId}") && (
                  <small className="muted">
                    将 {"{WorkspaceId}"} 替换为百炼业务空间 ID；API Key 必须与所选地域一致。
                  </small>
                )}
              </label>
              <label className="field">
                <span>凭据 Provider ID</span>
                <input
                  className="input"
                  value={draft.credentialProviderId}
                  onChange={(event) => updateDraft({ credentialProviderId: event.target.value })}
                />
              </label>
              <label className="field">
                <span>凭据能力</span>
                <Select
                  value={draft.credentialCapability}
                  aria-label="凭据能力"
                  onChange={(event) =>
                    updateDraft({
                      credentialCapability: event.target.value as ModelCredentialCapability,
                    })
                  }
                >
                  <option value="scoped">{CREDENTIAL_CAPABILITY_LABELS.scoped}</option>
                  <option value="main_only">{CREDENTIAL_CAPABILITY_LABELS.main_only}</option>
                  <option value="none">{CREDENTIAL_CAPABILITY_LABELS.none}</option>
                </Select>
                <small className="muted">
                  可签子密钥：直连 Worker
                  使用独立子密钥；仅主密钥：直连会拿到主密钥；无鉴权：网关不校验密钥，首版只支持隧道模式，禁止直连档案（隧道请求不读取也不发送密钥）。
                </small>
              </label>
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
            </div>

            <h3 className="sp-subhead">模型白名单</h3>
            <div className="model-edit-list">
              {draft.models.map((model, index) => (
                <div className="model-edit-row" key={index}>
                  <label className="field">
                    <span>模型 ID</span>
                    <input
                      className="input"
                      placeholder="例如 deepseek-chat"
                      value={model.id}
                      onChange={(event) => updateModel(index, { id: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>显示名称（可选）</span>
                    <input
                      className="input"
                      placeholder="例如 DeepSeek Chat"
                      value={model.name ?? ""}
                      onChange={(event) => updateModel(index, { name: event.target.value })}
                    />
                  </label>
                  <label className="sp-check">
                    <input
                      type="checkbox"
                      checked={model.reasoning === true}
                      onChange={(event) => updateModel(index, { reasoning: event.target.checked })}
                    />
                    <span>Reasoning</span>
                  </label>
                  <label className="sp-check">
                    <input
                      type="checkbox"
                      checked={model.input ? model.input.includes("image") : true}
                      onChange={(event) =>
                        updateModel(index, {
                          input: event.target.checked ? ["text", "image"] : ["text"],
                        })
                      }
                    />
                    <span>支持图片</span>
                  </label>
                  <button
                    type="button"
                    className="ibtn"
                    aria-label={`删除模型 ${model.id || index + 1}`}
                    title="删除这个模型"
                    disabled={draft.models.length <= 1}
                    onClick={() =>
                      updateDraft({ models: draft.models.filter((_, item) => item !== index) })
                    }
                  >
                    <Trash2 aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
            <p className="muted small">
              Computer Use Worker 必须使用支持图片输入的模型；未勾选“支持图片”的模型只能用于
              Router。
            </p>
            <div className="sp-actions">
              <button
                type="button"
                className="btn secondary sm"
                onClick={() => updateDraft({ models: [...draft.models, { id: "" }] })}
              >
                <Plus aria-hidden="true" />
                添加模型
              </button>
            </div>
            <div className="sp-actions sp-editor-actions">
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => void saveProvider()}
              >
                {busy ? "保存中…" : "保存配置"}
              </button>
              <button type="button" className="btn ghost" onClick={() => setEditorOpen(false)}>
                取消
              </button>
            </div>
          </div>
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

      <section className="card" aria-labelledby="model-credential-title">
        <div className="card-h">
          <KeyRound aria-hidden="true" />
          <h2 id="model-credential-title">长期密钥</h2>
          <span className="spacer" />
          {credentials ? (
            <span className={`pill ${credentials.secureStorageAvailable ? "ok" : "warn"}`}>
              {credentials.secureStorageAvailable ? "安全存储可用" : "安全存储不可用"}
            </span>
          ) : (
            <span className="pill">桌面应用</span>
          )}
        </div>
        <div className="card-b tight">
          {!bridge ? (
            <div className="row">
              <div className="row-main">
                <strong>浏览器模式不能保存密钥</strong>
                <span>长期模型密钥只写入桌面应用的系统安全存储，请使用 Windows 桌面应用。</span>
              </div>
            </div>
          ) : (
            <>
              {credentialError && <ErrorState title="密钥操作没有完成" message={credentialError} />}
              <div className="row">
                <div className="row-main">
                  <strong>保存 API Key</strong>
                  <span>密钥不会进入数据库、虚拟机或普通日志，只显示是否已保存。</span>
                </div>
                <div className="row-ctl sp-key-ctl">
                  <Select
                    value={credentialTarget}
                    aria-label="密钥所属服务商"
                    onChange={(event) => setCredentialTarget(event.target.value)}
                  >
                    <option value="">选择服务商</option>
                    {providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.id}
                      </option>
                    ))}
                    {draftCredentialTarget && (
                      <option value={draftCredentialTarget}>
                        {draftCredentialTarget}（未保存）
                      </option>
                    )}
                  </Select>
                  <div className="input-affix sp-key-input">
                    <input
                      className="input"
                      type={secretVisible ? "text" : "password"}
                      value={secret}
                      autoComplete="off"
                      aria-label="服务商 API Key"
                      placeholder="粘贴 API Key"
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
                  <button
                    type="button"
                    className="btn secondary sm"
                    disabled={busy || !credentialTarget}
                    onClick={() => void saveCredential()}
                  >
                    保存密钥
                  </button>
                </div>
              </div>
              <p className="muted small sp-note">
                安全存储：
                {credentials?.secureStorageAvailable ? "系统安全存储已启用" : "不可用"}
                {credentials?.message ? ` · ${credentials.message}` : ""}
              </p>
              {modelCredentials.length === 0 ? (
                <EmptyState
                  icon={<KeyRound aria-hidden="true" />}
                  title="还没有保存长期密钥"
                  description="选择服务商并粘贴 API Key，保存后 Worker 与 Router 才能发起模型请求。"
                />
              ) : (
                modelCredentials.map((item) => (
                  <div className="row" key={`${item.kind}:${item.providerId}`}>
                    <div className="row-main">
                      <strong>
                        <code className="inline">{item.providerId}</code>
                      </strong>
                      <span>更新于 {formatDate(item.updatedAt)} · 密钥本身不会回显</span>
                    </div>
                    <div className="row-ctl">
                      <span className="pill ok">已保存</span>
                      <MoreMenu
                        label={`${item.providerId} 的密钥操作`}
                        items={[
                          {
                            id: "remove",
                            label: "删除密钥",
                            description: "删除后需要重新输入",
                            icon: Trash2,
                            danger: true,
                            onSelect: () => {
                              setConfirmError(null);
                              setCredentialToRemove(item.providerId);
                            },
                          },
                        ]}
                      />
                    </div>
                  </div>
                ))
              )}
            </>
          )}
        </div>
      </section>

      <ConfirmDialog
        open={credentialToRemove !== null}
        title="删除长期密钥？"
        description={
          credentialToRemove
            ? `将删除系统安全存储中 ${credentialToRemove} 的 API Key。删除后，该服务商的模型请求会立即失败，直到重新保存密钥。`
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
        title="替换现有密钥？"
        description={`${credentialIdFor(credentialTarget.trim()) || "该服务商"} 已保存长期密钥。保存后会立即替换，旧密钥随即失效；正在使用旧密钥的请求可能失败。`}
        confirmLabel="替换密钥"
        danger
        busy={busy}
        error={confirmError}
        onConfirm={() => {
          const targetId = credentialTarget.trim();
          if (targetId) void persistCredential(credentialIdFor(targetId), true);
        }}
        onCancel={() => {
          setConfirmReplaceCredential(false);
          setConfirmError(null);
        }}
      />
    </div>
  );
}

function fallbackSelection(providers: ModelProviderView[]): ModelSelection | null {
  const provider = providers.find((candidate) => candidate.enabled);
  const model = provider?.models[0];
  return provider && model ? { providerId: provider.id, model: model.id } : null;
}
