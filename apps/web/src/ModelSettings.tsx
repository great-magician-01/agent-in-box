/* eslint-disable react-hooks/set-state-in-effect -- settings load from server snapshots */
import { useCallback, useEffect, useState } from "react";
import type {
  DesktopBridge,
  DesktopCredentialStatus,
  ModelConfigurationView,
  ModelProviderView,
  ModelSelection,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import { Cpu, Pencil, Plus, Sparkles, X } from "lucide-react";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { credentialStatus } from "./desktop";
import {
  effectiveModelSelection,
  suggestedSelection,
  updateModelConfigurationWithApply,
  type ModelDraftValidationResult,
} from "./modelConnection";
import {
  ModelCapabilityResult,
  ModelConnectionForm,
  validateSavedProviderModel,
  type ModelConnectionSaveResult,
} from "./ModelConnectionForm";
import { Select } from "./Select";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, useToast } from "./ui";

interface ModelSettingsProps {
  bridge: DesktopBridge | null;
  revision?: number;
  onChanged?(): void;
}

const API_LABELS: Record<WorkerModelApi, string> = {
  "openai-completions": "OpenAI 兼容",
  "anthropic-messages": "Anthropic Messages",
};

export function ModelSettings({
  bridge,
  revision = 0,
  onChanged,
}: ModelSettingsProps): React.JSX.Element {
  const [configuration, setConfiguration] = useState<ModelConfigurationView | null>(null);
  const [credentials, setCredentials] = useState<DesktopCredentialStatus | null>(null);
  const [routerRunning, setRouterRunning] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingInitialModel, setEditingInitialModel] = useState<string | undefined>(undefined);
  const [editorDirty, setEditorDirty] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState(false);

  const [workerMode, setWorkerMode] = useState<"follow" | "custom">("follow");
  const [workerProvider, setWorkerProvider] = useState("");
  const [workerModel, setWorkerModel] = useState("");
  const [routerProvider, setRouterProvider] = useState("");
  const [routerModel, setRouterModel] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [selectionValidation, setSelectionValidation] = useState<ModelDraftValidationResult | null>(
    null,
  );
  const toast = useToast();

  const applyConfiguration = useCallback((next: ModelConfigurationView): void => {
    setConfiguration(next);
    // selection.worker === null means Worker follows Router, not an implicit first model.
    const worker = next.selection?.worker ?? null;
    const router = next.selection?.router ?? null;
    setWorkerMode(worker ? "custom" : "follow");
    setWorkerProvider(worker?.providerId ?? "");
    setWorkerModel(worker?.model ?? "");
    setRouterProvider(router?.providerId ?? "");
    setRouterModel(router?.model ?? "");
    setSelectionValidation(null);
    setSelectionError(null);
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

  const providers = configuration?.providers ?? [];
  const selectedProvider = providers.find((provider) => provider.id === editingId) ?? null;
  const credentialIds = new Set(
    (credentials?.providers ?? [])
      .filter((item) => item.kind === "model")
      .map((item) => item.providerId),
  );

  function openEditor(provider?: ModelProviderView): void {
    setEditingId(provider?.id ?? null);
    let initialModel: string | undefined;
    if (provider) {
      const selection = configuration?.selection;
      const fromRouter =
        selection?.router?.providerId === provider.id ? selection.router.model : undefined;
      const fromWorker =
        selection?.worker?.providerId === provider.id ? selection.worker.model : undefined;
      const candidate = fromRouter ?? fromWorker;
      if (candidate && provider.models.some((item) => item.id === candidate)) {
        initialModel = candidate;
      }
    }
    setEditingInitialModel(initialModel);
    setEditorOpen(true);
  }

  function doCloseEditor(): void {
    setEditorOpen(false);
    setEditingId(null);
    setEditingInitialModel(undefined);
    setEditorDirty(false);
    setCloseConfirm(false);
  }

  function closeEditor(): void {
    if (editorDirty) {
      setCloseConfirm(true);
      return;
    }
    doCloseEditor();
  }

  async function handleProviderSaved(result: ModelConnectionSaveResult): Promise<void> {
    const savedProvider = result.provider;
    const nextProviders = providers.some((item) => item.id === savedProvider.id)
      ? providers.map((item) => (item.id === savedProvider.id ? savedProvider : item))
      : [...providers, savedProvider];
    const routerLocked = configuration?.routerLockedByEnv === true;
    const currentWorker = configuration?.selection?.worker ?? null;
    const currentRouter = configuration?.selection?.router ?? null;

    // Preserve existing explicit defaults whenever they remain valid. Only clear
    // a dangling override for the edited provider or fill an empty Router slot.
    const workerStillValid = currentWorker
      ? Boolean(
          effectiveModelSelection(currentWorker.providerId, currentWorker.model, nextProviders),
        )
      : true;
    const nextWorker = workerStillValid ? currentWorker : null;
    const routerShouldFill =
      !routerLocked &&
      savedProvider.enabled &&
      (!currentRouter ||
        (currentRouter.providerId === savedProvider.id &&
          !effectiveModelSelection(currentRouter.providerId, currentRouter.model, nextProviders)));

    if (routerShouldFill) {
      await updateModelConfigurationWithApply({
        router: { providerId: savedProvider.id, model: result.model },
        worker: nextWorker,
        applyRouter: true,
      });
    } else if (!workerStillValid) {
      await api.updateModelConfiguration({ worker: null });
    }

    doCloseEditor();
    toast.success(`服务商 ${result.id} 已验证并保存`);
    await load();
    onChanged?.();
  }

  function providerOptions(): ModelProviderView[] {
    return providers.filter((provider) => provider.enabled);
  }

  function modelsFor(providerId: string) {
    return providers.find((provider) => provider.id === providerId)?.models ?? [];
  }

  function preferredModelId(providerId: string): string {
    const models = modelsFor(providerId);
    return (
      models.find((item) => (item.input ?? ["text", "image"]).includes("image"))?.id ??
      models[0]?.id ??
      ""
    );
  }

  function changeWorkerProvider(providerId: string): void {
    setWorkerProvider(providerId);
    setWorkerModel(preferredModelId(providerId));
    setSelectionError(null);
    setSelectionValidation(null);
  }

  function changeRouterProvider(providerId: string): void {
    setRouterProvider(providerId);
    setRouterModel(preferredModelId(providerId));
    setSelectionError(null);
    setSelectionValidation(null);
  }

  function switchWorkerMode(mode: "follow" | "custom"): void {
    setWorkerMode(mode);
    setSelectionError(null);
    setSelectionValidation(null);
    if (mode === "custom" && !workerProvider) {
      const suggestion = suggestedSelection(providers, {
        providerId: routerProvider,
        model: routerModel,
      });
      setWorkerProvider(suggestion?.providerId ?? "");
      setWorkerModel(suggestion?.model ?? "");
    }
  }

  function currentWorkerSelection(): ModelSelection | null {
    if (workerMode === "follow") return null;
    return effectiveModelSelection(workerProvider, workerModel, providers);
  }

  async function saveSelection(applyRouter: boolean): Promise<void> {
    setSelectionError(null);
    setSelectionValidation(null);
    const worker = currentWorkerSelection();
    if (workerMode === "custom" && !worker) {
      setSelectionError(
        workerProvider && workerModel
          ? "Worker 服务商已停用或模型不在该服务商的模型列表中，请重新选择"
          : "请选择 Worker 默认服务商和模型",
      );
      return;
    }
    const routerLocked = configuration?.routerLockedByEnv === true;
    if (applyRouter) {
      if (routerLocked) {
        setSelectionError("Router 模型由环境变量锁定，请使用「仅保存 Worker 默认」");
        return;
      }
      const router = effectiveModelSelection(routerProvider, routerModel, providers);
      if (!router) {
        setSelectionError(
          routerProvider && routerModel
            ? "请选择 Router 服务商下的模型"
            : "请选择 Router 服务商和模型",
        );
        return;
      }
      setSelectionBusy(true);
      try {
        const next = await updateModelConfigurationWithApply({
          router,
          worker,
          applyRouter: true,
        });
        applyConfiguration(next);
        toast.success("默认模型已保存并应用", {
          description:
            worker === null
              ? "Worker 跟随 Router 模型。"
              : "单独指定的 Worker 默认只影响使用默认引擎的 Worker。",
        });
        onChanged?.();
      } catch (cause) {
        setSelectionError(apiErrorMessage(cause));
      } finally {
        setSelectionBusy(false);
      }
      return;
    }

    setSelectionBusy(true);
    try {
      // Worker-only save never includes router or applyRouter.
      const next = await api.updateModelConfiguration({ worker });
      applyConfiguration(next);
      toast.success("Worker 默认已保存", {
        description:
          worker === null
            ? "已恢复跟随 Router 模型（worker: null）。"
            : "单独指定的 Worker 默认只影响使用默认引擎的 Worker。",
      });
      onChanged?.();
    } catch (cause) {
      setSelectionError(apiErrorMessage(cause));
    } finally {
      setSelectionBusy(false);
    }
  }

  async function validateSelected(): Promise<void> {
    setSelectionError(null);
    setSelectionValidation(null);
    const targetProviderId = workerMode === "custom" ? workerProvider : routerProvider;
    const targetModel = workerMode === "custom" ? workerModel : routerModel;
    const provider = providers.find((item) => item.id === targetProviderId);
    if (!provider || !targetModel || !provider.models.some((item) => item.id === targetModel)) {
      setSelectionError(
        workerMode === "custom"
          ? "请先选择有效的 Worker 服务商和模型"
          : "Worker 当前跟随 Router，请先选择有效的 Router 服务商和模型",
      );
      return;
    }
    setSelectionBusy(true);
    try {
      const result = await validateSavedProviderModel(provider, targetModel);
      setSelectionValidation(result);
      if (!result.ok) {
        setSelectionError(
          result.error?.message ?? "模型验证失败，请检查服务商配置与 API Key 后重试",
        );
      } else {
        toast.success("模型连接验证完成");
      }
    } catch (cause) {
      setSelectionError(apiErrorMessage(cause));
    } finally {
      setSelectionBusy(false);
    }
  }

  const routerLocked = configuration?.routerLockedByEnv === true;
  const enabledProviders = providerOptions();
  const workerProviderMissing =
    Boolean(workerProvider) && !enabledProviders.some((item) => item.id === workerProvider);
  const routerProviderMissing =
    Boolean(routerProvider) && !enabledProviders.some((item) => item.id === routerProvider);
  const effectiveWorkerLabelModel =
    workerMode === "custom"
      ? modelsFor(workerProvider).find((m) => m.id === workerModel)
      : modelsFor(routerProvider).find((m) => m.id === routerModel);
  const effectiveWorkerDeclaredImage = effectiveWorkerLabelModel
    ? (effectiveWorkerLabelModel.input ?? ["text", "image"]).includes("image")
    : true;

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
                description="选择常用服务商或自定义地址，填入 API Key（本地免密网关可勾选无需 API Key），验证通过即可保存。"
              />
            ) : (
              providers.map((provider) => {
                const declaredImageCount = provider.models.filter((model) =>
                  (model.input ?? ["text", "image"]).includes("image"),
                ).length;
                return (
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
                        个模型（{declaredImageCount} 个声明支持图片）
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
                );
              })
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
            <button type="button" className="btn ghost sm" onClick={closeEditor}>
              <X aria-hidden="true" />
              收起
            </button>
          </div>
          <div className="card-b provider-editor">
            <ModelConnectionForm
              key={selectedProvider?.id ?? "new"}
              bridge={bridge}
              providers={providers}
              initialProvider={selectedProvider}
              initialPresetId="custom"
              initialModel={editingInitialModel}
              submitLabel="验证并保存"
              testLabel="仅测试连接"
              onSaved={handleProviderSaved}
              onDirtyChange={setEditorDirty}
              onCancel={closeEditor}
            />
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
        <div className="card-b tight model-default-body">
          <div className="row">
            <div className="row-main">
              <strong>Router 模型</strong>
              <span>
                {routerLocked
                  ? "由环境变量锁定，界面只能查看。"
                  : "主会话默认使用；保存并应用后，Router 空闲时会使用新模型。"}
              </span>
            </div>
            <div className="row-ctl model-pick">
              <Select
                value={routerProvider}
                aria-label="Router 服务商"
                disabled={routerLocked || selectionBusy}
                onChange={(event) => changeRouterProvider(event.target.value)}
              >
                <option value="">选择服务商</option>
                {routerProviderMissing && (
                  <option value={routerProvider}>{routerProvider}（已停用或不可用）</option>
                )}
                {enabledProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.id}
                  </option>
                ))}
              </Select>
              <Select
                value={routerModel}
                aria-label="Router 模型"
                disabled={routerLocked || selectionBusy}
                onChange={(event) => {
                  setRouterModel(event.target.value);
                  setSelectionError(null);
                  setSelectionValidation(null);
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

          <div className="model-worker-default">
            <div className="model-worker-default-head">
              <strong>Worker 默认模型</strong>
              <span className="muted small">
                普通用户保持跟随 Router 即可；单独指定只会覆盖 Worker 的默认模型。
              </span>
            </div>
            <div className="model-worker-modes" role="radiogroup" aria-label="Worker 模型来源">
              <label className="mc-radio-option">
                <input
                  type="radio"
                  name="worker-default-mode"
                  checked={workerMode === "follow"}
                  disabled={selectionBusy}
                  onChange={() => switchWorkerMode("follow")}
                />
                <span>跟随 Router 模型（推荐，Worker 默认为空）</span>
              </label>
              <label className="mc-radio-option">
                <input
                  type="radio"
                  name="worker-default-mode"
                  checked={workerMode === "custom"}
                  disabled={selectionBusy}
                  onChange={() => switchWorkerMode("custom")}
                />
                <span>单独指定 Worker 模型</span>
              </label>
            </div>
            {workerMode === "custom" && (
              <div className="model-pick model-worker-pick">
                <Select
                  value={workerProvider}
                  aria-label="Worker 默认服务商"
                  disabled={selectionBusy}
                  onChange={(event) => changeWorkerProvider(event.target.value)}
                >
                  <option value="">选择服务商</option>
                  {workerProviderMissing && (
                    <option value={workerProvider}>{workerProvider}（已停用或不可用）</option>
                  )}
                  {enabledProviders.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.id}
                    </option>
                  ))}
                </Select>
                <Select
                  value={workerModel}
                  aria-label="Worker 默认模型"
                  disabled={selectionBusy}
                  onChange={(event) => {
                    setWorkerModel(event.target.value);
                    setSelectionError(null);
                    setSelectionValidation(null);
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
            )}
            {!effectiveWorkerDeclaredImage && (
              <p className="sp-note">
                当前生效模型按配置声明仅支持文本输入；读取屏幕截图的虚拟机任务可能不可用。
              </p>
            )}
          </div>

          {selectionValidation?.ok && (
            <ModelCapabilityResult
              result={selectionValidation}
              fallbackModel={selectionValidation.model ?? undefined}
            />
          )}
          {selectionError && <ErrorState title="默认模型设置没有完成" message={selectionError} />}
          <div className="sp-actions sp-block-actions model-default-actions">
            <button
              type="button"
              className="btn primary"
              disabled={selectionBusy || routerRunning || routerLocked}
              onClick={() => void saveSelection(true)}
            >
              {routerRunning
                ? "Router 处理中，稍候再应用"
                : routerLocked
                  ? "Router 已锁定"
                  : "保存并应用"}
            </button>
            <button
              type="button"
              className="btn secondary"
              disabled={selectionBusy}
              onClick={() => void saveSelection(false)}
            >
              仅保存 Worker 默认
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={selectionBusy}
              onClick={() => void validateSelected()}
            >
              验证 Worker 模型
            </button>
          </div>
        </div>
      </section>

      <ConfirmDialog
        open={closeConfirm}
        title="放弃未保存的修改？"
        description="服务商配置还没有保存，关闭后已填写的内容会丢失。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        danger
        onConfirm={doCloseEditor}
        onCancel={() => setCloseConfirm(false)}
      />
    </div>
  );
}
