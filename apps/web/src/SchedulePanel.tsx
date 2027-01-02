/* eslint-disable react-hooks/set-state-in-effect -- server snapshots refresh from events and polling */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  MissedRunPolicy,
  ProjectView,
  ScheduleMode,
  TaskRuleCreateRequest,
  TaskRuleDetail,
  TaskRuleRecord,
  TaskRuleRunRecord,
} from "@agent-in-box/protocol";
import {
  ArrowUpRight,
  CalendarClock,
  Clock,
  History,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { api, subscribeTaskEvents } from "./api";
import { Select } from "./Select";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageBody,
  PageHead,
  useToast,
} from "./ui";
import {
  browserTimeZone,
  formatInTimeZone,
  normalizeTimeZone,
  supportedTimeZones,
  toWallTimeInput,
  wallTimeToIso,
} from "./schedule-time";

interface SchedulePanelProps {
  onOpenTask?(taskId: string): void;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function statusLabel(status: TaskRuleRecord["status"]): string {
  switch (status) {
    case "active":
      return "运行中";
    case "paused":
      return "已暂停";
    case "completed":
      return "已完成";
  }
}

function statusClass(status: TaskRuleRecord["status"]): string {
  switch (status) {
    case "active":
      return "pill live";
    case "paused":
      return "pill warn";
    case "completed":
      return "pill";
  }
}

function policyLabel(policy: MissedRunPolicy): string {
  return policy === "skip" ? "跳过离线积压（默认）" : "离线积压只补跑一次";
}

function triggerSummary(rule: TaskRuleRecord): string {
  if (rule.trigger.mode === "once") {
    return `一次性 · ${formatInTimeZone(rule.trigger.runAt, rule.trigger.timezone)}（${rule.trigger.timezone}）`;
  }
  return `周期 Cron · ${rule.trigger.cronExpression}`;
}

function runStatusLabel(status: TaskRuleRunRecord["status"]): string {
  switch (status) {
    case "pending":
      return "待创建任务";
    case "created":
      return "已创建任务";
    case "missed":
      return "已错过 · 跳过";
    case "failed":
      return "创建失败";
  }
}

function runStatusClass(status: TaskRuleRunRecord["status"]): string {
  switch (status) {
    case "pending":
      return "pill accent";
    case "created":
      return "pill ok";
    case "missed":
      return "pill warn";
    case "failed":
      return "pill bad";
  }
}

export function SchedulePanel({ onOpenTask }: SchedulePanelProps): React.JSX.Element {
  const toast = useToast();
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [rules, setRules] = useState<TaskRuleRecord[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<TaskRuleDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TaskRuleRecord | null>(null);
  const selectedRef = useRef<string | null>(null);
  const creatingRef = useRef(false);

  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    creatingRef.current = creating;
  }, [creating]);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const [nextProjects, nextRules] = await Promise.all([api.projects(true), api.taskRules()]);
        if (!active) return;
        setProjects(nextProjects);
        setRules(nextRules);
        setListError(null);
        setListLoading(false);
        if (!creatingRef.current) {
          const current = selectedRef.current;
          if (!current || !nextRules.some((rule) => rule.id === current)) {
            setSelectedId(nextRules[0]?.id ?? null);
          }
        }
      } catch (cause) {
        if (!active) return;
        setListError(errorMessage(cause, "无法读取定时规则，请检查控制平面连接后重试。"));
        setListLoading(false);
      }
    };
    void load();
    const unsubscribe = subscribeTaskEvents(
      () => {
        void load();
        setDetailTick((value) => value + 1);
      },
      undefined,
      { excludeTopics: ["activity"] },
    );
    const timer = window.setInterval(() => void load(), 15_000);
    return () => {
      active = false;
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [refreshTick]);

  useEffect(() => {
    if (!selectedId || creating) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let active = true;
    setDetailLoading(true);
    void api
      .taskRuleDetail(selectedId, { limit: 100 })
      .then((next) => {
        if (!active) return;
        setDetail(next);
        setDetailError(null);
        setDetailLoading(false);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setDetailError(errorMessage(cause, "无法读取执行历史，请稍后重试。"));
        setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedId, creating, detailTick]);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const view of projects) map.set(view.project.id, view.project.name);
    return map;
  }, [projects]);

  const vmNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const view of projects) {
      for (const binding of view.bindings) map.set(binding.vm.id, binding.vm.name);
    }
    return map;
  }, [projects]);

  const refreshAll = useCallback((ruleId?: string): void => {
    if (ruleId !== undefined) {
      setSelectedId(ruleId);
      setCreating(false);
    }
    setRefreshTick((value) => value + 1);
    setDetailTick((value) => value + 1);
  }, []);

  async function togglePause(rule: TaskRuleRecord, action: "pause" | "resume"): Promise<void> {
    setBusyActionId(rule.id);
    try {
      const updated =
        action === "pause" ? await api.pauseTaskRule(rule.id) : await api.resumeTaskRule(rule.id);
      setRules((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setDetail((current) =>
        current && current.rule.id === updated.id ? { ...current, rule: updated } : current,
      );
      setDetailTick((value) => value + 1);
      toast.success(action === "pause" ? `已暂停「${updated.name}」` : `已恢复「${updated.name}」`);
    } catch (cause) {
      toast.error(action === "pause" ? "暂停规则失败" : "恢复规则失败", {
        description: errorMessage(cause, "请稍后重试。"),
      });
    } finally {
      setBusyActionId(null);
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = pendingDelete;
    if (!target) return;
    setBusyActionId(target.id);
    try {
      await api.deleteTaskRule(target.id);
      setPendingDelete(null);
      toast.success(`已删除「${target.name}」`);
      setSelectedId(null);
      setCreating(false);
      setRefreshTick((value) => value + 1);
    } catch (cause) {
      toast.error("删除规则失败", { description: errorMessage(cause, "请稍后重试。") });
      setPendingDelete(null);
    } finally {
      setBusyActionId(null);
    }
  }

  return (
    <Page className="schedules-page">
      <PageHead
        title="定时任务"
        sub="一次性与周期规则 · 时区、暂停恢复、错过执行策略与执行历史"
        actions={
          <>
            <button
              type="button"
              className="secondary sm"
              onClick={() => setRefreshTick((value) => value + 1)}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
            <button
              type="button"
              className="primary sm"
              onClick={() => {
                setCreating(true);
                setSelectedId(null);
              }}
            >
              <Plus size={15} aria-hidden="true" />
              新建规则
            </button>
          </>
        }
      />
      <PageBody className="split wide">
        <aside className="col rules-col" aria-label="定时规则列表">
          {listError ? (
            <ErrorState
              title="定时规则没有加载"
              message={listError}
              onRetry={() => setRefreshTick((value) => value + 1)}
            />
          ) : listLoading && rules.length === 0 ? (
            <LoadingState label="正在读取定时规则…" />
          ) : rules.length === 0 ? (
            <EmptyState
              icon={<CalendarClock aria-hidden="true" />}
              title="还没有定时规则"
              description="创建一条一次性或周期规则，系统会按所选时区在计划时间自动创建任务。"
              action={
                <button type="button" className="primary sm" onClick={() => setCreating(true)}>
                  <Plus size={15} aria-hidden="true" />
                  新建规则
                </button>
              }
            />
          ) : (
            <div className="rule-list">
              {rules.map((rule) => {
                const active = !creating && selectedId === rule.id;
                return (
                  <button
                    key={rule.id}
                    type="button"
                    className={active ? "rule-item active" : "rule-item"}
                    aria-current={active ? "true" : undefined}
                    onClick={() => {
                      setCreating(false);
                      setSelectedId(rule.id);
                    }}
                  >
                    <span className="rule-item-head">
                      <strong className="truncate">{rule.name}</strong>
                      <span className={statusClass(rule.status)}>{statusLabel(rule.status)}</span>
                    </span>
                    <span className="rule-item-meta">
                      {rule.trigger.mode === "once"
                        ? `一次性 · ${formatInTimeZone(rule.trigger.runAt, rule.trigger.timezone)}`
                        : `周期 · ${rule.trigger.cronExpression}`}
                      {" · "}
                      {rule.trigger.timezone}
                    </span>
                    <span className="rule-item-next">
                      <Clock size={12} aria-hidden="true" />
                      {rule.status === "active" && rule.nextRunAt
                        ? `下次 ${formatInTimeZone(rule.nextRunAt, rule.trigger.timezone)}`
                        : rule.status === "paused"
                          ? "已暂停，恢复后重新计算下次执行"
                          : "已完成"}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        <section className="col rule-detail" aria-label="规则详情">
          {detailError && detail && !creating ? (
            <div className="notice" role="alert">
              {detailError}
            </div>
          ) : null}
          {creating ? (
            <RuleForm
              projects={projects}
              onCancel={() => {
                setCreating(false);
                setRefreshTick((value) => value + 1);
              }}
              onCreated={(rule) => {
                toast.success(`已创建定时规则「${rule.name}」`, {
                  description: `下次执行：${formatInTimeZone(rule.nextRunAt, rule.trigger.timezone)}（${rule.trigger.timezone}）`,
                });
                refreshAll(rule.id);
              }}
            />
          ) : detailError && !detail ? (
            <ErrorState
              title="规则详情没有加载"
              message={detailError}
              onRetry={() => setDetailTick((value) => value + 1)}
            />
          ) : detailLoading && !detail ? (
            <LoadingState label="正在读取规则与执行历史…" />
          ) : detail ? (
            <RuleDetailCard
              detail={detail}
              projectName={projectNames.get(detail.rule.projectId) ?? detail.rule.projectId}
              vmName={vmNames.get(detail.rule.vmId) ?? detail.rule.vmId}
              busy={busyActionId === detail.rule.id}
              onPause={() => void togglePause(detail.rule, "pause")}
              onResume={() => void togglePause(detail.rule, "resume")}
              onDelete={() => setPendingDelete(detail.rule)}
              {...(onOpenTask ? { onOpenTask } : {})}
            />
          ) : (
            <EmptyState
              icon={<History aria-hidden="true" />}
              title="选择一条规则查看执行历史"
              description="也可以新建规则来安排一次性或周期任务。"
            />
          )}
        </section>
      </PageBody>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除这条定时规则？"
        description={
          pendingDelete
            ? `将删除「${pendingDelete.name}」及其执行历史；已经创建的任务会保留。此操作不可撤销。`
            : ""
        }
        confirmLabel="删除规则"
        danger
        busy={pendingDelete !== null && busyActionId === pendingDelete.id}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </Page>
  );
}

interface RuleDetailCardProps {
  detail: TaskRuleDetail;
  projectName: string;
  vmName: string;
  busy: boolean;
  onPause(): void;
  onResume(): void;
  onDelete(): void;
  onOpenTask?(taskId: string): void;
}

function RuleDetailCard({
  detail,
  projectName,
  vmName,
  busy,
  onPause,
  onResume,
  onDelete,
  onOpenTask,
}: RuleDetailCardProps): React.JSX.Element {
  const { rule, runs } = detail;
  const timeZone = rule.trigger.timezone;
  const nextLabel =
    rule.status === "active" && rule.nextRunAt
      ? `${formatInTimeZone(rule.nextRunAt, timeZone)}（${timeZone}）`
      : rule.status === "paused"
        ? "已暂停（恢复后重新计算）"
        : "—";

  return (
    <div className="card rule-card">
      <div className="card-h">
        <CalendarClock aria-hidden="true" />
        <h2>{rule.name}</h2>
        <span className={statusClass(rule.status)}>{statusLabel(rule.status)}</span>
        <span className="spacer" />
        {rule.status === "active" ? (
          <button type="button" className="secondary sm" disabled={busy} onClick={onPause}>
            <Pause size={14} aria-hidden="true" />
            暂停
          </button>
        ) : null}
        {rule.status === "paused" ? (
          <button type="button" className="primary sm" disabled={busy} onClick={onResume}>
            <Play size={14} aria-hidden="true" />
            恢复
          </button>
        ) : null}
        <button
          type="button"
          className="ghost sm danger-text"
          disabled={busy}
          onClick={onDelete}
          aria-label={`删除规则 ${rule.name}`}
          title="删除规则"
        >
          <Trash2 size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="card-b stack">
        <p className="rule-objective">{rule.objective}</p>
        <dl className="rule-facts">
          <div>
            <dt>触发方式</dt>
            <dd>{triggerSummary(rule)}</dd>
          </div>
          <div>
            <dt>时区</dt>
            <dd>{timeZone}</dd>
          </div>
          <div>
            <dt>下次执行时间</dt>
            <dd>{nextLabel}</dd>
          </div>
          <div>
            <dt>上次执行时间</dt>
            <dd>
              {rule.lastRunAt
                ? `${formatInTimeZone(rule.lastRunAt, timeZone)}（${timeZone}）`
                : "尚未执行"}
            </dd>
          </div>
          <div>
            <dt>错过执行策略</dt>
            <dd>{policyLabel(rule.trigger.missedRunPolicy)}</dd>
          </div>
          <div>
            <dt>目标</dt>
            <dd>
              {projectName} / {vmName}
            </dd>
          </div>
          <div>
            <dt>规则 ID</dt>
            <dd>
              <code className="inline">{rule.id}</code>
            </dd>
          </div>
        </dl>

        <section className="history" aria-label="执行历史">
          <div className="history-head">
            <h3>执行历史</h3>
            <span className="muted small">最近 {runs.length} 条（按计划执行时间倒序）</span>
          </div>
          <p className="muted small history-note">
            幂等键：规则 ID + 计划执行时间。控制平面重启或补跑时，同一计划时刻不会重复创建任务。
          </p>
          {runs.length === 0 ? (
            <p className="muted small history-empty">还没有执行记录。</p>
          ) : (
            <ul className="history-list">
              {runs.map((run) => (
                <li key={run.id}>
                  <div className="history-main">
                    <strong>{formatInTimeZone(run.scheduledFor, timeZone)}</strong>
                    <span className="muted small">
                      计划执行时间 · {timeZone}
                      {run.attempts > 0 ? ` · 尝试 ${run.attempts} 次` : ""}
                    </span>
                  </div>
                  <span className={runStatusClass(run.status)}>{runStatusLabel(run.status)}</span>
                  {run.taskId && onOpenTask ? (
                    <button
                      type="button"
                      className="link-button history-task-link"
                      onClick={() => onOpenTask(run.taskId!)}
                    >
                      查看任务
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </button>
                  ) : null}
                  {run.errorMessage ? <span className="run-error">{run.errorMessage}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

interface RuleFormProps {
  projects: ProjectView[];
  onCancel(): void;
  onCreated(rule: TaskRuleRecord): void;
}

function RuleForm({ projects, onCancel, onCreated }: RuleFormProps): React.JSX.Element {
  const initialTimeZone = browserTimeZone();
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [vmId, setVmId] = useState("");
  const [objective, setObjective] = useState("");
  const [priority, setPriority] = useState("");
  const [mode, setMode] = useState<ScheduleMode>("once");
  const [timezone, setTimezone] = useState(initialTimeZone);
  const [runAtLocal, setRunAtLocal] = useState(() =>
    toWallTimeInput(new Date(Date.now() + 60 * 60 * 1000), initialTimeZone),
  );
  const [cronExpression, setCronExpression] = useState("0 9 * * *");
  const [missedRunPolicy, setMissedRunPolicy] = useState<MissedRunPolicy>("skip");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const timeZones = useMemo(() => supportedTimeZones(), []);

  const selectableProjects = useMemo(
    () => projects.filter((view) => view.project.archivedAt === null),
    [projects],
  );
  const selectedProject = selectableProjects.find((view) => view.project.id === projectId);
  const vms = selectedProject?.bindings ?? [];

  useEffect(() => {
    if (!projectId && selectableProjects.length > 0) {
      const first = selectableProjects[0]!;
      setProjectId(first.project.id);
      setVmId(first.bindings[0]?.vm.id ?? "");
    }
  }, [projectId, selectableProjects]);

  function chooseProject(nextId: string): void {
    setProjectId(nextId);
    const view = selectableProjects.find((item) => item.project.id === nextId);
    setVmId(view?.bindings[0]?.vm.id ?? "");
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);
    const zone = normalizeTimeZone(timezone);
    if (!zone) {
      setFormError("时区无效，请输入 IANA 时区名称，例如 Asia/Shanghai 或 America/New_York。");
      return;
    }
    if (!projectId) {
      setFormError("请先选择项目。");
      return;
    }
    if (!vmId) {
      setFormError("所选项目还没有绑定虚拟机，请先在项目页完成绑定。");
      return;
    }
    const trimmedObjective = objective.trim();
    if (!trimmedObjective) {
      setFormError("请填写任务目标，Worker 会按该目标执行。");
      return;
    }
    if (trimmedObjective.length > 4000) {
      setFormError("任务目标不能超过 4000 个字符。");
      return;
    }
    const trimmedName = name.trim();
    if (trimmedName.length > 120) {
      setFormError("规则名称不能超过 120 个字符。");
      return;
    }
    let trigger: TaskRuleCreateRequest["trigger"];
    if (mode === "once") {
      if (!runAtLocal) {
        setFormError("请选择一次性执行时间。");
        return;
      }
      const runAt = wallTimeToIso(runAtLocal, zone);
      if (!runAt) {
        setFormError("该时间在所选时区不存在（夏令时切换可能跳过该时刻），请调整时间或时区。");
        return;
      }
      trigger = {
        type: "schedule",
        mode: "once",
        timezone: zone,
        runAt,
        missedRunPolicy,
      };
    } else {
      const expression = cronExpression.trim();
      if (!expression) {
        setFormError("请填写 cron 表达式，例如 0 9 * * 1-5。");
        return;
      }
      trigger = {
        type: "schedule",
        mode: "cron",
        timezone: zone,
        cronExpression: expression,
        missedRunPolicy,
      };
    }
    let priorityValue: number | undefined;
    if (priority.trim() !== "") {
      priorityValue = Number(priority);
      if (!Number.isFinite(priorityValue)) {
        setFormError("优先级必须为数字（-100～100）。");
        return;
      }
    }
    setSubmitting(true);
    try {
      const rule = await api.createTaskRule({
        ...(trimmedName ? { name: trimmedName } : {}),
        projectId,
        vmId,
        objective: trimmedObjective,
        ...(priorityValue !== undefined ? { priority: priorityValue } : {}),
        trigger,
      });
      onCreated(rule);
    } catch (cause) {
      setFormError(errorMessage(cause, "创建定时规则失败，请检查输入后重试。"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="card rule-form" onSubmit={(event) => void submit(event)} noValidate>
      <div className="card-h">
        <Plus aria-hidden="true" />
        <h2>新建定时规则</h2>
      </div>
      <div className="card-b stack">
        <div className="form-grid">
          <label className="field span-2">
            <span>规则名称（可选）</span>
            <input
              className="input"
              value={name}
              maxLength={120}
              placeholder="留空时使用任务目标的前 60 个字符"
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <label className="field">
            <span>项目</span>
            <Select value={projectId} onChange={(event) => chooseProject(event.target.value)}>
              {selectableProjects.length === 0 ? (
                <option value="">没有可用项目</option>
              ) : (
                selectableProjects.map((view) => (
                  <option key={view.project.id} value={view.project.id}>
                    {view.project.name}
                  </option>
                ))
              )}
            </Select>
          </label>
          <label className="field">
            <span>虚拟机</span>
            <Select
              value={vmId}
              disabled={vms.length === 0}
              onChange={(event) => setVmId(event.target.value)}
            >
              {vms.length === 0 ? (
                <option value="">项目尚未绑定虚拟机</option>
              ) : (
                vms.map((binding) => (
                  <option key={binding.vm.id} value={binding.vm.id}>
                    {binding.vm.name}
                  </option>
                ))
              )}
            </Select>
          </label>

          <label className="field span-2">
            <span>任务目标</span>
            <textarea
              value={objective}
              maxLength={4000}
              rows={3}
              placeholder="到期时创建的持久任务会以这段目标交给 Worker 执行。"
              onChange={(event) => setObjective(event.target.value)}
            />
          </label>

          <div className="field span-2">
            <span>触发方式</span>
            <div className="mode-toggle" role="group" aria-label="触发方式">
              <button
                type="button"
                className={mode === "once" ? "secondary sm active" : "ghost sm"}
                aria-pressed={mode === "once"}
                onClick={() => setMode("once")}
              >
                一次性定时
              </button>
              <button
                type="button"
                className={mode === "cron" ? "secondary sm active" : "ghost sm"}
                aria-pressed={mode === "cron"}
                onClick={() => setMode("cron")}
              >
                周期任务（Cron）
              </button>
              <span className="muted small mode-note">
                后续将支持「文件到达、任务完成、机器人消息」触发器
              </span>
            </div>
          </div>

          <label className="field">
            <span>时区（IANA）</span>
            <input
              className="input"
              value={timezone}
              list="task-rule-timezones"
              placeholder="Asia/Shanghai"
              spellCheck={false}
              onChange={(event) => setTimezone(event.target.value)}
            />
            <datalist id="task-rule-timezones">
              {timeZones.map((zone) => (
                <option key={zone} value={zone} />
              ))}
            </datalist>
            <span className="help">一次性时间与 Cron 都按该时区解释，自动处理夏令时。</span>
          </label>
          <label className="field">
            <span>{mode === "once" ? "执行时间（所选时区）" : "Cron 表达式"}</span>
            {mode === "once" ? (
              <input
                className="input"
                type="datetime-local"
                value={runAtLocal}
                onChange={(event) => setRunAtLocal(event.target.value)}
              />
            ) : (
              <input
                className="input"
                value={cronExpression}
                spellCheck={false}
                placeholder="0 9 * * 1-5"
                onChange={(event) => setCronExpression(event.target.value)}
              />
            )}
            <span className="help">
              {mode === "once"
                ? "必须是晚于当前时间的一次性时刻。"
                : "五段式：分 时 日 月 周，按所选时区计算；支持 @daily、@hourly 等宏。"}
            </span>
          </label>

          <label className="field">
            <span>错过执行策略</span>
            <Select
              value={missedRunPolicy}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "skip" || value === "run_once") setMissedRunPolicy(value);
              }}
            >
              <option value="skip">跳过离线积压（默认）</option>
              <option value="run_once">只补跑一次（取最近错过的计划时刻）</option>
            </Select>
            <span className="help">控制平面离线或重启超过 60 秒宽限时生效；按时触发不受影响。</span>
          </label>
          <label className="field">
            <span>优先级（可选）</span>
            <input
              className="input"
              type="number"
              min={-100}
              max={100}
              step={1}
              value={priority}
              placeholder="0"
              onChange={(event) => setPriority(event.target.value)}
            />
            <span className="help">-100～100，越大越先被 Worker 认领。</span>
          </label>
        </div>

        {formError ? (
          <div className="notice form-error" role="alert">
            {formError}
          </div>
        ) : null}

        <div className="form-actions">
          <button type="button" className="ghost sm" disabled={submitting} onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="primary sm" disabled={submitting}>
            {submitting ? "正在创建…" : "创建规则"}
          </button>
        </div>
      </div>
    </form>
  );
}
