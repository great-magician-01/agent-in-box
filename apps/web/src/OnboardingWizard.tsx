/* eslint-disable react-hooks/set-state-in-effect -- initial storage and model config snapshots load on entry */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CircleCheck,
  FolderOpen,
  Monitor,
  Server,
  Sparkles,
} from "lucide-react";
import type {
  DesktopBridge,
  ModelConfigurationView,
  ModelProviderView,
  OnboardingCompleteResult,
  OnboardingState,
  StorageValidation,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { errorMessage } from "./errorMessage";
import { chooseDirectory } from "./desktop";
import { DATA_ROOT_SOURCE_LABELS, formatBytes } from "./format";
import { effectiveModelSelection, updateModelConfigurationWithApply } from "./modelConnection";
import { ModelConnectionForm, type ModelConnectionSaveResult } from "./ModelConnectionForm";
import { ErrorState, LoadingState } from "./ui";
import { CUSTOM_PRESET_ID, DEFAULT_PRESET_ID, PROVIDER_PRESETS } from "./provider-presets";

interface OnboardingWizardProps {
  initialState: OnboardingState;
  bridge: DesktopBridge | null;
  onCompleted(result: OnboardingCompleteResult): void;
}

const MODEL_CONNECTION_FORM_ID = "onboarding-model-connection";

const LOCAL_VM_TIMELINE = [
  "检查电脑虚拟化支持情况",
  "下载并校验 VM 组件与 Linux 镜像（数 GB）",
  "创建、启动并初始化本机虚拟机",
  "连接 Agent，准备完成后即可执行桌面任务",
];

const SSH_FIRST_TIMELINE = [
  "不下载本机虚拟机组件或 Linux 镜像",
  "进入桌面后可直接到「SSH 远程主机」添加远程机器",
  "需要本机环境时，在首页点击「一键准备 VM 执行环境」手动开始",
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
  const initialPresetId = PROVIDER_PRESETS.some((provider) => provider.id === savedProviderId)
    ? (savedProviderId as string)
    : savedProviderId === CUSTOM_PRESET_ID
      ? CUSTOM_PRESET_ID
      : DEFAULT_PRESET_ID;

  const [modelConfig, setModelConfig] = useState<ModelConfigurationView | null>(null);
  const [modelConfigLoaded, setModelConfigLoaded] = useState(false);
  const [modelConfigError, setModelConfigError] = useState<string | null>(null);
  // Default to not downloading a local VM: first-time users can use SSH only.
  const [prepareLocalVm, setPrepareLocalVm] = useState(false);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const storageValidationGeneration = useRef(0);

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
    // Never let a stale autostart flag from an interrupted older run trigger a
    // local VM download outside an explicit user choice.
    try {
      window.localStorage.removeItem("agent-in-box:bootstrap-autostart");
    } catch {
      // Ignore storage access errors; bootstrap is only started below explicitly.
    }
  }, []);

  const loadModelConfig = useCallback(async (): Promise<void> => {
    try {
      const next = await api.modelConfiguration();
      setModelConfig(next);
      setModelConfigError(null);
    } catch (reason) {
      setModelConfig(null);
      setModelConfigError(errorMessage(reason));
    } finally {
      setModelConfigLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadModelConfig();
  }, [loadModelConfig]);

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

  async function finishOnboarding(
    preferredModelProvider: string | null,
    credentialsConfigured: boolean,
    wantLocalVm: boolean,
  ): Promise<void> {
    if (!storage?.ok) throw new Error("请先确认保存目录可用");
    const startLocalVm = wantLocalVm;
    try {
      window.localStorage.removeItem("agent-in-box:bootstrap-autostart");
    } catch {
      // Ignore storage access errors.
    }
    const result = await api.completeOnboarding({
      dataRoot: storage.resolvedPath,
      resourcePolicy: {
        ...initialState.resourcePolicy,
        autoStartPolicy: startLocalVm ? "when_needed" : "manual",
      },
      security: initialState.security,
      displayName: initialState.localUser?.displayName ?? "本机管理员",
      preferredModelProvider,
      credentialsConfigured,
    });
    if (startLocalVm && !result.restartRequired) {
      try {
        await api.startBootstrap();
      } catch {
        // Onboarding is already complete; the desktop monitor exposes retry.
      }
    } else if (startLocalVm && result.restartRequired) {
      // Keep explicit preparation intent across the control-plane restart.
      // BootstrapMonitor consumes this flag on mount and renders progress /
      // retry controls, so the user always has a visible recovery entry.
      try {
        window.localStorage.setItem("agent-in-box:bootstrap-autostart", "1");
      } catch {
        // Ignore storage errors; BootstrapMonitor still offers manual start.
      }
    }
    onCompleted(result);
  }

  async function skipModelSetup(): Promise<void> {
    setSubmitting(true);
    setError(null);
    try {
      // Skipping the model never leaves an explicit Worker override behind; a
      // local VM choice is honored explicitly rather than silently dropped.
      await finishOnboarding(null, false, prepareLocalVm);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConnectionSaved(result: ModelConnectionSaveResult): Promise<void> {
    const fresh = await api.modelConfiguration().catch(() => modelConfig);
    const nextProviders = providersWithSaved(modelConfig?.providers ?? [], result);
    const selection = { providerId: result.id, model: result.model };
    const currentWorker = fresh?.selection?.worker ?? null;
    const existingWorkerValid = currentWorker
      ? effectiveModelSelection(currentWorker.providerId, currentWorker.model, nextProviders)
      : null;
    // Ordinary first-run users follow Router (worker: null); only preserve a
    // pre-existing, still-valid explicit Worker override on re-onboarding.
    const worker = existingWorkerValid ?? null;

    if (fresh && !fresh.routerLockedByEnv) {
      await updateModelConfigurationWithApply({
        router: selection,
        worker,
        applyRouter: true,
      });
    } else if (!fresh) {
      // modelConfiguration could not be re-read: do not touch locked router env.
      throw new Error("模型连接已保存，但读取默认模型配置失败，请重试以应用默认选择");
    }

    setSubmitting(true);
    try {
      await finishOnboarding(result.id, true, prepareLocalVm);
    } finally {
      setSubmitting(false);
    }
  }

  const stepNumber = step === "storage" ? 1 : 2;
  const canBrowse = bridge !== null && initialState.dataRootSource !== "environment";
  const busyAll = submitting || connectionBusy;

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
            disabled={step === "storage" || busyAll}
            onClick={() => {
              setError(null);
              setStep("storage");
            }}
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
            {prepareLocalVm ? "准备本机环境" : "可先仅用 SSH"}
          </span>
        </div>
      </div>

      <div className="onb-body">
        <div className={step === "model" ? "card onb-main onb-main-model" : "card onb-main"}>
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
          ) : (
            <div className="onb-step onb-model-step">
              <h1>连接你的 AI 模型</h1>
              <p className="onb-sub">
                填入 API Key（本地免密网关可勾选无需 API
                Key），点底部「验证并保存」一次完成；也可跳过模型先进入桌面。
              </p>

              <fieldset className="onb-vm-fieldset" data-testid="onb-vm-choice">
                <legend>是否现在准备本机虚拟机环境？</legend>
                <div className="onb-vm-options">
                  <label className="onb-vm-option">
                    <input
                      type="radio"
                      name="onboarding-local-vm"
                      data-testid="onb-vm-skip"
                      checked={!prepareLocalVm}
                      disabled={busyAll}
                      onChange={() => setPrepareLocalVm(false)}
                    />
                    <span className="onb-vm-option-body">
                      <strong>
                        <Server aria-hidden="true" />
                        暂不准备本机（可先仅用 SSH）
                      </strong>
                      <span>不下载本机镜像；稍后可在首页手动一键准备。</span>
                    </span>
                  </label>
                  <label className="onb-vm-option">
                    <input
                      type="radio"
                      name="onboarding-local-vm"
                      data-testid="onb-vm-prepare"
                      checked={prepareLocalVm}
                      disabled={busyAll}
                      onChange={() => setPrepareLocalVm(true)}
                    />
                    <span className="onb-vm-option-body">
                      <strong>
                        <Monitor aria-hidden="true" />
                        现在准备本机环境
                      </strong>
                      <span>下载 QEMU 与 Linux 镜像（通常数 GB）；无模型也可先准备。</span>
                    </span>
                  </label>
                </div>
              </fieldset>

              {!modelConfigLoaded ? (
                <LoadingState label="正在读取已有模型配置…" />
              ) : modelConfigError ? (
                <ErrorState
                  title="已有模型配置读取失败"
                  message={modelConfigError}
                  onRetry={() => {
                    setModelConfigLoaded(false);
                    void loadModelConfig();
                  }}
                />
              ) : (
                <ModelConnectionForm
                  formId={MODEL_CONNECTION_FORM_ID}
                  hideActions
                  bridge={bridge}
                  providers={modelConfig?.providers ?? []}
                  initialPresetId={initialPresetId}
                  submitLabel="验证并保存"
                  onBusyChange={setConnectionBusy}
                  onSaved={handleConnectionSaved}
                  notice={
                    bridge === null ? (
                      <div className="notice info" role="status">
                        <strong>浏览器无法写入系统密钥库。</strong>
                        <span>
                          可以使用「无需 API
                          Key」的本地网关，或点击底部「跳过模型设置」，稍后在桌面应用中配置。
                        </span>
                      </div>
                    ) : undefined
                  }
                />
              )}

              {error && <ErrorState message={error} />}
            </div>
          )}
        </div>

        <aside className="card onb-side" aria-labelledby="onb-auto-title">
          <h2 id="onb-auto-title">
            {step === "model" && prepareLocalVm
              ? "确认后将自动准备本机环境"
              : step === "model"
                ? "进入桌面后如何继续"
                : "模型配置完成后由你决定"}
          </h2>
          {step === "storage" ? (
            <>
              <p className="side-note">
                下一步连接模型后，你可以选择立即下载准备本机虚拟机，也可以先仅用 SSH
                远程主机，不下载任何本机镜像。
              </p>
            </>
          ) : (
            <ol className="tl">
              {(prepareLocalVm ? LOCAL_VM_TIMELINE : SSH_FIRST_TIMELINE).map((item) => (
                <li key={item}>
                  <span className="t-dot" aria-hidden="true" />
                  <div className="t-body">
                    <strong>{item}</strong>
                  </div>
                </li>
              ))}
            </ol>
          )}
          <p className="side-note">
            {prepareLocalVm && step === "model"
              ? dataRoot.trim() !== initialState.dataRoot
                ? "保存目录迁移需要先重启本地服务；重启后会自动继续准备本机环境，并显示进度与恢复入口。"
                : "本机环境下载与初始化在后台进行（无需先配模型），耗时取决于网络和电脑性能。"
              : "跳过模型或暂不准备本机都不会触发后台下载。"}
          </p>
        </aside>
      </div>

      <div className="onb-foot">
        <button
          type="button"
          className="btn ghost"
          disabled={step === "storage" || busyAll}
          onClick={() => {
            setError(null);
            setStep("storage");
          }}
        >
          上一步
        </button>
        <span className="spacer" />
        <span className="pos">第 {stepNumber} / 2 步</span>
        {step === "storage" ? (
          <button
            type="button"
            className="btn primary lg"
            data-testid="onb-storage-next"
            disabled={!storage?.ok || storageBusy}
            onClick={() => {
              setError(null);
              setStep("model");
            }}
          >
            下一步：连接模型
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn secondary"
              data-testid="onb-skip-model"
              disabled={busyAll}
              onClick={() => void skipModelSetup()}
            >
              {submitting
                ? "正在进入桌面…"
                : prepareLocalVm
                  ? "跳过模型，先准备本机"
                  : "跳过模型设置"}
            </button>
            <button
              type="submit"
              form={MODEL_CONNECTION_FORM_ID}
              className="btn primary lg"
              data-testid="model-validate-save"
              disabled={!modelConfigLoaded || Boolean(modelConfigError) || busyAll}
            >
              {connectionBusy || submitting ? "正在验证并保存…" : "验证并保存"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function providersWithSaved(
  providers: readonly ModelProviderView[],
  result: ModelConnectionSaveResult,
): ModelProviderView[] {
  const saved = result.provider;
  const others = providers.filter((item) => item.id !== saved.id && item.id !== result.id);
  return [...others, saved];
}
