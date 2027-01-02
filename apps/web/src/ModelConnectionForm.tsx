/* eslint-disable react-hooks/set-state-in-effect -- credential status snapshot loads on entry */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type {
  DesktopBridge,
  DesktopCredentialStatus,
  DiscoveredModel,
  ModelCredentialCapability,
  ModelDefinition,
  ModelDiscoveryRequest,
  ModelProviderUpsert,
  ModelProviderView,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import {
  Bot,
  Check,
  CircleCheck,
  Cloud,
  CloudDownload,
  Eye,
  EyeOff,
  Moon,
  Sparkles,
  Wrench,
} from "lucide-react";
import { api } from "./api";
import { credentialStatus } from "./desktop";
import { apiErrorMessage, errorMessage } from "./errorMessage";
import {
  buildNormalizedConnection,
  capabilitySummaryLines,
  cloneModels,
  declaredImageSupport,
  preferredPresetModel,
  providerViewToUpsert,
  suggestBaseProviderId,
  uniqueCredentialSlot,
  uniqueProviderId,
  validateModelDraft,
  type ModelDraftValidationResult,
} from "./modelConnection";
import { providerBaseUrl } from "./providerDraft";
import { CUSTOM_PRESET_ID, PROVIDER_PRESETS } from "./provider-presets";
import { ProviderModels } from "./ProviderModels";
import { Select } from "./Select";
import { ConfirmDialog, ErrorState, useToast } from "./ui";
import "./ModelConnectionForm.css";

export interface ModelConnectionSaveResult {
  id: string;
  model: string;
  body: ModelProviderUpsert;
  provider: ModelProviderView;
  validation: ModelDraftValidationResult;
}

export interface ModelConnectionFormProps {
  bridge: DesktopBridge | null;
  providers: readonly ModelProviderView[];
  /** When set, edits this saved provider without replacing its id or other models. */
  initialProvider?: ModelProviderView | null | undefined;
  initialPresetId?: string | undefined;
  /** Preferred target model when editing an existing provider. */
  initialModel?: string | undefined;
  onSaved(result: ModelConnectionSaveResult): void | Promise<void>;
  onCancel?(): void;
  onBusyChange?: ((busy: boolean) => void) | undefined;
  /** Reports whether the form has edits that differ from its initial values. */
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  submitLabel?: string | undefined;
  testLabel?: string | undefined;
  notice?: ReactNode;
  formId?: string | undefined;
  hideActions?: boolean | undefined;
}

type ConfirmRequest =
  { mode: "save" | "test"; kind: "stored-target" } | { mode: "save" | "test"; kind: "replace-key" };

const FILTERABLE_COUNT = 8;

function initialFormState(props: ModelConnectionFormProps): {
  presetId: string;
  id: string;
  baseUrl: string;
  api: WorkerModelApi;
  credentialProviderId: string;
  credentialCapability: ModelCredentialCapability;
  enabled: boolean;
  models: ModelDefinition[];
  model: string;
  manualImage: boolean;
  workspaceId: string;
  idEdited: boolean;
  credentialEdited: boolean;
} {
  const providers = props.providers;
  if (props.initialProvider) {
    const provider = props.initialProvider;
    const targetModel =
      props.initialModel && provider.models.some((item) => item.id === props.initialModel)
        ? props.initialModel
        : preferredPresetModel(provider.models);
    const targetDefinition = provider.models.find((item) => item.id === targetModel);
    return {
      presetId: CUSTOM_PRESET_ID,
      id: provider.id,
      baseUrl: provider.baseUrl,
      api: provider.api,
      credentialProviderId: provider.credentialProviderId || provider.id,
      credentialCapability: (provider.credentialCapability ?? "main_only") as NonNullable<
        ModelProviderUpsert["credentialCapability"]
      >,
      enabled: provider.enabled,
      models: cloneModels(provider.models),
      model: targetModel,
      manualImage: declaredImageSupport(targetDefinition),
      workspaceId: "",
      idEdited: true,
      credentialEdited: provider.credentialProviderId !== provider.id,
    };
  }
  const presetId = props.initialPresetId ?? CUSTOM_PRESET_ID;
  const preset = PROVIDER_PRESETS.find((item) => item.id === presetId);
  const id = uniqueProviderId(
    preset ? preset.id : suggestBaseProviderId(CUSTOM_PRESET_ID, ""),
    providers,
  );
  return {
    presetId: preset ? preset.id : CUSTOM_PRESET_ID,
    id,
    baseUrl: preset?.baseUrl ?? "",
    api: (preset?.api ?? "openai-completions") as WorkerModelApi,
    credentialProviderId: id,
    credentialCapability: "main_only" as const,
    enabled: true,
    models: preset ? cloneModels(preset.models) : [{ id: "", input: ["text"] }],
    model: preset ? preferredPresetModel(preset.models) : "",
    manualImage: false,
    workspaceId: "",
    idEdited: false,
    credentialEdited: false,
  };
}

export function ModelConnectionForm(props: ModelConnectionFormProps): React.JSX.Element {
  const {
    bridge,
    providers,
    initialProvider = null,
    onSaved,
    onCancel,
    onBusyChange,
    onDirtyChange,
    submitLabel = "验证并保存",
    testLabel,
    notice,
    formId,
    hideActions = false,
  } = props;
  const [initial] = useState(() => initialFormState(props));
  const [presetId, setPresetId] = useState(initial.presetId);
  const [id, setId] = useState(initial.id);
  const [idEdited, setIdEdited] = useState(initial.idEdited);
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl);
  const [workspaceId, setWorkspaceId] = useState(initial.workspaceId);
  const [apiType, setApiType] = useState<WorkerModelApi>(initial.api);
  const [credentialProviderId, setCredentialProviderId] = useState(initial.credentialProviderId);
  const [credentialEdited, setCredentialEdited] = useState(initial.credentialEdited);
  const [credentialCapability, setCredentialCapability] = useState<ModelCredentialCapability>(
    initial.credentialCapability,
  );
  const [enabled, setEnabled] = useState(initial.enabled);
  const [models, setModels] = useState<ModelDefinition[]>(initial.models);
  const [model, setModel] = useState(initial.model);
  const [manualImage, setManualImage] = useState(initial.manualImage);
  const [secret, setSecret] = useState("");
  const [secretVisible, setSecretVisible] = useState(false);
  const [credentials, setCredentials] = useState<DesktopCredentialStatus | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredModel[] | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [filter, setFilter] = useState("");
  const [validation, setValidation] = useState<ModelDraftValidationResult | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [credentialToRemove, setCredentialToRemove] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const priorCapabilityRef = useRef<ModelCredentialCapability>(
    initial.credentialCapability === "none" ? "main_only" : initial.credentialCapability,
  );
  const discoveryGeneration = useRef(0);
  const credentialGeneration = useRef(0);
  const [sessionSavedSlots, setSessionSavedSlots] = useState<ReadonlySet<string>>(() => new Set());
  const dirty =
    secret !== "" ||
    presetId !== initial.presetId ||
    id !== initial.id ||
    baseUrl !== initial.baseUrl ||
    workspaceId !== initial.workspaceId ||
    apiType !== initial.api ||
    credentialProviderId !== initial.credentialProviderId ||
    credentialCapability !== initial.credentialCapability ||
    enabled !== initial.enabled ||
    model !== initial.model ||
    manualImage !== initial.manualImage ||
    JSON.stringify(models) !== JSON.stringify(initial.models);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const baseId = useId();
  const modelInputId = `${baseId}-model-id`;
  const datalistId = `${baseId}-model-options`;
  const toast = useToast();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      discoveryGeneration.current += 1;
    };
  }, []);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    let active = true;
    const generation = credentialGeneration.current;
    if (!bridge) {
      setCredentials(null);
      return () => {
        active = false;
      };
    }
    void credentialStatus(bridge)
      .then((status) => {
        // Never overwrite a newer local save/remove with an older in-flight read.
        if (active && generation === credentialGeneration.current) setCredentials(status);
      })
      .catch(() => {
        if (active && generation === credentialGeneration.current) setCredentials(null);
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  function setWorking(next: boolean): void {
    setBusy(next);
    onBusyChange?.(next);
  }

  function resetDiscovery(): void {
    discoveryGeneration.current += 1;
    setDiscovered(null);
    setDiscoverError(null);
    setDiscovering(false);
    setFilter("");
  }

  function clearTransientFeedback(): void {
    setValidation(null);
    setFormError(null);
    setConfirm(null);
  }

  function clearTypedKey(): void {
    setSecret("");
    setSecretVisible(false);
  }

  const effectiveId = id.trim();
  const effectiveCredentialId = credentialProviderId.trim() || effectiveId;
  const authenticated = credentialCapability !== "none";
  const credentialIds = new Set(
    (credentials?.providers ?? [])
      .filter((item) => item.kind === "model")
      .map((item) => item.providerId),
  );
  const saved =
    credentialIds.has(effectiveCredentialId) || sessionSavedSlots.has(effectiveCredentialId);
  const canStoreSecret = Boolean(bridge) && credentials?.secureStorageAvailable !== false;
  const sharedProviders = authenticated
    ? providers
        .filter(
          (provider) =>
            provider.credentialProviderId === effectiveCredentialId &&
            provider.id !== initialProvider?.id &&
            provider.credentialCapability !== "none",
        )
        .map((provider) => provider.id)
    : [];
  const keyImpact = sharedProviders.length
    ? `其他使用该密钥的服务商：${sharedProviders.join("、")}。`
    : "";

  const targetInModels = models.find((item) => item.id.trim() === model.trim());
  const imageChecked = targetInModels ? declaredImageSupport(targetInModels) : manualImage;

  function resolveBaseUrlInput(): string {
    let value = baseUrl.trim();
    if (value.includes("{WorkspaceId}") && workspaceId.trim()) {
      value = value.replace("{WorkspaceId}", workspaceId.trim());
    }
    return providerBaseUrl(value);
  }

  function applyPreset(nextPresetId: string): void {
    clearTypedKey();
    resetDiscovery();
    clearTransientFeedback();
    const preset = PROVIDER_PRESETS.find((item) => item.id === nextPresetId);
    if (preset) {
      const nextId = initialProvider ? initialProvider.id : uniqueProviderId(preset.id, providers);
      setPresetId(preset.id);
      setId(nextId);
      setIdEdited(false);
      setBaseUrl(preset.baseUrl);
      setWorkspaceId("");
      setApiType(preset.api);
      setCredentialProviderId(nextId);
      setCredentialEdited(false);
      if (!initialProvider) setCredentialCapability("main_only");
      setEnabled(true);
      const nextModels = cloneModels(preset.models);
      setModels(nextModels);
      setModel(preferredPresetModel(nextModels));
      setManualImage(false);
      return;
    }
    const nextId = initialProvider ? initialProvider.id : uniqueProviderId("custom", providers);
    setPresetId(CUSTOM_PRESET_ID);
    setId(nextId);
    setIdEdited(false);
    setBaseUrl("");
    setWorkspaceId("");
    setApiType("openai-completions");
    setCredentialProviderId(nextId);
    setCredentialEdited(false);
    if (!initialProvider) setCredentialCapability("main_only");
    setEnabled(true);
    setModels([{ id: "", input: ["text"] }]);
    setModel("");
    setManualImage(false);
  }

  function changeBaseUrl(value: string): void {
    setBaseUrl(value);
    resetDiscovery();
    clearTransientFeedback();
    if (!idEdited && !initialProvider) {
      const nextId = uniqueProviderId(suggestBaseProviderId(presetId, value), providers);
      setId(nextId);
      if (!credentialEdited) setCredentialProviderId(nextId);
    }
  }

  function changeId(value: string): void {
    setId(value);
    setIdEdited(true);
    if (!credentialEdited) setCredentialProviderId(value.trim());
    resetDiscovery();
    clearTransientFeedback();
  }

  function toggleNoKey(noKey: boolean): void {
    clearTypedKey();
    resetDiscovery();
    clearTransientFeedback();
    if (noKey) {
      if (credentialCapability !== "none") priorCapabilityRef.current = credentialCapability;
      setCredentialCapability("none");
    } else {
      setCredentialCapability(priorCapabilityRef.current === "scoped" ? "scoped" : "main_only");
    }
  }

  function toggleImage(checked: boolean): void {
    clearTransientFeedback();
    const target = model.trim();
    const existingIndex = models.findIndex((item) => item.id.trim() === target);
    if (existingIndex >= 0) {
      setModels((current) =>
        current.map((item, index) =>
          index === existingIndex
            ? { ...item, input: checked ? ["text", "image"] : ["text"] }
            : item,
        ),
      );
    } else {
      setManualImage(checked);
    }
  }

  function handleModelsChange(nextModels: ModelDefinition[]): void {
    if (models.length === 1 && nextModels.length === 1 && model.trim() === models[0]?.id.trim()) {
      setModel(nextModels[0]?.id ?? "");
    }
    setModels(nextModels);
    setValidation(null);
    setFormError(null);
  }

  function pickDiscovered(item: DiscoveredModel): void {
    setModel(item.id);
    setModels((current) => {
      const index = current.findIndex((entry) => entry.id.trim() === item.id);
      if (index >= 0) {
        return current.map((entry, entryIndex) =>
          entryIndex === index
            ? {
                ...entry,
                ...(item.name && !entry.name ? { name: item.name } : {}),
                ...(item.contextWindow && !entry.contextWindow
                  ? { contextWindow: item.contextWindow }
                  : {}),
                ...(item.maxTokens && !entry.maxTokens ? { maxTokens: item.maxTokens } : {}),
              }
            : entry,
        );
      }
      const picked: ModelDefinition = {
        id: item.id,
        input: ["text"],
        ...(item.name ? { name: item.name } : {}),
        ...(item.contextWindow ? { contextWindow: item.contextWindow } : {}),
        ...(item.maxTokens ? { maxTokens: item.maxTokens } : {}),
      };
      const emptyIndex = current.findIndex((entry) => entry.id.trim() === "");
      return emptyIndex === -1
        ? [...current, picked]
        : current.map((entry, entryIndex) => (entryIndex === emptyIndex ? picked : entry));
    });
    clearTransientFeedback();
  }

  function storedKeyAvailable(): boolean {
    if (!authenticated) return true;
    if (saved || sessionSavedSlots.has(effectiveCredentialId)) return true;
    // When credential status could not be loaded, let the control plane's
    // credential bridge give the authoritative credential_missing result.
    return credentials === null && Boolean(effectiveCredentialId);
  }

  function storedTargetChanged(normalizedBaseUrl: string): boolean {
    if (!initialProvider) return credentialEdited || sharedProviders.length > 0;
    return (
      initialProvider.baseUrl.replace(/\/$/, "") !== normalizedBaseUrl ||
      initialProvider.credentialProviderId !== effectiveCredentialId ||
      initialProvider.credentialCapability === "none"
    );
  }

  async function fetchDiscovered(confirmed = false): Promise<void> {
    setDiscoverError(null);
    setFormError(null);
    let normalizedBaseUrl: string;
    try {
      normalizedBaseUrl = resolveBaseUrlInput();
    } catch (cause) {
      setDiscoverError(apiErrorMessage(cause));
      return;
    }
    const typedKey = authenticated ? secret.trim() : "";
    const hasStored = storedKeyAvailable();
    if (authenticated && !typedKey && !hasStored) {
      setDiscoverError("请先填写 API Key，或勾选无需 API Key");
      return;
    }
    const needsTargetConfirm =
      !confirmed &&
      !typedKey &&
      authenticated &&
      (credentialIds.has(effectiveCredentialId) ||
        credentials === null ||
        Boolean(initialProvider)) &&
      storedTargetChanged(normalizedBaseUrl);
    if (needsTargetConfirm) {
      setDiscoveryConfirm(true);
      return;
    }
    await runDiscoveryRequest(normalizedBaseUrl, typedKey);
  }

  const [discoveryConfirm, setDiscoveryConfirm] = useState(false);

  async function runDiscoveryRequest(normalizedBaseUrl: string, typedKey: string): Promise<void> {
    const request: ModelDiscoveryRequest = { baseUrl: normalizedBaseUrl, api: apiType };
    if (typedKey) request.secret = typedKey;
    else if (authenticated) request.credentialProviderId = effectiveCredentialId;
    const generation = ++discoveryGeneration.current;
    setDiscovering(true);
    setFormError(null);
    try {
      const result = await api.discoverModels(request);
      if (!mountedRef.current || generation !== discoveryGeneration.current) return;
      if (result.ok) {
        setDiscovered(result.models);
        setDiscoverError(null);
      } else {
        setDiscoverError(result.error?.message ?? "服务商没有返回模型列表");
      }
    } catch (cause) {
      if (!mountedRef.current || generation !== discoveryGeneration.current) return;
      setDiscoverError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current && generation === discoveryGeneration.current) {
        setDiscovering(false);
      }
    }
  }

  interface PreparedFlow {
    id: string;
    model: string;
    body: ModelProviderUpsert;
    declaredImage: boolean;
    typedKey: string;
  }

  function prepareFlow(): PreparedFlow {
    let draftId = effectiveId;
    let credentialId = effectiveCredentialId;
    if (!initialProvider && !idEdited && providers.some((provider) => provider.id === draftId)) {
      draftId = uniqueProviderId(suggestBaseProviderId(presetId, baseUrl), providers);
      if (!credentialEdited) credentialId = draftId;
      setId(draftId);
      if (!credentialEdited) setCredentialProviderId(draftId);
    }
    const normalized = buildNormalizedConnection({
      id: draftId,
      baseUrl,
      api: apiType,
      credentialProviderId: credentialId,
      credentialCapability: credentialCapability ?? "main_only",
      enabled,
      models,
      model,
      manualImage,
      presetId,
      workspaceId,
      idEdited,
      credentialEdited,
    });
    if (normalized.id !== draftId && !credentialEdited && credentialId === draftId) {
      normalized.body.credentialProviderId = normalized.id;
    }
    const typedKey = normalized.body.credentialCapability !== "none" ? secret.trim() : "";
    if (typedKey) {
      if (!bridge || credentials?.secureStorageAvailable === false) {
        throw new Error("请在安全存储可用的桌面应用中保存 API Key，或勾选无需 API Key");
      }
      if (typedKey.length < 8 || typedKey.length > 16384) {
        throw new Error("API Key 长度应为 8 至 16384 个字符");
      }
    } else if (normalized.body.credentialCapability !== "none" && !storedKeyAvailable()) {
      throw new Error("请填写 API Key，或勾选无需 API Key");
    }
    return { ...normalized, typedKey };
  }

  async function runConnectionFlow(mode: "save" | "test", confirmed = false): Promise<void> {
    setFormError(null);
    setConfirm(null);
    let flow: PreparedFlow;
    try {
      flow = prepareFlow();
    } catch (cause) {
      setFormError(errorMessage(cause));
      return;
    }
    const normalizedBaseUrl = flow.body.baseUrl;
    if (!confirmed && flow.body.credentialCapability !== "none") {
      if (
        flow.typedKey &&
        (saved ||
          sessionSavedSlots.has(flow.body.credentialProviderId) ||
          sharedProviders.length > 0 ||
          (!credentials &&
            Boolean(initialProvider) &&
            flow.body.credentialProviderId === initialProvider?.credentialProviderId))
      ) {
        setConfirm({ mode, kind: "replace-key" });
        return;
      }
      if (
        !flow.typedKey &&
        (credentialIds.has(flow.body.credentialProviderId) ||
          credentials === null ||
          Boolean(initialProvider)) &&
        storedTargetChanged(normalizedBaseUrl)
      ) {
        setConfirm({ mode, kind: "stored-target" });
        return;
      }
    }

    setWorking(true);
    let writtenSlot: string | undefined;
    try {
      const validationRequest: Parameters<typeof validateModelDraft>[0] = {
        provider: flow.body,
        model: flow.model,
        probeTools: true,
        probeImage: flow.declaredImage,
      };
      if (flow.typedKey) validationRequest.secret = flow.typedKey;
      else if (flow.body.credentialCapability !== "none") {
        validationRequest.credentialProviderId = flow.body.credentialProviderId;
      }
      const result = await validateModelDraft(validationRequest);
      if (!mountedRef.current) return;
      setValidation(result);
      if (!result.ok) {
        setFormError(result.error?.message ?? "模型验证失败，请检查服务商配置与 API Key 后重试");
        return;
      }
      if (mode === "test") {
        toast.success("连接验证通过");
        return;
      }

      const body: ModelProviderUpsert = { ...flow.body };
      if (flow.typedKey && bridge) {
        let slot = body.credentialProviderId;
        if (
          initialProvider &&
          initialProvider.credentialProviderId === slot &&
          initialProvider.baseUrl !== body.baseUrl &&
          initialProvider.credentialCapability !== "none"
        ) {
          slot = uniqueCredentialSlot(slot, providers);
        }
        const status = await bridge.credentials.save({
          kind: "model",
          providerId: slot,
          secret: flow.typedKey,
        });
        writtenSlot = slot;
        credentialGeneration.current += 1;
        setSessionSavedSlots((current) => new Set(current).add(slot));
        if (mountedRef.current) {
          setCredentials(status);
          setCredentialProviderId(slot);
          if (slot !== flow.id) setCredentialEdited(true);
          clearTypedKey();
        }
        body.credentialProviderId = slot;
      }
      const provider = await api.upsertModelProvider(flow.id, body);
      if (!mountedRef.current) return;
      await onSaved({
        id: flow.id,
        model: flow.model,
        body,
        provider,
        validation: result,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      const message = errorMessage(cause);
      setFormError(
        writtenSlot
          ? `API Key 已写入安全存储（${writtenSlot}），后续配置未完成；留空密钥重试即可。${message}`
          : message,
      );
    } finally {
      if (mountedRef.current) setWorking(false);
    }
  }

  async function removeSavedCredential(): Promise<void> {
    if (!bridge) return;
    setWorking(true);
    setConfirmError(null);
    try {
      const next = await bridge.credentials.remove("model", effectiveCredentialId);
      credentialGeneration.current += 1;
      setSessionSavedSlots((current) => {
        const next = new Set(current);
        next.delete(effectiveCredentialId);
        return next;
      });
      if (!mountedRef.current) return;
      setCredentials(next);
      setCredentialToRemove(false);
      resetDiscovery();
      setValidation(null);
      toast.success(`已删除 ${effectiveCredentialId} 的已保存密钥`);
    } catch (cause) {
      if (mountedRef.current) setConfirmError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setWorking(false);
    }
  }

  const httpBaseUrl = URL.canParse(baseUrl.trim()) && new URL(baseUrl.trim()).protocol === "http:";
  const shortLabels: Record<string, string> = {
    deepseek: "DeepSeek",
    qwen: "通义千问",
    zhipu: "智谱 GLM",
    moonshot: "Kimi",
  };
  const presetChoices = [
    ...PROVIDER_PRESETS.map((preset) => ({
      id: preset.id,
      label: shortLabels[preset.id] ?? preset.label,
      fullLabel: preset.label,
    })),
    { id: CUSTOM_PRESET_ID, label: "自定义", fullLabel: "自定义服务商（手填 Base URL）" },
  ];
  const suggestionIds = Array.from(
    new Set(
      [
        ...models.map((item) => item.id.trim()),
        ...(discovered ?? []).map((item) => item.id.trim()),
      ].filter(Boolean),
    ),
  );
  const query = filter.trim().toLowerCase();
  const visibleDiscovered = (discovered ?? []).filter(
    (item) =>
      !query || item.id.toLowerCase().includes(query) || item.name?.toLowerCase().includes(query),
  );

  useEffect(() => {
    if (!formError && !validation) return;
    feedbackRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [formError, validation]);

  return (
    <form
      id={formId}
      className="mcf"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void runConnectionFlow("save");
      }}
    >
      {notice}

      {!initialProvider && (
        <div className="mcf-presets" role="group" aria-label="服务商预设">
          {presetChoices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              className={`mcf-chip${presetId === choice.id ? " active" : ""}`}
              aria-pressed={presetId === choice.id}
              title={choice.fullLabel}
              data-testid={`model-preset-${choice.id}`}
              disabled={busy}
              onClick={() => applyPreset(choice.id)}
            >
              <span className="mc-preset-icon" aria-hidden="true">
                {presetIcon(choice.id)}
              </span>
              <span>{choice.label}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mcf-grid sp-form-grid">
        <label className="field span-2">
          <span>Base URL</span>
          <input
            className="input"
            aria-label="Base URL"
            data-testid="model-base-url"
            placeholder="https://api.example.com/v1"
            value={baseUrl}
            disabled={busy}
            spellCheck={false}
            onChange={(event) => changeBaseUrl(event.target.value)}
          />
          <small className="muted">
            {httpBaseUrl
              ? "当前使用 HTTP：API Key 与请求内容会明文传输，请只在可信网络或本机环境中使用。"
              : "支持 HTTP 与 HTTPS；内网或本机网关可填写 HTTP 地址。"}
          </small>
        </label>

        {baseUrl.includes("{WorkspaceId}") && (
          <label className="field span-2">
            <span>百炼业务空间 ID</span>
            <input
              className="input"
              aria-label="百炼业务空间 ID"
              data-testid="model-workspace-id"
              value={workspaceId}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => {
                setWorkspaceId(event.target.value);
                resetDiscovery();
                clearTransientFeedback();
              }}
            />
            <small className="muted">API Key 必须与所选业务空间所在地域一致。</small>
          </label>
        )}

        <div className="field span-2">
          <div className="mc-key-head">
            <strong>{authenticated ? "API Key" : "无鉴权"}</strong>
            {authenticated && saved && <span className="pill ok">已保存密钥</span>}
            <label className="mc-check sp-check">
              <input
                type="checkbox"
                data-testid="model-no-key"
                checked={!authenticated}
                disabled={busy}
                onChange={(event) => toggleNoKey(event.target.checked)}
              />
              <span>无需 API Key</span>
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
                  aria-label="API Key"
                  data-testid="model-secret"
                  disabled={!canStoreSecret || busy}
                  placeholder={saved ? "留空沿用已保存的密钥" : "粘贴 API Key"}
                  spellCheck={false}
                  onChange={(event) => {
                    // Key changes invalidate a fetched model list and prior probes.
                    setSecret(event.target.value);
                    resetDiscovery();
                    clearTransientFeedback();
                  }}
                />
                <button
                  type="button"
                  className="ibtn"
                  aria-label={secretVisible ? "隐藏密钥" : "显示密钥"}
                  title={secretVisible ? "隐藏密钥" : "显示密钥"}
                  disabled={busy}
                  onClick={() => setSecretVisible((current) => !current)}
                >
                  {secretVisible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                </button>
              </div>
              <small className="muted">
                {!bridge
                  ? "当前环境无法写入系统密钥库；本地免密网关可勾选「无需 API Key」，或跳过稍后配置。"
                  : credentials?.secureStorageAvailable === false
                    ? "系统安全存储当前不可用，暂时不能保存新密钥。"
                    : "验证通过后才会写入系统安全存储；留空则沿用已保存的密钥。"}
              </small>
            </>
          ) : (
            <small className="muted">
              无需 API Key 的网关目前只能通过本机隧道访问，不能用于直连
              Worker；请求不读取也不发送密钥。
            </small>
          )}
        </div>

        <div className="field span-2">
          <label className="mc-label" htmlFor={modelInputId}>
            模型 ID
          </label>
          <div className="mc-model-row">
            <input
              id={modelInputId}
              className="input"
              aria-label="模型 ID"
              data-testid="model-id-input"
              list={datalistId}
              value={model}
              disabled={busy}
              placeholder="手填模型 ID，或获取模型列表后点选"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                const nextModel = event.target.value;
                setModel(nextModel);
                setModels((current) =>
                  current.length === 1
                    ? current.map((item, index) =>
                        index === 0 ? { ...item, id: nextModel } : item,
                      )
                    : current,
                );
                setValidation(null);
                setFormError(null);
              }}
            />
            <datalist id={datalistId}>
              {suggestionIds.map((value) => (
                <option key={value} value={value} />
              ))}
            </datalist>
            <button
              type="button"
              className="btn secondary mc-discover-btn"
              data-testid="model-discover-button"
              disabled={discovering || busy}
              onClick={() => void fetchDiscovered()}
            >
              <CloudDownload aria-hidden="true" />
              {discovering ? "获取中…" : discovered ? "重新获取" : "获取模型列表"}
            </button>
          </div>
          <div className="mc-image-line">
            <label className="mc-check sp-check">
              <input
                type="checkbox"
                checked={imageChecked}
                disabled={busy}
                onChange={(event) => toggleImage(event.target.checked)}
              />
              <span>支持图片输入</span>
            </label>
            <span className="mc-hint">此处为声明；验证时会实测工具调用，勾选后还会实测图片。</span>
          </div>
        </div>
      </div>

      {discoverError && (
        <p className="notice warn mc-discover-error" role="alert">
          没有获取到模型列表：{discoverError}。可以继续手动填写模型 ID。
        </p>
      )}

      {discovered !== null && (
        <div
          className="mc-discovered"
          data-testid="model-discovered-list"
          role="region"
          aria-label="已获取的模型"
        >
          <div className="mc-discovered-head">
            <span>
              {discovered.length
                ? `已获取 ${discovered.length} 个模型，点击填入`
                : "服务商返回了空的模型列表，请手动填写模型 ID"}
            </span>
            {discovered.length > FILTERABLE_COUNT && (
              <input
                type="search"
                className="input mc-filter"
                aria-label="筛选已获取的模型"
                placeholder="筛选模型"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            )}
          </div>
          {visibleDiscovered.length > 0 && (
            <div className="mc-discovered-list">
              {visibleDiscovered.map((item, index) => {
                const selected = item.id === model.trim();
                const limits = [
                  item.contextWindow ? `${formatTokens(item.contextWindow)} 上下文` : "",
                  item.maxTokens ? `${formatTokens(item.maxTokens)} 输出` : "",
                ].filter(Boolean);
                return (
                  <button
                    type="button"
                    key={item.id}
                    className={`mc-pick${selected ? " selected" : ""}`}
                    data-testid={`model-discovered-item-${index}`}
                    data-model-id={item.id}
                    aria-pressed={selected}
                    disabled={busy}
                    onClick={() => pickDiscovered(item)}
                  >
                    <span className="mc-pick-id">{item.id}</span>
                    {item.name && item.name !== item.id && (
                      <span className="mc-pick-meta">{item.name}</span>
                    )}
                    {limits.length > 0 && (
                      <span className="mc-pick-meta">{limits.join(" · ")}</span>
                    )}
                    {selected && <Check aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          )}
          {discovered.length > 0 && visibleDiscovered.length === 0 && (
            <p className="mc-hint">没有匹配「{filter.trim()}」的模型，可直接手填模型 ID。</p>
          )}
        </div>
      )}

      <details className="mc-advanced">
        <summary>高级设置</summary>
        <div className="mc-advanced-body">
          <div className="mcf-grid sp-form-grid">
            <label className="field">
              <span>服务商 ID</span>
              <input
                className="input"
                aria-label="服务商 ID"
                value={id}
                disabled={Boolean(initialProvider) || busy}
                spellCheck={false}
                onChange={(event) => changeId(event.target.value)}
              />
              <small className="muted">已按服务商或地址自动生成，通常无需修改。</small>
            </label>
            <label className="field">
              <span>API 类型</span>
              <Select
                aria-label="API 类型"
                value={apiType}
                disabled={busy}
                onChange={(event) => {
                  setApiType(event.target.value as WorkerModelApi);
                  resetDiscovery();
                  clearTransientFeedback();
                }}
              >
                <option value="openai-completions">OpenAI 兼容</option>
                <option value="anthropic-messages">Anthropic Messages</option>
              </Select>
            </label>
            {authenticated && (
              <>
                <label className="field">
                  <span>直连 Worker 时的密钥用法</span>
                  <Select
                    aria-label="直连 Worker 时的密钥用法"
                    value={credentialCapability}
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.value as ModelCredentialCapability;
                      priorCapabilityRef.current = next;
                      clearTypedKey();
                      setCredentialCapability(next);
                      resetDiscovery();
                      clearTransientFeedback();
                    }}
                  >
                    <option value="main_only">只用主密钥</option>
                    <option value="scoped">可签发子密钥</option>
                  </Select>
                  <small className="muted">
                    直连 Worker
                    时：选「可签发子密钥」只有随时可吊销的子密钥会交给远程进程，主密钥仍留在这台电脑；选「只用主密钥」则会把主密钥交给云端进程使用。
                  </small>
                </label>
                <label className="field">
                  <span>密钥名称（密钥引用 ID）</span>
                  <input
                    className="input"
                    aria-label="密钥名称（密钥引用 ID）"
                    value={credentialProviderId}
                    disabled={busy}
                    placeholder={id || "默认与服务商 ID 相同"}
                    spellCheck={false}
                    onChange={(event) => {
                      clearTypedKey();
                      setCredentialEdited(true);
                      setCredentialProviderId(event.target.value);
                      resetDiscovery();
                      clearTransientFeedback();
                    }}
                  />
                  <small className="muted">
                    {keyImpact ||
                      "仅当多个服务商共用同一份已保存密钥时才需要修改，通常保持默认即可。"}
                  </small>
                </label>
              </>
            )}
          </div>

          <div className="mc-advanced-row">
            <div>
              <strong>启用此配置</strong>
              <p className="mc-hint">停用后不会出现在默认模型的选择列表里。</p>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={enabled}
              aria-label="启用此服务商配置"
              disabled={busy}
              onClick={() => setEnabled((current) => !current)}
            />
          </div>

          {saved && canStoreSecret && authenticated && (
            <div>
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => {
                  setConfirmError(null);
                  setCredentialToRemove(true);
                }}
              >
                删除已保存的密钥
              </button>
            </div>
          )}

          <ProviderModels
            models={models}
            onChange={handleModelsChange}
            idLabel="模型列表中的模型 ID"
          />
        </div>
      </details>

      <div className="mc-feedback" ref={feedbackRef}>
        {validation?.ok && (
          <ModelCapabilityResult
            result={validation}
            declaredImage={imageChecked}
            fallbackModel={model.trim()}
          />
        )}

        {formError && <ErrorState title="验证或保存未完成" message={formError} />}
      </div>

      {!hideActions && (
        <div className="sp-actions">
          <button
            type="button"
            className="btn primary"
            data-testid="model-validate-save"
            disabled={busy}
            onClick={() => void runConnectionFlow("save")}
          >
            {busy ? "正在验证并保存…" : submitLabel}
          </button>
          {testLabel && (
            <button
              type="button"
              className="btn secondary"
              data-testid="model-test-only"
              disabled={busy}
              onClick={() => void runConnectionFlow("test")}
            >
              {testLabel}
            </button>
          )}
          {onCancel && (
            <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>
              取消
            </button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.kind === "replace-key" ? "确认保存新密钥？" : "确认沿用已有密钥？"}
        description={
          confirm?.kind === "replace-key"
            ? `将为 ${baseUrl.trim()} 更新引用 ${effectiveCredentialId} 中的密钥，验证通过后写入安全存储。${keyImpact || "同一引用中的旧密钥将被替换。"}`
            : `将向 ${baseUrl.trim()} 发送引用 ${effectiveCredentialId} 对应的已保存密钥以测试连接。请确认该地址可信。${keyImpact}`
        }
        confirmLabel={confirm?.mode === "test" ? "确认并测试" : "确认并继续"}
        busy={busy}
        onConfirm={() => {
          if (confirm) void runConnectionFlow(confirm.mode, true);
        }}
        onCancel={() => setConfirm(null)}
      />

      <ConfirmDialog
        open={discoveryConfirm}
        title="确认获取模型列表？"
        description={`将向 ${baseUrl.trim()} 发送引用 ${effectiveCredentialId} 对应的已保存密钥以读取模型列表。请确认该地址可信。${keyImpact}`}
        confirmLabel="确认获取"
        busy={discovering}
        onConfirm={() => {
          setDiscoveryConfirm(false);
          try {
            const normalized = resolveBaseUrlInput();
            void runDiscoveryRequest(normalized, authenticated ? secret.trim() : "");
          } catch (cause) {
            setDiscoverError(apiErrorMessage(cause));
          }
        }}
        onCancel={() => setDiscoveryConfirm(false)}
      />

      <ConfirmDialog
        open={credentialToRemove}
        title="删除长期密钥？"
        description={`将删除系统安全存储中 ${effectiveCredentialId} 的 API Key。${keyImpact}`}
        confirmLabel="删除密钥"
        danger
        busy={busy}
        error={confirmError}
        onConfirm={() => void removeSavedCredential()}
        onCancel={() => {
          setCredentialToRemove(false);
          setConfirmError(null);
        }}
      />
    </form>
  );
}

export function ModelCapabilityResult({
  result,
  declaredImage,
  fallbackModel,
}: {
  result: Pick<ModelDraftValidationResult, "ok" | "model" | "supportsImage" | "latencyMs"> &
    Partial<Pick<ModelDraftValidationResult, "toolsVerified" | "imageVerified">>;
  declaredImage?: boolean | undefined;
  fallbackModel?: string | undefined;
}): React.JSX.Element {
  const imageDeclared = declaredImage ?? result.supportsImage;
  const lines = capabilitySummaryLines({
    supportsImage: imageDeclared,
    toolsVerified: result.toolsVerified,
    imageVerified: result.imageVerified,
  });
  return (
    <div className="notice ok mc-result" data-testid="model-validation-result" role="status">
      <div className="mc-result-head">
        <CircleCheck aria-hidden="true" />
        <strong>
          连接验证通过{result.model || fallbackModel ? ` · ${result.model ?? fallbackModel}` : ""}
        </strong>
        {result.latencyMs !== null && result.latencyMs !== undefined && (
          <span className="mc-hint">响应 {result.latencyMs} ms</span>
        )}
      </div>
      <div className="mc-result-pills">
        <span className={`pill ${lines.toolsTone === "muted" ? "" : lines.toolsTone}`}>
          {lines.tools}
        </span>
        <span className={`pill ${lines.imageTone === "muted" ? "" : lines.imageTone}`}>
          {lines.image}
        </span>
      </div>
      {result.toolsVerified === false && (
        <p className="mc-warn">工具调用探测未通过，依赖 Agent 工具的任务可能无法执行。</p>
      )}
      {result.imageVerified === false && (
        <p className="mc-warn">图片输入探测未通过，请勿用于需要读取屏幕截图的虚拟机任务。</p>
      )}
      {!imageDeclared && result.imageVerified !== true && (
        <p className="mc-hint">当前按文本模型使用；桌面截图任务需要实际支持图片输入的模型。</p>
      )}
    </div>
  );
}

export function validateSavedProviderModel(
  provider: ModelProviderView,
  model: string,
): Promise<ModelDraftValidationResult> {
  const body = providerViewToUpsert(provider);
  const definition = provider.models.find((item) => item.id === model);
  return validateModelDraft({
    provider: body,
    model,
    ...(provider.credentialCapability !== "none"
      ? { credentialProviderId: provider.credentialProviderId }
      : {}),
    probeTools: true,
    probeImage: declaredImageSupport(definition),
  });
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

function presetIcon(id: string): React.JSX.Element {
  switch (id) {
    case "deepseek":
      return <Sparkles aria-hidden="true" />;
    case "qwen":
      return <Cloud aria-hidden="true" />;
    case "zhipu":
      return <Bot aria-hidden="true" />;
    case "moonshot":
      return <Moon aria-hidden="true" />;
    default:
      return <Wrench aria-hidden="true" />;
  }
}
