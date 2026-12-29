/* eslint-disable react-hooks/set-state-in-effect -- server snapshots are loaded in an effect */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ModelAnalyticsDimension,
  ModelAnalyticsGroup,
  ModelAnalyticsMetrics,
  ModelAnalyticsRange,
  ModelAnalyticsResponse,
} from "@agent-in-box/protocol";
import {
  Activity,
  BarChart3,
  CircleCheck,
  Clock,
  Coins,
  Database,
  Gauge,
  Hand,
  ListChecks,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { api } from "./api";
import { EmptyState, ErrorState, LoadingState, Page, PageBody, PageHead } from "./ui";

const DIMENSIONS: Array<{ id: ModelAnalyticsDimension; label: string }> = [
  { id: "project", label: "项目" },
  { id: "model", label: "模型" },
  { id: "worker", label: "Worker" },
];

const RANGES: Array<{ id: ModelAnalyticsRange; label: string }> = [
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "90d", label: "近 90 天" },
  { id: "all", label: "全部" },
];

export function ModelAnalytics(): React.JSX.Element {
  const [dimension, setDimension] = useState<ModelAnalyticsDimension>("project");
  const [range, setRange] = useState<ModelAnalyticsRange>("all");
  const [data, setData] = useState<ModelAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const token = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.modelAnalytics(dimension, range);
      if (token !== requestRef.current) return;
      setData(next);
    } catch (cause) {
      if (token !== requestRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (token === requestRef.current) setLoading(false);
    }
  }, [dimension, range]);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  const current = data && data.dimension === dimension && data.range === range ? data : null;
  const totals = current?.totals;
  const dimensionLabel =
    dimension === "project" ? "项目" : dimension === "model" ? "模型" : "Worker";

  return (
    <Page className="analytics-page">
      <PageHead
        title="用量分析"
        sub="按项目、模型与 Worker 聚合模型请求 Token、耗时与任务质量"
        actions={
          <>
            <div className="seg" role="group" aria-label="时间范围">
              {RANGES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={range === item.id}
                  onClick={() => setRange(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary sm"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCw aria-hidden="true" />
              {loading ? "刷新中…" : "刷新"}
            </button>
          </>
        }
      />
      <PageBody aria-busy={loading}>
        {error && !current ? (
          <ErrorState title="读取用量分析失败" message={error} onRetry={() => void load()} />
        ) : null}
        {error && current ? (
          <div className="notice" role="alert">
            {error}
          </div>
        ) : null}
        {!current ? (
          loading ? (
            <LoadingState label="正在加载用量分析…" />
          ) : null
        ) : (
          <>
            {totals && (totals.requestCount > 0 || totals.taskCount > 0) ? (
              <AnalyticsSummary totals={totals} />
            ) : null}
            <section className="card analytics-card" aria-labelledby="analytics-detail-title">
              <div className="card-h analytics-card-head">
                <BarChart3 aria-hidden="true" />
                <h2 id="analytics-detail-title">维度明细</h2>
                <span className="spacer" />
                <div className="seg" role="group" aria-label="聚合维度">
                  {DIMENSIONS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={dimension === item.id}
                      onClick={() => setDimension(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              {current.groups.length === 0 ? (
                <div className="card-b">
                  <EmptyState
                    icon={<BarChart3 aria-hidden="true" />}
                    title="暂无模型请求记录"
                    description="所选时间范围内还没有保存的模型请求。运行任务或使用主会话后，这里会按维度显示 Token、耗时、成功率、平均步数和人工接管率。"
                  />
                </div>
              ) : (
                <div className="analytics-table-wrap">
                  <table className="tbl analytics-tbl">
                    <caption className="visually-hidden">
                      按 {dimensionLabel} 聚合的模型请求与任务质量指标
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{dimensionLabel}</th>
                        <th scope="col">请求（次数 / 成功率）</th>
                        <th scope="col">Token（输入 / 输出 · 缓存读 / 写）</th>
                        <th scope="col">平均耗时</th>
                        <th scope="col">任务（数 / 成功率）</th>
                        <th scope="col">平均步数</th>
                        <th scope="col">人工接管率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {current.groups.map((group) => (
                        <AnalyticsRow key={group.key} group={group} />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
            <p className="muted small analytics-note">
              口径：请求与 Token 按模型请求创建时间筛选。成功率 = 已完成 ÷（已完成 +
              失败），不含已取消，进行中的请求和任务不计入分母；
              平均步数仅统计有执行步数记录的任务；人工接管率 =
              存在人工处理/接管请求（human_verifications）的任务数 ÷ 关联任务数；Token 按 Provider
              上报的原始 usage 字段汇总，缓存读取与缓存写入单独列示；未关联任务的模型请求（如主会话
              Router）在项目维度归入「未关联任务」。表格中 Token 主数值为「输入 /
              输出」，缓存读取与缓存写入在次行单独列示。
            </p>
          </>
        )}
      </PageBody>
    </Page>
  );
}

function AnalyticsSummary({ totals }: { totals: ModelAnalyticsMetrics }): React.JSX.Element {
  return (
    <div className="analytics-stats" aria-label="用量汇总">
      <StatCard
        icon={ListChecks}
        title="模型请求"
        value={`${formatInteger(totals.requestCount)} 次`}
        sub={requestBreakdown(totals)}
      />
      <StatCard
        icon={Coins}
        title="Token（输入 / 输出）"
        value={`${formatToken(totals.inputTokens)} / ${formatToken(totals.outputTokens)}`}
        sub={`合计 ${formatToken(totals.totalTokens)}（不含缓存）`}
        hint={`输入 ${formatInteger(totals.inputTokens)} · 输出 ${formatInteger(totals.outputTokens)}`}
      />
      <StatCard
        icon={Database}
        title="缓存 Token（读 / 写）"
        value={`${formatToken(totals.cacheReadInputTokens)} / ${formatToken(totals.cacheCreationInputTokens)}`}
        sub="读取 / 写入，按 Provider 上报口径"
        hint={`缓存读取 ${formatInteger(totals.cacheReadInputTokens)} · 缓存写入 ${formatInteger(totals.cacheCreationInputTokens)}`}
      />
      <StatCard
        icon={Clock}
        title="平均请求耗时"
        value={formatDuration(totals.avgDurationMs)}
        sub={
          totals.timedRequests > 0
            ? `总耗时 ${formatDuration(totals.totalDurationMs)} · ${formatInteger(totals.timedRequests)} 次计时`
            : "暂无已计时请求"
        }
      />
      <StatCard
        icon={CircleCheck}
        title="请求成功率"
        value={formatRate(totals.requestSuccessRate)}
        sub={`完成 ${formatInteger(totals.completedRequests)} · 失败 ${formatInteger(totals.failedRequests)}`}
      />
      <StatCard
        icon={Gauge}
        title="任务成功率"
        value={formatRate(totals.taskSuccessRate)}
        sub={taskBreakdown(totals)}
      />
      <StatCard
        icon={Activity}
        title="平均步数"
        value={formatSteps(totals.avgSteps)}
        sub={
          totals.tasksWithSteps > 0
            ? `共 ${formatInteger(totals.totalSteps)} 步 · ${formatInteger(totals.tasksWithSteps)} / ${formatInteger(totals.taskCount)} 个任务有记录`
            : "暂无执行步数记录"
        }
      />
      <StatCard
        icon={Hand}
        title="人工接管率"
        value={formatRate(totals.humanTakeoverRate)}
        sub={
          totals.taskCount > 0
            ? `接管 ${formatInteger(totals.tasksWithHumanTakeover)} / ${formatInteger(totals.taskCount)} 个任务 · ${formatInteger(totals.humanVerificationCount)} 次请求`
            : "暂无关联任务"
        }
      />
    </div>
  );
}

interface StatCardProps {
  icon: LucideIcon;
  title: string;
  value: string;
  sub: string;
  hint?: string;
}

function StatCard({ icon: Icon, title, value, sub, hint }: StatCardProps): React.JSX.Element {
  return (
    <div className="stat-card">
      <span className="stat-label">
        <Icon aria-hidden="true" />
        {title}
      </span>
      <span className="stat-value" title={hint ?? value}>
        {value}
      </span>
      <span className="stat-sub">{sub}</span>
    </div>
  );
}

function AnalyticsRow({ group }: { group: ModelAnalyticsGroup }): React.JSX.Element {
  const metrics = group.metrics;
  return (
    <tr>
      <td>
        <div className="t-main" title={group.label}>
          {group.label}
        </div>
        {group.detail ? (
          <div className="t-meta" title={group.detail}>
            {group.detail}
          </div>
        ) : null}
      </td>
      <td>
        <div className="t-main">
          {formatInteger(metrics.requestCount)} 次 · {formatRate(metrics.requestSuccessRate)}
        </div>
        <div className="t-meta">{requestBreakdown(metrics)}</div>
      </td>
      <td
        title={`输入 ${formatInteger(metrics.inputTokens)} · 输出 ${formatInteger(metrics.outputTokens)} · 缓存读取 ${formatInteger(metrics.cacheReadInputTokens)} · 缓存写入 ${formatInteger(metrics.cacheCreationInputTokens)}`}
      >
        <div className="t-main">
          {formatToken(metrics.inputTokens)} / {formatToken(metrics.outputTokens)}
        </div>
        <div className="t-meta">
          缓存读/写 {formatToken(metrics.cacheReadInputTokens)} /{" "}
          {formatToken(metrics.cacheCreationInputTokens)} · 合计 {formatToken(metrics.totalTokens)}
        </div>
      </td>
      <td>
        <div className="t-main">{formatDuration(metrics.avgDurationMs)}</div>
        <div className="t-meta">
          {metrics.timedRequests > 0
            ? `总 ${formatDuration(metrics.totalDurationMs)} · ${formatInteger(metrics.timedRequests)} 次`
            : "无计时请求"}
        </div>
      </td>
      <td>
        <div className="t-main">
          {formatInteger(metrics.taskCount)} 个 · {formatRate(metrics.taskSuccessRate)}
        </div>
        <div className="t-meta">{taskBreakdown(metrics)}</div>
      </td>
      <td>
        <div className="t-main">{formatSteps(metrics.avgSteps)}</div>
        <div className="t-meta">
          {metrics.tasksWithSteps > 0
            ? `共 ${formatInteger(metrics.totalSteps)} 步 · ${formatInteger(metrics.tasksWithSteps)} 个任务`
            : "无步数记录"}
        </div>
      </td>
      <td>
        <div className="t-main">{formatRate(metrics.humanTakeoverRate)}</div>
        <div className="t-meta">
          {metrics.taskCount > 0
            ? `接管 ${formatInteger(metrics.tasksWithHumanTakeover)} / ${formatInteger(metrics.taskCount)} 个任务 · ${formatInteger(metrics.humanVerificationCount)} 次请求`
            : "无关联任务"}
        </div>
      </td>
    </tr>
  );
}

function requestBreakdown(metrics: ModelAnalyticsMetrics): string {
  const parts = [
    `完成 ${formatInteger(metrics.completedRequests)}`,
    `失败 ${formatInteger(metrics.failedRequests)}`,
  ];
  if (metrics.cancelledRequests > 0) parts.push(`取消 ${formatInteger(metrics.cancelledRequests)}`);
  if (metrics.activeRequests > 0) parts.push(`进行中 ${formatInteger(metrics.activeRequests)}`);
  return parts.join(" · ");
}

function taskBreakdown(metrics: ModelAnalyticsMetrics): string {
  const parts = [
    `完成 ${formatInteger(metrics.completedTasks)}`,
    `失败 ${formatInteger(metrics.failedTasks)}`,
  ];
  if (metrics.cancelledTasks > 0) parts.push(`取消 ${formatInteger(metrics.cancelledTasks)}`);
  return parts.join(" · ");
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString("zh-CN");
}

function formatToken(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return formatInteger(value);
}

function formatDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  return `${(value / 60_000).toFixed(1)} min`;
}

function formatRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function formatSteps(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
