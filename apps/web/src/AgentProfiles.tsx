/* eslint-disable react-hooks/set-state-in-effect -- settings load from server snapshots */
import { useCallback, useEffect, useState } from "react";
import { Bot, Pencil, Plus, Trash2 } from "lucide-react";
import type {
  AgentEngineType,
  AgentPerformanceMetrics,
  AgentPerformanceResponse,
  AgentProfileRecord,
  AgentRoutingRange,
  DesktopBridge,
  DesktopCredentialStatus,
  ModelConfigurationView,
} from "@agent-in-box/protocol";
import { isAgentCredentialRef } from "@agent-in-box/protocol";
import {
  AGENT_CREDENTIAL_MODE_LABELS,
  AGENT_CREDENTIAL_REF_ERROR,
  AGENT_COST_TIER_LABELS,
  AGENT_DIRECT_MODEL_ERROR,
  AGENT_DIRECT_NONE_CREDENTIAL_ERROR,
  AGENT_ENGINE_LABELS,
  AGENT_MODEL_SOURCE_LABELS,
  AGENT_TOOL_POLICY_LABELS,
  agentModelSourceSummary,
  agentProfileDraftFromRecord,
  buildAgentProfilePayload,
  emptyAgentProfileDraft,
  isBuiltinAgentProfile,
  suggestAgentCredentialRef,
  validateAgentProfileDraft,
  type AgentProfileDraft,
} from "./agentProfileDraft";
import { api } from "./api";
import { desktopBridge } from "./desktop";
import { apiErrorMessage } from "./errorMessage";
import { formatBytes, formatDate } from "./format";
import { Select } from "./Select";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, useToast } from "./ui";

const ENGINE_OPTIONS = Object.keys(AGENT_ENGINE_LABELS) as AgentEngineType[];
const COST_TIER_OPTIONS = ["low", "medium", "high"] as const;

const PERFORMANCE_RANGES: Array<{ id: AgentRoutingRange; label: string }> = [
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "90d", label: "近 90 天" },
  { id: "all", label: "全部" },
];
const DEFAULT_PERFORMANCE_RANGE: AgentRoutingRange = "30d";

/** Integer percentage for 0..1 rates; missing rates render as an em dash. */
function formatPerformanceRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${Math.round(rate * 100)}%`;
}

/** Human-readable duration for millisecond metrics; missing values render as an em dash. */
function formatPerformanceDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1000) return `${Math.round(value)} 毫秒`;
  const seconds = value / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes.toFixed(1)} 分钟`;
  const hours = minutes / 60;
  if (hours < 24) return `${hours.toFixed(1)} 小时`;
  return `${(hours / 24).toFixed(1)} 天`;
}

interface ProfilesSnapshot {
  profiles: AgentProfileRecord[];
  modelConfig: ModelConfigurationView | null;
}

async function fetchSnapshot(): Promise<ProfilesSnapshot> {
  const [profiles, modelConfig] = await Promise.all([
    api.agentProfiles(),
    api.modelConfiguration().catch(() => null),
  ]);
  return { profiles, modelConfig };
}

/** True when another profile still references the sub-key, so the stored secret must stay. */
async function subkeyRefIsShared(ref: string, exceptId: string): Promise<boolean> {
  try {
    const profiles = await api.agentProfiles();
    return profiles.some((profile) => profile.id !== exceptId && profile.credentialRef === ref);
  } catch {
    // Unknown sharing state: keep the secret rather than break another profile.
    return true;
  }
}

function ProfilePerformance({
  profileName,
  metrics,
}: {
  profileName: string;
  metrics: AgentPerformanceMetrics;
}): React.JSX.Element {
  return (
    <dl className="kv agent-profile-facts" aria-label={`${profileName} 历史表现`}>
      <dt>任务数</dt>
      <dd>{metrics.tasksTotal}</dd>
      <dt>完成 / 失败 / 阻塞</dt>
      <dd>
        {metrics.tasksCompleted} / {metrics.tasksFailed} / {metrics.tasksBlocked}
      </dd>
      <dt>验收通过率</dt>
      <dd>{formatPerformanceRate(metrics.acceptanceRate)}</dd>
      <dt>返工率</dt>
      <dd>{formatPerformanceRate(metrics.reworkRate)}</dd>
      <dt>平均任务耗时</dt>
      <dd>{formatPerformanceDuration(metrics.avgTaskDurationMs)}</dd>
      <dt>模型请求成功率</dt>
      <dd>{formatPerformanceRate(metrics.modelSuccessRate)}</dd>
      <dt>最近任务时间</dt>
      <dd>{formatDate(metrics.lastTaskAt)}</dd>
    </dl>
  );
}

export function AgentProfiles(): React.JSX.Element {
  const toast = useToast();
  const mountedRef = useMountedRef();
  const [profiles, setProfiles] = useState<AgentProfileRecord[] | null>(null);
  const [modelConfig, setModelConfig] = useState<ModelConfigurationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [performanceRange, setPerformanceRange] =
    useState<AgentRoutingRange>(DEFAULT_PERFORMANCE_RANGE);
  const [performanceResponse, setPerformanceResponse] = useState<AgentPerformanceResponse | null>(
    null,
  );
  const [performanceLoading, setPerformanceLoading] = useState(true);
  const [performanceError, setPerformanceError] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<AgentProfileRecord | null>(null);
  const [draft, setDraft] = useState<AgentProfileDraft>(emptyAgentProfileDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [bridge] = useState<DesktopBridge | null>(() => desktopBridge());
  const [credentialStatus, setCredentialStatus] = useState<DesktopCredentialStatus | null>(null);
  // The secret stays in component memory only and is cleared after each save.
  const [subkeySecret, setSubkeySecret] = useState("");
  const [subkeyError, setSubkeyError] = useState<string | null>(null);
  const [subkeySaving, setSubkeySaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<AgentProfileRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const closeEditor = useCallback((): void => {
    if (saving) return;
    setEditorOpen(false);
    setFormError(null);
  }, [saving]);
  const editorRef = useModalFocus<HTMLFormElement>(editorOpen, closeEditor);

  const applySnapshot = useCallback((snapshot: ProfilesSnapshot): void => {
    setProfiles(snapshot.profiles);
    setModelConfig(snapshot.modelConfig);
    setLoadError(null);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchSnapshot()
      .then((snapshot) => {
        if (active) applySnapshot(snapshot);
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(apiErrorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applySnapshot]);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    bridge.credentials
      .status()
      .then((status) => {
        if (active) setCredentialStatus(status);
      })
      .catch(() => {
        // The status is advisory; a failed read must not block profile editing.
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  useEffect(() => {
    let active = true;
    setPerformanceLoading(true);
    setPerformanceError(null);
    api
      .agentRoutingPerformance("profile", performanceRange)
      .then((response) => {
        if (!active) return;
        setPerformanceResponse(response);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setPerformanceError(apiErrorMessage(cause));
      })
      .finally(() => {
        if (active) setPerformanceLoading(false);
      });
    return () => {
      active = false;
    };
  }, [performanceRange]);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const snapshot = await fetchSnapshot();
      if (mountedRef.current) applySnapshot(snapshot);
    } catch (cause) {
      if (mountedRef.current) setLoadError(apiErrorMessage(cause));
    }
  }, [applySnapshot, mountedRef]);

  const providers = modelConfig?.providers ?? [];
  const selectedProvider = providers.find((provider) => provider.id === draft.providerId) ?? null;
  const providerModels = selectedProvider?.models ?? [];
  const builtinEditing = editing !== null && isBuiltinAgentProfile(editing);
  const directModelInvalid =
    draft.credentialMode === "direct" &&
    (draft.modelSource !== "custom" || !draft.providerId.trim() || !draft.modelId.trim());
  const directNoneForbidden =
    draft.credentialMode === "direct" && selectedProvider?.credentialCapability === "none";
  const credentialRef = draft.credentialRef.trim();
  const subkeySaved =
    isAgentCredentialRef(credentialRef) &&
    (credentialStatus?.providers ?? []).some(
      (item) => item.kind === "agent_profile" && item.providerId === credentialRef,
    );

  function patchDraft(patch: Partial<AgentProfileDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function changeCredentialMode(mode: AgentProfileDraft["credentialMode"]): void {
    setDraft((current) => {
      const next: AgentProfileDraft = { ...current, credentialMode: mode };
      if (mode === "direct" && !next.credentialRef.trim()) {
        next.credentialRef = suggestAgentCredentialRef();
      }
      return next;
    });
    setSubkeyError(null);
    setFormError(null);
  }

  function changeModelSource(modelSource: AgentProfileDraft["modelSource"]): void {
    setDraft((current) => {
      const next: AgentProfileDraft = { ...current, modelSource };
      if (modelSource === "custom" && !next.providerId) {
        const provider = providers[0];
        if (provider) {
          next.providerId = provider.id;
          next.modelId = provider.models[0]?.id ?? "";
        }
      }
      return next;
    });
  }

  function changeProvider(providerId: string): void {
    const provider = providers.find((candidate) => candidate.id === providerId);
    setDraft((current) => ({
      ...current,
      providerId,
      modelId: provider?.models.some((model) => model.id === current.modelId)
        ? current.modelId
        : (provider?.models[0]?.id ?? ""),
    }));
  }

  function openCreate(): void {
    setEditing(null);
    setDraft({ ...emptyAgentProfileDraft(), credentialRef: suggestAgentCredentialRef() });
    setFormError(null);
    setSubkeySecret("");
    setSubkeyError(null);
    setEditorOpen(true);
  }

  function openEdit(profile: AgentProfileRecord): void {
    setEditing(profile);
    setDraft(agentProfileDraftFromRecord(profile));
    setFormError(null);
    setSubkeySecret("");
    setSubkeyError(null);
    setEditorOpen(true);
  }

  async function saveProfile(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const validation = validateAgentProfileDraft(draft, selectedProvider?.credentialCapability);
    if (validation) {
      setFormError(validation);
      return;
    }
    setSaving(true);
    setFormError(null);
    const payload = buildAgentProfilePayload(draft);
    const previousCredentialRef = editing?.credentialRef ?? null;
    try {
      if (editing) {
        await api.updateAgentProfile(editing.id, payload);
        const nextCredentialRef = payload.credentialRef ?? null;
        if (
          previousCredentialRef &&
          previousCredentialRef !== nextCredentialRef &&
          bridge &&
          !(await subkeyRefIsShared(previousCredentialRef, editing.id))
        ) {
          try {
            const next = await bridge.credentials.remove("agent_profile", previousCredentialRef);
            if (mountedRef.current) setCredentialStatus(next);
          } catch {
            // Best effort: the profile update already succeeded.
          }
        }
        toast.success(`已保存 Agent 档案「${payload.name}」`);
      } else {
        await api.createAgentProfile(payload);
        toast.success(`已创建 Agent 档案「${payload.name}」`);
      }
      if (mountedRef.current) setEditorOpen(false);
      await reload();
    } catch (cause) {
      if (mountedRef.current) setFormError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  async function saveSubkey(): Promise<void> {
    setSubkeyError(null);
    if (selectedProvider?.credentialCapability === "none") {
      setSubkeyError(AGENT_DIRECT_NONE_CREDENTIAL_ERROR);
      return;
    }
    if (!bridge) {
      setSubkeyError("浏览器模式不能保存子密钥，请在桌面应用中配置");
      return;
    }
    if (!credentialRef) {
      setSubkeyError("请先填写子密钥名称");
      return;
    }
    if (!isAgentCredentialRef(credentialRef)) {
      setSubkeyError(AGENT_CREDENTIAL_REF_ERROR);
      return;
    }
    if (!subkeySecret.trim()) {
      setSubkeyError("请输入子密钥");
      return;
    }
    setSubkeySaving(true);
    try {
      const next = await bridge.credentials.save({
        kind: "agent_profile",
        providerId: credentialRef,
        secret: subkeySecret.trim(),
      });
      if (!mountedRef.current) return;
      setCredentialStatus(next);
      setSubkeySecret("");
      toast.success(`已保存子密钥 ${credentialRef}`);
    } catch (cause) {
      if (mountedRef.current) setSubkeyError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setSubkeySaving(false);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteAgentProfile(deleteTarget.id);
      if (
        deleteTarget.credentialRef &&
        bridge &&
        !(await subkeyRefIsShared(deleteTarget.credentialRef, deleteTarget.id))
      ) {
        try {
          const next = await bridge.credentials.remove("agent_profile", deleteTarget.credentialRef);
          if (mountedRef.current) setCredentialStatus(next);
        } catch {
          // Best effort: the profile itself is already deleted.
        }
      }
      toast.success(`已删除 Agent 档案「${deleteTarget.name}」`);
      setDeleteTarget(null);
      await reload();
    } catch (cause) {
      setDeleteError(apiErrorMessage(cause));
    } finally {
      setDeleteBusy(false);
    }
  }

  if (loading && profiles === null && !loadError) {
    return (
      <div className="stack lg agent-profiles" data-testid="agent-profiles">
        <section className="card">
          <LoadingState label="正在读取 Agent 档案…" />
        </section>
      </div>
    );
  }

  if (!profiles && loadError) {
    return (
      <div className="stack lg agent-profiles" data-testid="agent-profiles">
        <ErrorState
          title="Agent 档案没有加载出来"
          message={loadError}
          onRetry={() => {
            setLoading(true);
            void reload().finally(() => setLoading(false));
          }}
        />
      </div>
    );
  }

  const profileList = profiles ?? [];

  return (
    <div className="stack lg agent-profiles" data-testid="agent-profiles">
      {loadError ? (
        <ErrorState title="部分数据刷新未完成" message={loadError} onRetry={() => void reload()} />
      ) : null}

      <section className="card">
        <div className="card-h">
          <Bot aria-hidden="true" />
          <h2>Agent 档案</h2>
          <span className="spacer" />
          <span className="muted small">{profileList.length} 个档案</span>
          <button type="button" className="btn primary sm" onClick={openCreate}>
            <Plus aria-hidden="true" />
            新建档案
          </button>
        </div>
        <div className="card-b stack">
          <p className="muted small">
            Agent 档案保存 Worker
            使用的引擎、模型来源、凭据模式与资源估算；启用状态与模型选择会应用到使用该档案的
            Worker。
          </p>
          {profileList.length === 0 ? (
            <EmptyState
              icon={<Bot aria-hidden="true" />}
              title="还没有 Agent 档案"
              description="创建一个 Agent 档案来统一管理 Worker 的引擎、模型与资源约束。"
              action={
                <button type="button" className="btn primary sm" onClick={openCreate}>
                  <Plus aria-hidden="true" />
                  新建第一个档案
                </button>
              }
            />
          ) : (
            <>
              <div className="flex wrap">
                <div className="seg" role="group" aria-label="历史表现时间范围">
                  {PERFORMANCE_RANGES.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={performanceRange === item.id}
                      onClick={() => setPerformanceRange(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                {performanceLoading ? (
                  <span className="muted small" role="status">
                    正在读取历史表现数据…
                  </span>
                ) : null}
              </div>
              {performanceError ? (
                <div className="notice" role="alert">
                  历史表现数据没有加载出来：{performanceError}
                </div>
              ) : null}
              <div className="agent-profile-list">
                {profileList.map((profile) => {
                  const builtin = isBuiltinAgentProfile(profile);
                  const performance =
                    performanceResponse && performanceResponse.range === performanceRange
                      ? performanceResponse
                      : null;
                  const metrics =
                    performance?.groups.find((group) => group.key === profile.id) ?? null;
                  return (
                    <article className="agent-profile-card" key={profile.id}>
                      <div className="agent-profile-card-head">
                        <div className="row-main">
                          <h3>
                            {profile.name}
                            {builtin ? <span className="pill accent">内置</span> : null}
                            <span className="pill">{AGENT_ENGINE_LABELS[profile.engineType]}</span>
                            <span className={`pill ${profile.enabled ? "ok" : ""}`}>
                              {profile.enabled ? "已启用" : "已停用"}
                            </span>
                          </h3>
                        </div>
                        <div className="flex wrap agent-profile-actions">
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => openEdit(profile)}
                          >
                            <Pencil aria-hidden="true" />
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn ghost sm ssh-danger-button"
                            disabled={builtin}
                            title={builtin ? "内置默认档案不能删除" : undefined}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(profile);
                            }}
                          >
                            <Trash2 aria-hidden="true" />
                            删除
                          </button>
                        </div>
                      </div>

                      <dl className="kv agent-profile-facts">
                        <dt>模型来源</dt>
                        <dd>{agentModelSourceSummary(profile)}</dd>
                        <dt>凭据模式</dt>
                        <dd>{AGENT_CREDENTIAL_MODE_LABELS[profile.credentialMode]}</dd>
                        <dt>工具策略</dt>
                        <dd>{AGENT_TOOL_POLICY_LABELS[profile.toolPolicy]}</dd>
                        <dt>成本等级</dt>
                        <dd>
                          {profile.costTier ? AGENT_COST_TIER_LABELS[profile.costTier] : "未设置"}
                        </dd>
                        <dt>内存估算</dt>
                        <dd>
                          {profile.memoryEstimateBytes > 0
                            ? formatBytes(profile.memoryEstimateBytes)
                            : "未测量"}
                        </dd>
                        <dt>能力标签</dt>
                        <dd>
                          {profile.capabilities.length > 0
                            ? profile.capabilities.join("、")
                            : "未设置"}
                        </dd>
                        {profile.description ? (
                          <>
                            <dt>描述</dt>
                            <dd>{profile.description}</dd>
                          </>
                        ) : null}
                      </dl>

                      {performance && !metrics ? (
                        <p className="muted xs">暂无历史数据</p>
                      ) : metrics ? (
                        <ProfilePerformance profileName={profile.name} metrics={metrics} />
                      ) : null}

                      {builtin ? (
                        <p className="muted xs">
                          内置默认档案不能删除、停用或更改引擎类型；其余配置仍可编辑。
                        </p>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </section>

      {editorOpen ? (
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !saving) closeEditor();
          }}
        >
          <form
            ref={editorRef}
            className="dlg project-dialog governance-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="agent-profile-editor-title"
            tabIndex={-1}
            onSubmit={(event) => void saveProfile(event)}
          >
            <div className="dlg-head">
              <h2 id="agent-profile-editor-title">
                {editing ? `编辑 Agent 档案：${editing.name}` : "新建 Agent 档案"}
              </h2>
              <p>引擎、模型来源与资源估算会随档案保存；内置默认档案不允许停用或更改引擎类型。</p>
            </div>
            <div className="dlg-body">
              {formError ? (
                <div className="notice" role="alert">
                  {formError}
                </div>
              ) : null}
              <div className="stack governance-fields">
                <div className="form-grid two-columns">
                  <label className="field" htmlFor="agent-profile-name">
                    <span>档案名称</span>
                    <input
                      id="agent-profile-name"
                      value={draft.name}
                      maxLength={80}
                      required
                      disabled={saving}
                      placeholder="例如：默认 Worker"
                      onChange={(event) => patchDraft({ name: event.target.value })}
                    />
                  </label>
                  <label className="field" htmlFor="agent-profile-engine">
                    <span>引擎类型</span>
                    <Select
                      id="agent-profile-engine"
                      aria-label="引擎类型"
                      value={draft.engineType}
                      disabled={saving || builtinEditing}
                      onChange={(event) =>
                        patchDraft({ engineType: event.target.value as AgentEngineType })
                      }
                    >
                      {ENGINE_OPTIONS.map((engine) => (
                        <option key={engine} value={engine}>
                          {AGENT_ENGINE_LABELS[engine]}
                        </option>
                      ))}
                    </Select>
                  </label>
                </div>
                {builtinEditing ? <p className="muted xs">内置默认档案不能更改引擎类型。</p> : null}

                <label className="field" htmlFor="agent-profile-model-source">
                  <span>模型来源</span>
                  <Select
                    id="agent-profile-model-source"
                    aria-label="模型来源"
                    value={draft.modelSource}
                    disabled={saving}
                    onChange={(event) =>
                      changeModelSource(event.target.value as AgentProfileDraft["modelSource"])
                    }
                  >
                    <option value="follow_router">{AGENT_MODEL_SOURCE_LABELS.follow_router}</option>
                    <option value="custom">{AGENT_MODEL_SOURCE_LABELS.custom}</option>
                  </Select>
                </label>

                {draft.modelSource === "custom" ? (
                  <>
                    {providers.length === 0 ? (
                      <p className="muted xs">
                        还没有可用的模型服务商，请先在「模型」设置中配置服务商和模型。
                      </p>
                    ) : null}
                    <div className="form-grid two-columns">
                      <label className="field" htmlFor="agent-profile-provider">
                        <span>模型服务商</span>
                        <Select
                          id="agent-profile-provider"
                          aria-label="模型服务商"
                          value={draft.providerId}
                          disabled={saving || providers.length === 0}
                          onChange={(event) => changeProvider(event.target.value)}
                        >
                          {providers.map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.id}
                            </option>
                          ))}
                        </Select>
                      </label>
                      <label className="field" htmlFor="agent-profile-model">
                        <span>模型</span>
                        <Select
                          id="agent-profile-model"
                          aria-label="模型"
                          value={draft.modelId}
                          disabled={saving || providerModels.length === 0}
                          onChange={(event) => patchDraft({ modelId: event.target.value })}
                        >
                          {providerModels.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.name ? `${model.name} (${model.id})` : model.id}
                            </option>
                          ))}
                        </Select>
                      </label>
                    </div>
                  </>
                ) : null}

                <div className="form-grid two-columns">
                  <label className="field" htmlFor="agent-profile-credential-mode">
                    <span>凭据模式</span>
                    <Select
                      id="agent-profile-credential-mode"
                      aria-label="凭据模式"
                      value={draft.credentialMode}
                      disabled={saving}
                      onChange={(event) =>
                        changeCredentialMode(
                          event.target.value as AgentProfileDraft["credentialMode"],
                        )
                      }
                    >
                      <option value="broker">{AGENT_CREDENTIAL_MODE_LABELS.broker}</option>
                      <option value="direct">{AGENT_CREDENTIAL_MODE_LABELS.direct}</option>
                    </Select>
                  </label>
                  <label className="field" htmlFor="agent-profile-tool-policy">
                    <span>工具策略</span>
                    <Select
                      id="agent-profile-tool-policy"
                      aria-label="工具策略"
                      value={draft.toolPolicy}
                      disabled={saving}
                      onChange={(event) =>
                        patchDraft({
                          toolPolicy: event.target.value as AgentProfileDraft["toolPolicy"],
                        })
                      }
                    >
                      <option value="brokered">{AGENT_TOOL_POLICY_LABELS.brokered}</option>
                      <option value="native">{AGENT_TOOL_POLICY_LABELS.native}</option>
                    </Select>
                  </label>
                  <label className="field" htmlFor="agent-profile-cost-tier">
                    <span>成本等级</span>
                    <Select
                      id="agent-profile-cost-tier"
                      aria-label="成本等级"
                      value={draft.costTier}
                      disabled={saving}
                      onChange={(event) =>
                        patchDraft({
                          costTier: event.target.value as AgentProfileDraft["costTier"],
                        })
                      }
                    >
                      <option value="">未设置</option>
                      {COST_TIER_OPTIONS.map((tier) => (
                        <option key={tier} value={tier}>
                          {AGENT_COST_TIER_LABELS[tier]}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="field" htmlFor="agent-profile-memory">
                    <span>内存估算（MiB）</span>
                    <input
                      id="agent-profile-memory"
                      type="number"
                      min={0}
                      step="any"
                      inputMode="decimal"
                      disabled={saving}
                      value={draft.memoryMiB}
                      placeholder="0 或留空表示未测量"
                      onChange={(event) => patchDraft({ memoryMiB: event.target.value })}
                    />
                  </label>
                </div>

                {directNoneForbidden && formError !== AGENT_DIRECT_NONE_CREDENTIAL_ERROR ? (
                  <div className="notice" role="alert">
                    {AGENT_DIRECT_NONE_CREDENTIAL_ERROR}
                  </div>
                ) : null}

                {directModelInvalid && formError !== AGENT_DIRECT_MODEL_ERROR ? (
                  <div className="notice" role="alert">
                    {AGENT_DIRECT_MODEL_ERROR}
                  </div>
                ) : null}

                {draft.credentialMode === "direct" && !directNoneForbidden ? (
                  <div className="stack" role="group" aria-label="子密钥配置">
                    <div className="form-grid two-columns">
                      <label className="field" htmlFor="agent-profile-credential-ref">
                        <span>子密钥名称</span>
                        <input
                          id="agent-profile-credential-ref"
                          aria-label="子密钥名称"
                          value={draft.credentialRef}
                          disabled={saving || subkeySaving}
                          spellCheck={false}
                          placeholder="例如 subkey-a1b2c3d4"
                          onChange={(event) => {
                            patchDraft({ credentialRef: event.target.value });
                            setSubkeyError(null);
                          }}
                        />
                        <small className="muted">
                          程序用这个名字（子密钥引用
                          ID）找到这份子密钥，通常保持自动生成的名称即可。
                        </small>
                      </label>
                      {bridge ? (
                        <label className="field" htmlFor="agent-profile-subkey-secret">
                          <span>子密钥</span>
                          <input
                            id="agent-profile-subkey-secret"
                            type="password"
                            autoComplete="off"
                            value={subkeySecret}
                            disabled={subkeySaving}
                            placeholder="粘贴服务商签发的子密钥"
                            onChange={(event) => {
                              setSubkeySecret(event.target.value);
                              setSubkeyError(null);
                            }}
                          />
                        </label>
                      ) : null}
                    </div>
                    {bridge ? (
                      <div className="flex wrap">
                        <button
                          type="button"
                          className="btn secondary sm"
                          disabled={saving || subkeySaving}
                          aria-busy={subkeySaving}
                          onClick={() => void saveSubkey()}
                        >
                          {subkeySaving ? "正在保存…" : "保存子密钥"}
                        </button>
                        <span className={`pill ${subkeySaved ? "ok" : "warn"}`}>
                          {subkeySaved ? "已保存子密钥" : "尚未保存子密钥"}
                        </span>
                      </div>
                    ) : (
                      <p className="muted small">
                        子密钥只保存在这台电脑的系统安全存储里；浏览器模式只能填写它的名称（子密钥引用
                        ID）。
                      </p>
                    )}
                    {subkeyError ? (
                      <div className="notice" role="alert">
                        {subkeyError}
                      </div>
                    ) : null}
                    {!subkeySaved ? (
                      <p className="muted small">
                        还没有配置子密钥：直连时会把服务商的主密钥交给云端进程使用（不会写入磁盘）。
                      </p>
                    ) : null}
                    {!subkeySaved && selectedProvider?.credentialCapability === "scoped" ? (
                      <p className="muted small">
                        这个服务商支持子密钥，建议配置（主密钥仍留在这台电脑上）。
                      </p>
                    ) : null}
                    {selectedProvider?.credentialCapability === "main_only" ? (
                      <p className="muted small">
                        这个服务商不提供子密钥，直连时会把主密钥交给云端进程使用。
                      </p>
                    ) : null}
                  </div>
                ) : null}

                <label className="field" htmlFor="agent-profile-capabilities">
                  <span>能力标签（逗号分隔）</span>
                  <input
                    id="agent-profile-capabilities"
                    value={draft.capabilities}
                    disabled={saving}
                    spellCheck={false}
                    placeholder="例如 computer_use, file_write"
                    onChange={(event) => patchDraft({ capabilities: event.target.value })}
                  />
                </label>

                <label className="field" htmlFor="agent-profile-description">
                  <span>描述（可选）</span>
                  <textarea
                    id="agent-profile-description"
                    rows={2}
                    maxLength={500}
                    disabled={saving}
                    value={draft.description}
                    placeholder="说明这个档案的用途与适用场景"
                    onChange={(event) => patchDraft({ description: event.target.value })}
                  />
                </label>

                <label className="toggle compact-toggle">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    disabled={saving || builtinEditing}
                    onChange={(event) => patchDraft({ enabled: event.target.checked })}
                  />
                  <span>启用该档案</span>
                </label>
                {builtinEditing ? <p className="muted xs">内置默认档案不能停用。</p> : null}
              </div>
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" disabled={saving} onClick={closeEditor}>
                取消
              </button>
              <button type="submit" className="primary" disabled={saving} aria-busy={saving}>
                {saving ? "正在保存…" : editing ? "保存档案" : "创建档案"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除这个 Agent 档案？"
        description={
          deleteTarget
            ? `删除「${deleteTarget.name}」后将不能再用于新建 Worker；历史任务与 Worker 记录保留。`
            : ""
        }
        confirmLabel="删除档案"
        danger
        busy={deleteBusy}
        busyLabel="正在删除…"
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onCancel={() => {
          if (deleteBusy) return;
          setDeleteTarget(null);
          setDeleteError(null);
        }}
      />
    </div>
  );
}
