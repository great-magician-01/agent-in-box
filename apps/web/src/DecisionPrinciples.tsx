import { useCallback, useEffect, useState } from "react";
import { Ban, Bot, Check, ListChecks, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  RouterAutonomyPolicy,
  RouterPrincipleCreateRequest,
  RouterPrincipleRecord,
  RouterPrincipleScope,
  RouterPrincipleSource,
  RouterPrincipleStatus,
} from "@agent-in-box/protocol";

/** Mirrors ROUTER_PRINCIPLE_SCOPES from the protocol contract. */
const PRINCIPLE_SCOPES: readonly RouterPrincipleScope[] = [
  "general",
  "risk",
  "dispatch",
  "acceptance",
  "communication",
  "cost",
];
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { Select } from "./Select";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { ConfirmDialog, ErrorState, LoadingState, useToast } from "./ui";

const SCOPE_LABELS: Record<RouterPrincipleScope, string> = {
  general: "通用",
  risk: "风险",
  dispatch: "调度",
  acceptance: "验收",
  communication: "沟通",
  cost: "成本",
};

const SOURCE_LABELS: Record<RouterPrincipleSource, string> = {
  builtin: "内置",
  user: "用户",
  router: "Router",
};

const GROUPS: ReadonlyArray<{
  status: RouterPrincipleStatus;
  label: string;
  empty: string;
}> = [
  { status: "proposed", label: "待批准", empty: "暂无待批准的原则" },
  { status: "active", label: "生效中", empty: "暂无生效中的原则" },
  { status: "deprecated", label: "已废弃", empty: "暂无已废弃的原则" },
];

const MAX_TITLE_LENGTH = 120;
const MAX_STATEMENT_LENGTH = 2000;
const MAX_RATIONALE_LENGTH = 1000;
const PRIORITY_MIN = -1000;
const PRIORITY_MAX = 1000;

interface PrincipleDraft {
  title: string;
  statement: string;
  scope: RouterPrincipleScope;
  priority: string;
  rationale: string;
}

function emptyPrincipleDraft(): PrincipleDraft {
  return { title: "", statement: "", scope: "general", priority: "0", rationale: "" };
}

function principleDraftFromRecord(record: RouterPrincipleRecord): PrincipleDraft {
  return {
    title: record.title,
    statement: record.statement,
    scope: record.scope,
    priority: String(record.priority),
    rationale: record.rationale ?? "",
  };
}

function parsePriority(value: string): number | null {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < PRIORITY_MIN || parsed > PRIORITY_MAX) return null;
  return parsed;
}

function validatePrincipleDraft(draft: PrincipleDraft): string | null {
  const title = draft.title.trim();
  if (!title) return "请填写原则标题";
  if (title.length > MAX_TITLE_LENGTH) return `原则标题不能超过 ${MAX_TITLE_LENGTH} 个字符`;
  const statement = draft.statement.trim();
  if (!statement) return "请填写原则表述";
  if (statement.length > MAX_STATEMENT_LENGTH) {
    return `原则表述不能超过 ${MAX_STATEMENT_LENGTH} 个字符`;
  }
  if (parsePriority(draft.priority) === null) {
    return `优先级必须是 ${PRIORITY_MIN}～${PRIORITY_MAX} 之间的整数`;
  }
  if (draft.rationale.trim().length > MAX_RATIONALE_LENGTH) {
    return `原则依据不能超过 ${MAX_RATIONALE_LENGTH} 个字符`;
  }
  return null;
}

function buildPrinciplePayload(draft: PrincipleDraft): RouterPrincipleCreateRequest {
  return {
    title: draft.title.trim(),
    statement: draft.statement.trim(),
    scope: draft.scope,
    priority: parsePriority(draft.priority) ?? 0,
    rationale: draft.rationale.trim() || null,
  };
}

function humanDialogueEvidenceExcerpts(evidence: unknown[]): string[] {
  const excerpts: string[] = [];
  for (const entry of evidence) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as { source?: unknown; excerpt?: unknown };
    if (item.source !== "human_user" || typeof item.excerpt !== "string") continue;
    const excerpt = item.excerpt.trim();
    if (excerpt) excerpts.push(excerpt.length > 120 ? `${excerpt.slice(0, 119)}…` : excerpt);
    if (excerpts.length >= 2) break;
  }
  return excerpts;
}

function hasHumanLearningEvidence(evidence: unknown[]): boolean {
  return evidence.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { source?: unknown }).source === "human_user",
  );
}

function RouterAutonomyCard(): React.JSX.Element {
  const toast = useToast();
  const mountedRef = useMountedRef();
  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [maxTurns, setMaxTurns] = useState("6");
  const [maxNoOps, setMaxNoOps] = useState("2");
  const [minIntervalMinutes, setMinIntervalMinutes] = useState("0.5");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .settings()
      .then((settings) => {
        if (!active) return;
        const policy: RouterAutonomyPolicy = settings.routerAutonomy;
        setEnabled(policy.enabled);
        setMaxTurns(String(policy.maxTurnsPerHour));
        setMaxNoOps(String(policy.maxConsecutiveNoOps));
        setMinIntervalMinutes(String(Math.round(policy.minIntervalMs / 6000) / 10));
      })
      .catch((cause: unknown) => {
        if (active) setError(apiErrorMessage(cause));
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  async function save(): Promise<void> {
    const maxTurnsPerHour = Number(maxTurns);
    const maxConsecutiveNoOps = Number(maxNoOps);
    const minIntervalMs = Math.round(Number(minIntervalMinutes) * 60_000);
    if (!Number.isInteger(maxTurnsPerHour) || maxTurnsPerHour < 1 || maxTurnsPerHour > 60) {
      setError("每小时最多自主回合必须是 1～60 的整数");
      return;
    }
    if (
      !Number.isInteger(maxConsecutiveNoOps) ||
      maxConsecutiveNoOps < 1 ||
      maxConsecutiveNoOps > 10
    ) {
      setError("连续空转上限必须是 1～10 的整数");
      return;
    }
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 5000 || minIntervalMs > 3_600_000) {
      setError("两次自主回合的最小间隔必须在 5 秒到 60 分钟之间");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.updateSettings({
        routerAutonomy: { enabled, maxTurnsPerHour, maxConsecutiveNoOps, minIntervalMs },
      });
      if (!mountedRef.current) return;
      toast.success("Router 自主回合设置已保存");
    } catch (cause: unknown) {
      if (mountedRef.current) setError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <section className="card" aria-labelledby="router-autonomy-title" data-testid="router-autonomy">
      <div className="card-h">
        <Bot aria-hidden="true" />
        <h2 id="router-autonomy-title">Router 自主回合</h2>
      </div>
      <div className="card-b stack">
        <p className="muted small">
          已派发任务的完成、失败、受阻与待验收跟进属于 Router
          的基本职责（默认开启）。下方开关只控制额外的主动探索与可选后台行为，默认关闭（未授权不做开放式探索）；连续空转只暂停可选自治
          30 分钟，不影响基本任务跟进和待验收。
        </p>
        {loaded ? (
          <>
            <div className="row">
              <div className="row-main">
                <strong>允许 Router 主动自治与额外后台行为</strong>
                <span>
                  关闭后仍会跟进已派发任务的失败、受阻与待验收；开启后还会处理可选后台自治事项
                </span>
              </div>
              <div className="row-ctl">
                <button
                  type="button"
                  role="switch"
                  className="switch"
                  aria-checked={enabled}
                  aria-label="允许 Router 主动自治与额外后台行为"
                  onClick={() => setEnabled(!enabled)}
                />
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>每小时最多自主回合</strong>
                <span>超出后非验收事件留在队列里等待（待验收任务不受此预算限制）</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="1"
                  max="60"
                  step="1"
                  value={maxTurns}
                  aria-label="每小时最多自主回合"
                  onChange={(event) => setMaxTurns(event.target.value)}
                />
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>连续空转上限</strong>
                <span>连续这么多回合没有改变任何状态时暂停可选自治（基本跟进不受影响）</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="1"
                  max="10"
                  step="1"
                  value={maxNoOps}
                  aria-label="连续空转上限"
                  onChange={(event) => setMaxNoOps(event.target.value)}
                />
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>两次自主回合的最小间隔</strong>
                <span>5 秒到 60 分钟</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="0.1"
                  max="60"
                  step="0.1"
                  value={minIntervalMinutes}
                  aria-label="两次自主回合的最小间隔（分钟）"
                  onChange={(event) => setMinIntervalMinutes(event.target.value)}
                />
                <span className="muted small">分钟</span>
              </div>
            </div>
          </>
        ) : (
          <LoadingState label="正在读取自主回合设置…" />
        )}
        {error ? (
          <div className="notice" role="alert">
            {error}
          </div>
        ) : null}
        <div className="set-actions">
          <button
            type="button"
            className="primary sm"
            disabled={!loaded || saving}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : "保存自主回合设置"}
          </button>
        </div>
      </div>
    </section>
  );
}

export function DecisionPrinciples(): React.JSX.Element {
  const toast = useToast();
  const mountedRef = useMountedRef();
  const [principles, setPrinciples] = useState<RouterPrincipleRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<RouterPrincipleRecord | null>(null);
  const [draft, setDraft] = useState<PrincipleDraft>(emptyPrincipleDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [rowBusy, setRowBusy] = useState<Record<string, string>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const [deleteTarget, setDeleteTarget] = useState<RouterPrincipleRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const closeEditor = useCallback((): void => {
    if (saving) return;
    setEditorOpen(false);
    setFormError(null);
  }, [saving]);
  const editorRef = useModalFocus<HTMLFormElement>(editorOpen, closeEditor);

  const applyPrinciples = useCallback((next: RouterPrincipleRecord[]): void => {
    setPrinciples(next);
    setLoadError(null);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .routerPrinciples()
      .then((next) => {
        if (active) applyPrinciples(next);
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
  }, [applyPrinciples]);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const next = await api.routerPrinciples();
      if (mountedRef.current) applyPrinciples(next);
    } catch (cause) {
      if (mountedRef.current) setLoadError(apiErrorMessage(cause));
    }
  }, [applyPrinciples, mountedRef]);

  async function refreshPrinciples(): Promise<void> {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await reload();
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }

  function patchDraft(patch: Partial<PrincipleDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function openCreate(): void {
    setEditing(null);
    setDraft(emptyPrincipleDraft());
    setFormError(null);
    setEditorOpen(true);
  }

  function openEdit(principle: RouterPrincipleRecord): void {
    setEditing(principle);
    setDraft(principleDraftFromRecord(principle));
    setFormError(null);
    setEditorOpen(true);
  }

  async function savePrinciple(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const validation = validatePrincipleDraft(draft);
    if (validation) {
      setFormError(validation);
      return;
    }
    setSaving(true);
    setFormError(null);
    const payload = buildPrinciplePayload(draft);
    try {
      if (editing) {
        await api.updateRouterPrinciple(editing.id, payload);
        toast.success(`已保存原则「${payload.title}」`);
      } else {
        await api.createRouterPrinciple(payload);
        toast.success(`已创建原则「${payload.title}」`);
      }
      if (mountedRef.current) setEditorOpen(false);
      await reload();
    } catch (cause) {
      if (mountedRef.current) setFormError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  function clearRowBusy(principleId: string, actionKey: string): void {
    if (!mountedRef.current) return;
    setRowBusy((current) => {
      if (current[principleId] !== actionKey) return current;
      const next = { ...current };
      delete next[principleId];
      return next;
    });
  }

  async function runTransition(
    principle: RouterPrincipleRecord,
    action: "approve" | "deprecate",
  ): Promise<void> {
    setRowBusy((current) => ({ ...current, [principle.id]: action }));
    setRowErrors((current) => {
      const next = { ...current };
      delete next[principle.id];
      return next;
    });
    try {
      if (action === "approve") {
        await api.approveRouterPrinciple(principle.id);
        toast.success(`已批准原则「${principle.title}」`);
      } else {
        await api.deprecateRouterPrinciple(principle.id);
        toast.success(`已废弃原则「${principle.title}」`);
      }
      await reload();
    } catch (cause) {
      if (mountedRef.current) {
        setRowErrors((current) => ({ ...current, [principle.id]: apiErrorMessage(cause) }));
      }
    } finally {
      clearRowBusy(principle.id, action);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteRouterPrinciple(deleteTarget.id);
      toast.success(`已删除原则「${deleteTarget.title}」`);
      setDeleteTarget(null);
      await reload();
    } catch (cause) {
      setDeleteError(apiErrorMessage(cause));
    } finally {
      setDeleteBusy(false);
    }
  }

  if (loading && principles === null && !loadError) {
    return (
      <div className="stack lg principles-page" data-testid="decision-principles">
        <section className="card">
          <LoadingState label="正在读取决策原则…" />
        </section>
      </div>
    );
  }

  if (!principles && loadError) {
    return (
      <div className="stack lg principles-page" data-testid="decision-principles">
        <ErrorState
          title="决策原则没有加载出来"
          message={loadError}
          onRetry={() => {
            setLoading(true);
            void reload().finally(() => setLoading(false));
          }}
        />
      </div>
    );
  }

  const principleList = principles ?? [];

  return (
    <div className="stack lg principles-page" data-testid="decision-principles">
      {loadError ? (
        <ErrorState title="部分数据刷新未完成" message={loadError} onRetry={() => void reload()} />
      ) : null}

      <RouterAutonomyCard />

      <section className="card">
        <div className="card-h">
          <ListChecks aria-hidden="true" />
          <h2>决策原则</h2>
          <span className="spacer" />
          <span className="muted small">{principleList.length} 条原则</span>
          <button
            type="button"
            className="btn sm"
            disabled={refreshing}
            onClick={() => void refreshPrinciples()}
          >
            <RefreshCw aria-hidden="true" />
            {refreshing ? "正在刷新…" : "刷新原则"}
          </button>
          <button type="button" className="btn primary sm" onClick={openCreate}>
            <Plus aria-hidden="true" />
            新建原则
          </button>
        </div>
        <div className="card-b stack">
          <p className="muted small">
            Router
            在决策与验收时会参考生效中的原则；批准后或修改后的下一轮对话会自动刷新会话上下文，无需重启。
            系统也会只从本人消息（不含系统事件、Worker
            输出）提炼长期偏好候选放入「待批准」，经你批准后生效；一次性要求不会变成永久原则。内置原则可以编辑和废弃但不能删除。
          </p>

          {GROUPS.map((group) => {
            const items = principleList.filter((principle) => principle.status === group.status);
            return (
              <section className="principle-group" key={group.status} aria-label={group.label}>
                <h3>
                  {group.label}
                  <span className="muted small">{items.length}</span>
                </h3>
                {items.length === 0 ? (
                  <p className="principle-group-empty">{group.empty}</p>
                ) : (
                  <div className="principle-list">
                    {items.map((principle) => {
                      const busy = rowBusy[principle.id];
                      const rowError = rowErrors[principle.id];
                      const excerpts = humanDialogueEvidenceExcerpts(principle.evidence);
                      return (
                        <article className="principle-card" key={principle.id}>
                          <div className="principle-head">
                            <div className="row-main">
                              <h4>{principle.title}</h4>
                              <p className="principle-statement">{principle.statement}</p>
                            </div>
                            <div className="flex wrap principle-actions">
                              {principle.status === "proposed" ? (
                                <button
                                  type="button"
                                  className="btn primary sm"
                                  disabled={Boolean(busy)}
                                  onClick={() => void runTransition(principle, "approve")}
                                >
                                  <Check aria-hidden="true" />
                                  {busy === "approve" ? "正在批准…" : "批准"}
                                </button>
                              ) : null}
                              {principle.status !== "deprecated" ? (
                                <button
                                  type="button"
                                  className="btn secondary sm"
                                  disabled={Boolean(busy)}
                                  onClick={() => void runTransition(principle, "deprecate")}
                                >
                                  <Ban aria-hidden="true" />
                                  {busy === "deprecate" ? "正在废弃…" : "废弃"}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn ghost sm"
                                disabled={Boolean(busy)}
                                onClick={() => openEdit(principle)}
                              >
                                <Pencil aria-hidden="true" />
                                编辑
                              </button>
                              {principle.source !== "builtin" ? (
                                <button
                                  type="button"
                                  className="btn ghost sm ssh-danger-button"
                                  disabled={Boolean(busy)}
                                  onClick={() => {
                                    setDeleteError(null);
                                    setDeleteTarget(principle);
                                  }}
                                >
                                  <Trash2 aria-hidden="true" />
                                  删除
                                </button>
                              ) : null}
                            </div>
                          </div>

                          <div className="principle-meta">
                            <span className="pill">{SCOPE_LABELS[principle.scope]}</span>
                            <span className="pill">优先级 {principle.priority}</span>
                            <span className="pill">来源：{SOURCE_LABELS[principle.source]}</span>
                            {hasHumanLearningEvidence(principle.evidence) ? (
                              <span className="pill">偏好学习：本人对话</span>
                            ) : null}
                            <span className="pill">版本 v{principle.version}</span>
                            {principle.source === "builtin" ? (
                              <span className="muted xs">内置原则不能删除，可编辑或废弃。</span>
                            ) : null}
                          </div>
                          {principle.rationale ? (
                            <p className="muted small">依据：{principle.rationale}</p>
                          ) : null}
                          {excerpts.length > 0 ? (
                            <p
                              className="muted small"
                              data-testid={`principle-evidence-${principle.id}`}
                            >
                              对话依据：“{excerpts.join("；")}”
                            </p>
                          ) : null}
                          {rowError ? (
                            <div className="notice" role="alert">
                              {rowError}
                            </div>
                          ) : null}
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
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
            aria-labelledby="principle-editor-title"
            tabIndex={-1}
            onSubmit={(event) => void savePrinciple(event)}
          >
            <div className="dlg-head">
              <h2 id="principle-editor-title">
                {editing ? `编辑原则：${editing.title}` : "新建决策原则"}
              </h2>
              <p>新建的原则会立即生效；修改标题或表述会提升版本号。</p>
            </div>
            <div className="dlg-body">
              {formError ? (
                <div className="notice" role="alert">
                  {formError}
                </div>
              ) : null}
              <div className="stack governance-fields">
                <label className="field" htmlFor="principle-title">
                  <span>原则标题</span>
                  <input
                    id="principle-title"
                    value={draft.title}
                    maxLength={MAX_TITLE_LENGTH}
                    required
                    disabled={saving}
                    placeholder="例如：高风险操作必须先确认"
                    onChange={(event) => patchDraft({ title: event.target.value })}
                  />
                </label>
                <label className="field" htmlFor="principle-statement">
                  <span>原则表述</span>
                  <textarea
                    id="principle-statement"
                    rows={3}
                    maxLength={MAX_STATEMENT_LENGTH}
                    required
                    disabled={saving}
                    value={draft.statement}
                    placeholder="用一句话描述 Router 应当遵循的规则"
                    onChange={(event) => patchDraft({ statement: event.target.value })}
                  />
                </label>
                <div className="form-grid two-columns">
                  <label className="field" htmlFor="principle-scope">
                    <span>适用范围</span>
                    <Select
                      id="principle-scope"
                      aria-label="适用范围"
                      value={draft.scope}
                      disabled={saving}
                      onChange={(event) =>
                        patchDraft({ scope: event.target.value as RouterPrincipleScope })
                      }
                    >
                      {PRINCIPLE_SCOPES.map((scope) => (
                        <option key={scope} value={scope}>
                          {SCOPE_LABELS[scope]}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="field" htmlFor="principle-priority">
                    <span>优先级（-1000～1000）</span>
                    <input
                      id="principle-priority"
                      type="number"
                      min={PRIORITY_MIN}
                      max={PRIORITY_MAX}
                      step={1}
                      required
                      disabled={saving}
                      value={draft.priority}
                      onChange={(event) => patchDraft({ priority: event.target.value })}
                    />
                  </label>
                </div>
                <label className="field" htmlFor="principle-rationale">
                  <span>依据（可选）</span>
                  <textarea
                    id="principle-rationale"
                    rows={2}
                    maxLength={MAX_RATIONALE_LENGTH}
                    disabled={saving}
                    value={draft.rationale}
                    placeholder="说明这条原则的来源或理由"
                    onChange={(event) => patchDraft({ rationale: event.target.value })}
                  />
                </label>
              </div>
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" disabled={saving} onClick={closeEditor}>
                取消
              </button>
              <button type="submit" className="primary" disabled={saving} aria-busy={saving}>
                {saving ? "正在保存…" : editing ? "保存原则" : "创建原则"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除这条决策原则？"
        description={
          deleteTarget
            ? `删除「${deleteTarget.title}」后该原则不再出现在 Router 的决策参考中，且无法恢复。`
            : ""
        }
        confirmLabel="删除原则"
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
