import type {
  ControlPlaneState,
  HealthResponse,
  HostCheck,
  HostInspectionReport,
  RuntimeInfo,
  SettingsView,
  StorageReport,
  TaskBoardSnapshot,
  VmListResponse,
} from "@agent-in-box/protocol";
import {
  Activity,
  AlertTriangle,
  CircleCheck,
  Cpu,
  HardDrive,
  History,
  ListChecks,
  MessageSquare,
  Monitor,
} from "lucide-react";
import type { SettingsSection } from "../routes";
import {
  CONTROL_PLANE_STATE_LABELS,
  HOST_CHECK_STATUS_LABELS,
  TASK_STATUS_LABELS,
  formatBytes,
  formatDate,
  formatGb,
} from "../format";
import { pillClass } from "../statusTone";
import { EmptyState, ErrorState, LoadingState, Page, PageBody, PageHead } from "../ui";
import { HostCheckIcon } from "./HostCheckIcon";

interface DashboardOverviewProps {
  health: HealthResponse;
  runtime: RuntimeInfo;
  host: HostInspectionReport | null;
  storage: StorageReport | null;
  settings: SettingsView | null;
  controlPlaneState: ControlPlaneState | null;
  tasks: TaskBoardSnapshot | null;
  vms: VmListResponse | null;
  tasksError: string | null;
  vmsError: string | null;
  error: string | null;
  onRetry(): void;
  onRetryAggregates(): void;
  onNavigate(view: string): void;
  onOpenSettings(section: SettingsSection): void;
}

export function DashboardOverview({
  health,
  host,
  storage,
  settings,
  controlPlaneState,
  tasks,
  vms,
  tasksError,
  vmsError,
  error,
  onRetry,
  onRetryAggregates,
  onNavigate,
  onOpenSettings,
}: DashboardOverviewProps): React.JSX.Element {
  const loading = !host || !storage || !settings;
  const checks = host?.checks ?? [];
  const okChecks = checks.filter((check) => check.status === "ok").length;
  const badChecks = checks.filter((check) => check.status === "error").length;
  const warnChecks = checks.filter(
    (check) => check.status === "warning" || check.status === "unknown",
  ).length;
  const approvalTasks = tasks?.tasks.filter((task) => task.status === "waiting_approval") ?? [];
  const approvalTask = approvalTasks[0];
  const activeTasks =
    tasks?.tasks.filter(
      (task) =>
        task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled",
    ) ?? [];
  const queuedTasks =
    tasks?.tasks.filter(
      (task) =>
        task.status === "queued" ||
        task.status === "waiting_resources" ||
        task.status === "waiting_vm",
    ) ?? [];
  const vmServiceReady = vms?.supervisor.available === true;
  const runningVms = vms?.items.filter((item) => item.vm.powerState === "running").length ?? 0;
  const totalVms = vms?.items.length ?? 0;
  const vmNames =
    vms?.items
      .slice(0, 2)
      .map((item) => item.vm.name)
      .join(" · ") ?? "";
  const memoryPercent =
    host && host.totalMemoryBytes > 0
      ? clampPercent(((host.totalMemoryBytes - host.freeMemoryBytes) / host.totalMemoryBytes) * 100)
      : null;
  const diskPercent =
    storage && storage.totalBytes > 0
      ? clampPercent(((storage.totalBytes - storage.freeBytes) / storage.totalBytes) * 100)
      : null;
  const feed = [...(tasks?.tasks ?? [])]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 5);
  const aggregateError =
    tasksError || vmsError
      ? [
          ...new Set([tasksError, vmsError].filter((value): value is string => Boolean(value))),
        ].join("；")
      : null;
  const virtualizationCheck = checks.find((check) => check.id === "cpu_virtualization");
  const policy = settings?.resourcePolicy;
  const checkTone =
    checks.length === 0
      ? { className: "", label: "暂无结果" }
      : badChecks > 0
        ? { className: "bad", label: badChecks + " 项未通过" }
        : warnChecks > 0
          ? { className: "warn", label: warnChecks + " 项需处理" }
          : { className: "ok", label: okChecks + " 项通过" };

  return (
    <Page className="overview-page">
      <PageHead
        title="总览"
        sub="本机状态与最近活动"
        actions={
          <button type="button" className="primary" onClick={() => onNavigate("session")}>
            <MessageSquare aria-hidden="true" />
            打开主会话
          </button>
        }
      />
      <PageBody>
        {error ? (
          <ErrorState title="读取本机状态失败" message={error} onRetry={onRetry} />
        ) : loading ? (
          <LoadingState label="正在读取本机状态…" />
        ) : (
          <>
            {approvalTask && (
              <div className="callout" role="status">
                <span className="c-ic" aria-hidden="true">
                  <AlertTriangle />
                </span>
                <div>
                  <strong>有 {approvalTasks.length} 个任务在等你审批</strong>
                  <p>
                    「<span className="truncate">{approvalTask.objective}</span>」需要你的确认。
                  </p>
                </div>
                <button type="button" className="secondary sm" onClick={() => onNavigate("tasks")}>
                  查看任务
                </button>
              </div>
            )}

            <div className="tiles">
              <button type="button" className="tile" onClick={() => onOpenSettings("diagnostics")}>
                <span className="t-top">
                  <Cpu aria-hidden="true" />
                  控制平面
                </span>
                <span className="t-val">
                  {controlPlaneState ? CONTROL_PLANE_STATE_LABELS[controlPlaneState] : "在线"}
                </span>
                <span className="t-sub">
                  协议 {health.protocolVersion} · 启动于 {formatDate(health.startedAt)}
                </span>
              </button>

              <button type="button" className="tile" onClick={() => onOpenSettings("runtime")}>
                <span className="t-top">
                  <HardDrive aria-hidden="true" />
                  宿主机
                </span>
                <span className="t-val">
                  {host ? (host.ready ? "就绪" : "待修复") : "暂不可用"}
                </span>
                <span className="t-sub">
                  {host
                    ? formatBytes(host.totalMemoryBytes) +
                      " 内存" +
                      (virtualizationCheck
                        ? " · 硬件虚拟化：" + HOST_CHECK_STATUS_LABELS[virtualizationCheck.status]
                        : "")
                    : "无法读取宿主机信息"}
                </span>
              </button>

              <button type="button" className="tile" onClick={() => onNavigate("vms")}>
                <span className="t-top">
                  <Monitor aria-hidden="true" />
                  虚拟机
                </span>
                <span className="t-val">
                  {vmsError
                    ? "读取失败"
                    : vms && vmServiceReady
                      ? runningVms + " / " + totalVms + " 运行"
                      : "暂不可用"}
                </span>
                <span className="t-sub" title={vmsError ?? undefined}>
                  {vmsError
                    ? vmsError
                    : vms
                      ? vmServiceReady
                        ? vmNames || "尚未创建虚拟机"
                        : "虚拟机服务暂不可用"
                      : "无法读取虚拟机列表"}
                </span>
              </button>

              <button type="button" className="tile" onClick={() => onNavigate("tasks")}>
                <span className="t-top">
                  <ListChecks aria-hidden="true" />
                  任务
                </span>
                <span className="t-val">
                  {tasksError ? "读取失败" : tasks ? activeTasks.length + " 进行中" : "暂不可用"}
                </span>
                <span className="t-sub" title={tasksError ?? undefined}>
                  {tasksError
                    ? tasksError
                    : tasks
                      ? approvalTasks.length + " 待审批 · " + queuedTasks.length + " 排队"
                      : "无法读取任务列表"}
                </span>
              </button>
            </div>
            {aggregateError ? (
              <div className="overview-error" role="alert">
                <AlertTriangle aria-hidden="true" />
                <span className="overview-error-text">部分状态读取失败：{aggregateError}</span>
                <button type="button" className="secondary sm" onClick={onRetryAggregates}>
                  重试
                </button>
              </div>
            ) : (
              <p className="overview-note muted small">点击任意磁贴可直达对应页面。</p>
            )}

            <div className="cols-2">
              <section className="card" aria-labelledby="overview-resources-title">
                <div className="card-h">
                  <Activity aria-hidden="true" />
                  <h2 id="overview-resources-title">资源</h2>
                  <span className="spacer" />
                  <span className="muted small">宿主机</span>
                </div>
                <div className="card-b stack">
                  {memoryPercent !== null && host && (
                    <div className="bar-row">
                      <span className="lbl">内存</span>
                      <div className="bar-track">
                        <div
                          className={memoryPercent >= 90 ? "bar-fill warn" : "bar-fill"}
                          style={{ width: String(memoryPercent) + "%" }}
                        />
                      </div>
                      <span className="val">
                        {formatBytes(host.totalMemoryBytes - host.freeMemoryBytes)} /{" "}
                        {formatBytes(host.totalMemoryBytes)}
                      </span>
                    </div>
                  )}
                  {diskPercent !== null && storage && (
                    <div className="bar-row">
                      <span className="lbl">磁盘</span>
                      <div className="bar-track">
                        <div
                          className={diskPercent >= 90 ? "bar-fill warn" : "bar-fill"}
                          style={{ width: String(diskPercent) + "%" }}
                        />
                      </div>
                      <span className="val">
                        {formatBytes(storage.totalBytes - storage.freeBytes)} /{" "}
                        {formatBytes(storage.totalBytes)}
                      </span>
                    </div>
                  )}
                  {policy && (
                    <p className="muted small">
                      {policy.softMemoryBudgetBytes > 0
                        ? "虚拟机内存预算 " + formatGb(policy.softMemoryBudgetBytes) + " GiB"
                        : "虚拟机内存预算按可用内存自动计算"}
                      ，宿主保留 {formatGb(policy.hostReserveBytes)} GiB。
                    </p>
                  )}
                </div>
              </section>

              <section className="card" aria-labelledby="overview-checks-title">
                <div className="card-h">
                  <CircleCheck aria-hidden="true" />
                  <h2 id="overview-checks-title">环境检查</h2>
                  <span className="spacer" />
                  <span className={("pill " + checkTone.className).trim()}>{checkTone.label}</span>
                </div>
                <div className="card-b">
                  {checks.length === 0 ? (
                    <EmptyState
                      icon={<CircleCheck aria-hidden="true" />}
                      title="暂无检查结果"
                      description="启动本地服务后会自动执行环境检查。"
                    />
                  ) : (
                    <div className="checks">
                      {checks.map((check) => {
                        const tone = hostCheckTone(check.status);
                        return (
                          <div className="check" key={check.id}>
                            <span className={"check-ic " + tone} aria-hidden="true">
                              <HostCheckIcon status={check.status} />
                            </span>
                            <span className="check-name">
                              {HOST_CHECK_LABELS[check.id] ?? "其他检查"}
                            </span>
                            <span className="check-val">{hostCheckResult(check)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <p className="muted small overview-check-note">
                    每次启动时自动执行，全部通过才会创建虚拟机。
                  </p>
                </div>
              </section>
            </div>

            {(tasks !== null || tasksError !== null) && (
              <section className="card" aria-labelledby="overview-activity-title">
                <div className="card-h">
                  <History aria-hidden="true" />
                  <h2 id="overview-activity-title">最近活动</h2>
                  <span className="spacer" />
                  <button type="button" className="link small" onClick={() => onNavigate("tasks")}>
                    全部任务
                  </button>
                </div>
                <div className="card-b tight">
                  {tasksError ? (
                    <ErrorState
                      title="读取最近活动失败"
                      message={tasksError}
                      onRetry={onRetryAggregates}
                    />
                  ) : feed.length === 0 ? (
                    <EmptyState
                      icon={<History aria-hidden="true" />}
                      title="暂无最近活动"
                      description="创建任务后，这里会显示最新的执行状态。"
                    />
                  ) : (
                    <ul className="feed">
                      {feed.map((task) => {
                        const tone = taskStatusTone(task.status);
                        return (
                          <li key={task.id}>
                            <span className="f-time">{formatRelativeTime(task.updatedAt)}</span>
                            <span className="f-text">
                              <b>{task.objective}</b> · {TASK_STATUS_LABELS[task.status]}
                            </span>
                            <span className={pillClass(tone)}>
                              {TASK_STATUS_LABELS[task.status]}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </PageBody>
    </Page>
  );
}

const HOST_CHECK_LABELS: Record<string, string> = {
  os: "操作系统",
  cpu_virtualization: "硬件虚拟化",
  memory: "可用内存",
  disk: "磁盘空间",
};

function hostCheckTone(status: HostCheck["status"]): string {
  if (status === "ok") return "ok";
  if (status === "error") return "bad";
  return "warn";
}

function hostCheckResult(check: HostCheck): string {
  const message = check.message?.trim() ?? "";
  if (/[\u4e00-\u9fff]/.test(message)) return message;
  return HOST_CHECK_STATUS_LABELS[check.status];
}

function taskStatusTone(
  status: TaskBoardSnapshot["tasks"][number]["status"],
): "ok" | "warn" | "bad" | "accent" | null {
  switch (status) {
    case "completed":
      return "ok";
    case "failed":
    case "cancelled":
      return "bad";
    case "waiting_approval":
      return "warn";
    case "running":
      return "accent";
    default:
      return null;
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return formatDate(value);
  const diff = Date.now() - time;
  if (diff <= 60_000) return "刚刚";
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + " 分钟前";
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + " 小时前";
  return Math.floor(diff / 86_400_000) + " 天前";
}
