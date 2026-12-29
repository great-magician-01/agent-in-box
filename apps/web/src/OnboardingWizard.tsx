/* eslint-disable react-hooks/set-state-in-effect -- initial storage and credential snapshots load on entry */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CircleCheck,
  Cloud,
  Eye,
  EyeOff,
  FolderOpen,
  Moon,
  Sparkles,
  Wrench,
} from "lucide-react";
import type {
  DesktopBridge,
  ModelInputModality,
  ModelValidationResult,
  OnboardingCompleteResult,
  OnboardingState,
  StorageValidation,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import { api, ApiRequestError } from "./api";
import { chooseDirectory, credentialStatus } from "./desktop";
import { DATA_ROOT_SOURCE_LABELS, formatBytes } from "./format";
import { Select } from "./Select";
import { ErrorState, LoadingState } from "./ui";
import { CUSTOM_PRESET_ID, DEFAULT_PRESET_ID, PROVIDER_PRESETS } from "./provider-presets";

interface OnboardingWizardProps {
  initialState: OnboardingState;
  bridge: DesktopBridge | null;
  onCompleted(result: OnboardingCompleteResult): void;
}

const PROVIDER_OPTIONS = [
  ...PROVIDER_PRESETS.map((provider) => ({ id: provider.id, label: provider.label })),
  { id: CUSTOM_PRESET_ID, label: "自定义" },
];

const AUTO_TIMELINE = [
  "检查电脑是否支持虚拟化",
  "下载并校验 VM 组件与 Linux 镜像",
  "创建、启动并初始化虚拟机",
  "连接 Agent，准备完成后即可执行任务",
];

export function OnboardingWizard({
  initialState,
  bridge,
  onCompleted,
}: OnboardingWizardProps): React.JSX.Element {
  const [step, setStep] = useState<"storage" | "model">("storage");
  const [dataRoot, setDataRoot] = useState(initialState.dataRoot);
  const [storage, setStorage] = useState<StorageValidation | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const savedProviderId = initialState.preferredModelProvider;
  const initialProviderId = PROVIDER_OPTIONS.some((provider) => provider.id === savedProviderId)
    ? (savedProviderId ?? DEFAULT_PRESET_ID)
    : DEFAULT_PRESET_ID;
  const [providerId, setProviderId] = useState(initialProviderId);
  const initialPreset = PROVIDER_PRESETS.find((provider) => provider.id === initialProviderId);
  const [model, setModel] = useState(initialPreset ? preferredModel(initialPreset.models) : "");
  const [workspaceId, setWorkspaceId] = useState("");
  const [secret, setSecret] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [customProviderId, setCustomProviderId] = useState("custom");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiType, setApiType] = useState<WorkerModelApi>("openai-completions");
  const [supportsImage, setSupportsImage] = useState(true);
  const [knownCredentials, setKnownCredentials] = useState<string[]>([]);
  const [validation, setValidation] = useState<ModelValidationResult | null>(null);
  const [validating, setValidating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const storageValidationGeneration = useRef(0);

  function resetValidation(): void {
    setValidation(null);
    setError(null);
  }

  const validateStorage = useCallback(async (value: string) => {
    const input = value.trim();
    const generation = ++storageValidationGeneration.current;
    setStorageBusy(true);
    setError(null);
    try {
      const result = await api.validateStorage(input);
      if (generation !== storageValidationGeneration.current) return;
      setStorage(result);
      if (result.ok) setDataRoot(result.resolvedPath);
      if (!result.ok) setError(result.errors.join("；") || "目录不可用");
    } catch (reason) {
      if (generation !== storageValidationGeneration.current) return;
      setStorage(null);
      setError(errorMessage(reason));
    } finally {
      if (generation === storageValidationGeneration.current) setStorageBusy(false);
    }
  }, []);

  useEffect(() => {
    void validateStorage(initialState.dataRoot);
  }, [initialState.dataRoot, validateStorage]);

  useEffect(() => {
    if (!bridge) return;
    void credentialStatus(bridge)
      .then((status) =>
        setKnownCredentials(
          (status?.providers ?? [])
            .filter((item) => item.kind === "model")
            .map((item) => item.providerId),
        ),
      )
      .catch(() => undefined);
  }, [bridge]);

  async function browse(): Promise<void> {
    const selected = await chooseDirectory(bridge, {
      title: "选择 Agent-in-Box 保存目录",
      defaultPath: dataRoot,
    });
    if (!selected) return;
    setDataRoot(selected);
    setStorage(null);
    await validateStorage(selected);
  }

  function changeProvider(value: string): void {
    setProviderId(value);
    setValidation(null);
    setError(null);
    const preset = PROVIDER_PRESETS.find((provider) => provider.id === value);
    setModel(preset ? preferredModel(preset.models) : "");
  }

  async function validateAndSave(): Promise<void> {
    if (!bridge) {
      setError("请在桌面应用中配置模型，密钥需要由系统安全存储保管");
      return;
    }
    setValidating(true);
    setValidation(null);
    setError(null);
    try {
      const preset = PROVIDER_PRESETS.find((provider) => provider.id === providerId);
      const effectiveId = preset?.id ?? customProviderId.trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(effectiveId)) {
        throw new Error("Provider 标识需使用小写字母、数字、下划线或短横线");
      }
      if (!model.trim()) throw new Error("请选择或填写默认模型");
      if (preset?.baseUrl.includes("{WorkspaceId}") && !workspaceId.trim()) {
        throw new Error("请输入阿里云百炼业务空间 ID");
      }
      if (!secret && !knownCredentials.includes(effectiveId)) {
        throw new Error("请输入 API Key");
      }
      if (secret) {
        const status = await bridge.credentials.save({
          kind: "model",
          providerId: effectiveId,
          secret,
        });
        setKnownCredentials(
          status.providers.filter((item) => item.kind === "model").map((item) => item.providerId),
        );
        setSecret("");
      }
      // Presets keep their declared modalities: only a fully custom provider
      // needs the operator's image-input checkbox.
      const customInput: ModelInputModality[] = supportsImage ? ["text", "image"] : ["text"];
      const models = preset
        ? preset.models.map((item) => ({
            ...item,
            input: [...(item.input ?? ["text", "image"])] as ModelInputModality[],
          }))
        : [{ id: model.trim(), input: customInput }];
      await api.upsertModelProvider(effectiveId, {
        baseUrl: preset
          ? preset.baseUrl.replace("{WorkspaceId}", workspaceId.trim())
          : baseUrl.trim(),
        api: preset?.api ?? apiType,
        credentialProviderId: effectiveId,
        models,
        enabled: true,
      });
      const selection = { providerId: effectiveId, model: model.trim() };
      const configuration = await api.modelConfiguration();
      await api.updateModelConfiguration(
        configuration.routerLockedByEnv
          ? { worker: selection }
          : { worker: selection, router: selection },
      );
      const result = await api.validateModel({ providerId: effectiveId, model: model.trim() });
      setValidation(result);
      if (!result.ok) setError(result.error?.message ?? "模型验证失败");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setValidating(false);
    }
  }

  async function finishOnboarding(
    preferredModelProvider: string | null,
    credentialsConfigured: boolean,
  ): Promise<void> {
    if (!storage?.ok) {
      setError("请先确认保存目录可用");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await api.completeOnboarding({
        dataRoot: storage.resolvedPath,
        resourcePolicy: {
          ...initialState.resourcePolicy,
          autoStartPolicy: "when_needed",
        },
        security: initialState.security,
        displayName: initialState.localUser?.displayName ?? "本机管理员",
        preferredModelProvider,
        credentialsConfigured,
      });
      window.localStorage.setItem("agent-in-box:bootstrap-autostart", "1");
      if (!result.restartRequired) {
        await api.startBootstrap();
        window.localStorage.removeItem("agent-in-box:bootstrap-autostart");
      }
      onCompleted(result);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSubmitting(false);
    }
  }

  async function skipModelSetup(): Promise<void> {
    // Browser mode cannot persist a credential: finish onboarding without a
    // model so the user can configure it in the desktop app later.
    await finishOnboarding(null, false);
  }

  async function submit(): Promise<void> {
    const verified = validation;
    if (!verified?.ok) {
      setError("请先完成模型验证");
      return;
    }
    await finishOnboarding(verified.providerId, true);
  }

  function handlePrimary(): void {
    if (step === "storage") {
      setError(null);
      setStep("model");
      return;
    }
    if (!bridge) {
      void skipModelSetup();
      return;
    }
    // One primary action: validate first, then complete with the same click path.
    if (validation?.ok) void submit();
    else void validateAndSave();
  }

  const stepNumber = step === "storage" ? 1 : 2;
  const canBrowse = bridge !== null && initialState.dataRootSource !== "environment";
  const credentialId = providerId === CUSTOM_PRESET_ID ? customProviderId.trim() : providerId;
  const hasSavedCredential = knownCredentials.includes(credentialId);
  const primaryDisabled =
    step === "storage" ? !storage?.ok || storageBusy : validating || submitting;
  const primaryLabel =
    step === "storage"
      ? "下一步：连接模型"
      : validating
        ? "正在连接并验证…"
        : submitting
          ? "正在保存并启动…"
          : !bridge
            ? "跳过，稍后在桌面应用中配置"
            : validation?.ok
              ? "完成，开始自动准备"
              : "验证并完成";

  return (
    <div className="onb">
      <div className="onb-top">
        <div className="auth-brand">
          <img className="auth-logo" src="/logo.svg" alt="" width={28} height={28} />
          <span>Agent-in-Box</span>
        </div>
        <div className="stepper" role="group" aria-label="设置进度">
          <button
            type="button"
            className={`step${step === "model" ? " done" : " now"}`}
            aria-current={step === "storage" ? "step" : undefined}
            disabled={step === "storage"}
            onClick={() => setStep("storage")}
          >
            <span className="step-dot" aria-hidden="true">
              {step === "model" ? <Check /> : "1"}
            </span>
            保存位置
          </button>
          <span className="step-line" aria-hidden="true" />
          <button
            type="button"
            className={`step${step === "model" ? " now" : ""}`}
            aria-current={step === "model" ? "step" : undefined}
            disabled
          >
            <span className="step-dot" aria-hidden="true">
              2
            </span>
            连接模型
          </button>
          <span className="step-line" aria-hidden="true" />
          <span className="step auto">
            <span className="step-dot" aria-hidden="true">
              <Sparkles />
            </span>
            自动准备虚拟机
          </span>
        </div>
      </div>

      <div className="onb-body">
        <div className="card onb-main">
          {step === "storage" ? (
            <div className="onb-step">
              <h1>文件保存在哪里？</h1>
              <p className="onb-sub">
                工作文件、镜像和虚拟机都会放在这个目录。直接用推荐目录即可。
              </p>
              <div className="dir-pick">
                <label className="field">
                  <span>保存目录</span>
                  {canBrowse ? (
                    <div className="input-affix">
                      <input
                        className="input"
                        value={dataRoot}
                        onChange={(event) => {
                          setDataRoot(event.target.value);
                          storageValidationGeneration.current += 1;
                          setStorage(null);
                          setError(null);
                        }}
                        disabled={initialState.dataRootSource === "environment"}
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="ibtn"
                        aria-label="浏览选择保存目录"
                        title="浏览…"
                        onClick={() => void browse()}
                      >
                        <FolderOpen aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <input
                      className="input"
                      value={dataRoot}
                      onChange={(event) => {
                        setDataRoot(event.target.value);
                        storageValidationGeneration.current += 1;
                        setStorage(null);
                        setError(null);
                      }}
                      disabled={initialState.dataRootSource === "environment"}
                      spellCheck={false}
                    />
                  )}
                </label>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => void validateStorage(dataRoot)}
                  disabled={storageBusy || !dataRoot.trim()}
                >
                  {storageBusy ? "检查中…" : "检查目录"}
                </button>
              </div>
              <p className="field-help muted xs">
                {DATA_ROOT_SOURCE_LABELS[initialState.dataRootSource]}
              </p>
              {storage?.ok && (
                <div className="dir-ok">
                  <CircleCheck aria-hidden="true" />
                  <span>
                    <b>目录可用</b> · 可用 {formatBytes(storage.freeBytes)} / 共{" "}
                    {formatBytes(storage.totalBytes)}
                  </span>
                </div>
              )}
              {storage?.warnings.map((warning) => (
                <p key={warning} className="onb-warn">
                  <AlertTriangle aria-hidden="true" />
                  <span>{warning}</span>
                </p>
              ))}
              {storageBusy && !storage && <LoadingState label="正在检查保存目录…" />}
              {error && <ErrorState message={error} />}
            </div>
          ) : bridge === null ? (
            <div className="onb-step">
              <h1>连接你的 AI 模型</h1>
              <div className="notice info" role="status">
                <strong>浏览器无法保存密钥；请在桌面应用中完成模型配置。</strong>
                <span>
                  现在可以跳过这一步，先完成保存目录设置并开始准备虚拟机；之后在桌面应用中配置模型即可开始对话。
                </span>
              </div>
              {error && <ErrorState message={error} />}
            </div>
          ) : (
            <div className="onb-step">
              <h1>连接你的 AI 模型</h1>
              <p className="onb-sub">选择服务商并填写 API Key。验证通过后就可以开始对话。</p>
              <div className="providers" role="group" aria-label="服务商">
                {PROVIDER_OPTIONS.map((option) => {
                  const preset = PROVIDER_PRESETS.find((provider) => provider.id === option.id);
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className="provider"
                      aria-pressed={providerId === option.id}
                      onClick={() => changeProvider(option.id)}
                    >
                      <span className="p-ic" aria-hidden="true">
                        {providerIcon(option.id)}
                      </span>
                      <span className="p-body">
                        <strong>{preset ? preset.label : "自定义"}</strong>
                        <span>{providerHint(option.id)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              {providerId === CUSTOM_PRESET_ID && (
                <>
                  <label className="field">
                    <span>Provider 标识</span>
                    <input
                      value={customProviderId}
                      onChange={(event) => {
                        setCustomProviderId(event.target.value);
                        resetValidation();
                      }}
                      spellCheck={false}
                    />
                    <span className="help">小写字母、数字、下划线或短横线。</span>
                  </label>
                  <label className="field">
                    <span>Base URL</span>
                    <input
                      value={baseUrl}
                      onChange={(event) => {
                        setBaseUrl(event.target.value);
                        resetValidation();
                      }}
                      placeholder="https://provider.example/v1"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>API 类型</span>
                    <Select
                      value={apiType}
                      onChange={(event) => {
                        setApiType(event.target.value as WorkerModelApi);
                        resetValidation();
                      }}
                    >
                      <option value="openai-completions">OpenAI 兼容接口</option>
                      <option value="anthropic-messages">Anthropic 消息接口</option>
                    </Select>
                  </label>
                </>
              )}
              {providerId === "qwen" && (
                <label className="field">
                  <span>百炼业务空间 ID</span>
                  <input
                    value={workspaceId}
                    onChange={(event) => {
                      setWorkspaceId(event.target.value);
                      resetValidation();
                    }}
                    spellCheck={false}
                  />
                </label>
              )}
              <label className="field">
                <span>API Key</span>
                <div className="input-affix">
                  <input
                    className="input"
                    type={revealed ? "text" : "password"}
                    value={secret}
                    onChange={(event) => {
                      setSecret(event.target.value);
                      resetValidation();
                    }}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="仅交由系统安全存储保管"
                  />
                  <button
                    type="button"
                    className="ibtn"
                    aria-label={revealed ? "隐藏密钥" : "显示密钥"}
                    aria-pressed={revealed}
                    title={revealed ? "隐藏密钥" : "显示密钥"}
                    onClick={() => setRevealed((value) => !value)}
                  >
                    {revealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                  </button>
                </div>
                <span className="help">
                  {hasSavedCredential
                    ? "已保存到系统安全存储，可留空；重新填写会覆盖旧密钥。"
                    : "只交给系统安全存储保存，不会写入虚拟机；保存后不会再次显示。"}
                </span>
              </label>
              {providerId === CUSTOM_PRESET_ID ? (
                <label className="field">
                  <span>模型 ID</span>
                  <input
                    value={model}
                    onChange={(event) => {
                      setModel(event.target.value);
                      resetValidation();
                    }}
                    spellCheck={false}
                  />
                </label>
              ) : (
                <label className="field">
                  <span>默认模型</span>
                  <Select
                    value={model}
                    onChange={(event) => {
                      setModel(event.target.value);
                      resetValidation();
                    }}
                  >
                    {(
                      PROVIDER_PRESETS.find((provider) => provider.id === providerId)?.models ?? []
                    ).map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name ?? item.id}
                      </option>
                    ))}
                  </Select>
                </label>
              )}
              {providerId === CUSTOM_PRESET_ID && (
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={supportsImage}
                    onChange={(event) => {
                      setSupportsImage(event.target.checked);
                      resetValidation();
                    }}
                  />
                  <span>该模型支持图片输入（虚拟机任务需要）</span>
                </label>
              )}
              {validation?.ok && (
                <div className="onb-ok">
                  <CircleCheck aria-hidden="true" />
                  <div>
                    <strong>模型验证通过 · {validation.model ?? model}</strong>
                  </div>
                </div>
              )}
              {validation?.ok && !validation.supportsImage && (
                <p className="onb-warn">
                  <AlertTriangle aria-hidden="true" />
                  <span>可用于对话；执行虚拟机任务还需更换多模态模型。</span>
                </p>
              )}
              {error && <ErrorState message={error} />}
            </div>
          )}
        </div>

        <aside className="card onb-side" aria-labelledby="onb-auto-title">
          <h2 id="onb-auto-title">接下来系统会自动完成</h2>
          <ol className="tl">
            {AUTO_TIMELINE.map((item) => (
              <li key={item}>
                <span className="t-dot" aria-hidden="true" />
                <div className="t-body">
                  <strong>{item}</strong>
                </div>
              </li>
            ))}
          </ol>
          <p className="side-note">
            通常需要 5–20 分钟，取决于网络。下载在后台进行，不需要停留在本页。
          </p>
        </aside>
      </div>

      <div className="onb-foot">
        <button
          type="button"
          className="btn ghost"
          disabled={step === "storage" || submitting}
          onClick={() => setStep("storage")}
        >
          上一步
        </button>
        <span className="spacer" />
        <span className="pos">第 {stepNumber} / 2 步</span>
        <button
          type="button"
          className="btn primary lg"
          disabled={primaryDisabled}
          onClick={handlePrimary}
        >
          {primaryLabel}
        </button>
      </div>
    </div>
  );
}

function providerIcon(id: string): React.JSX.Element {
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

function providerHint(id: string): string {
  const preset = PROVIDER_PRESETS.find((provider) => provider.id === id);
  if (!preset) return "OpenAI 兼容 / Anthropic 消息接口";
  const first = preset.models[0];
  if (!first) return preset.label;
  const supportsImage = (first.input ?? ["text", "image"]).includes("image");
  return `${first.name ?? first.id} · ${supportsImage ? "支持图片" : "仅文本"}`;
}

function preferredModel<T extends { id: string; input?: readonly string[] }>(
  models: readonly T[],
): string {
  return (
    (models.find((item) => (item.input ?? ["text", "image"]).includes("image")) ?? models[0])?.id ??
    ""
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
