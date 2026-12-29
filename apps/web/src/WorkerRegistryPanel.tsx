/* eslint-disable react-hooks/set-state-in-effect -- server snapshots refresh from event revisions */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ActiveRosterView,
  ActiveWorkerCard,
  TaskStatus,
  WorkerArchiveRecord,
  WorkerArchiveSearchResult,
  WorkerArchiveSource,
  WorkerArchiveStatus,
  WorkerStatus,
  WorkerSummaryView,
} from "@agent-in-box/protocol";
import {
  Archive,
  ArrowLeft,
  File,
  FileImage,
  FileText,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { api } from "./api";
import { formatBytes, formatDate, TASK_STATUS_LABELS, VM_POWER_STATE_LABELS } from "./format";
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

interface WorkerRegistryPanelProps {
  revision: number;
  onChanged(): void;
}

type ArchiveFilter = string; // "all" | "artifacts" | "project:<id>"

type PillTone = "ok" | "warn" | "bad" | "accent";
type DotTone = "ok" | "run" | "warn" | "bad";

interface PillMeta {
  label: string;
  tone: PillTone | null;
}

interface RosterMeta extends PillMeta {
  dot: DotTone | null;
}

const WORKER_STATUS_META: Record<WorkerStatus, RosterMeta> = {
  starting: { label: "启动中", tone: null, dot: "run" },
  running: { label: "执行中", tone: "accent", dot: "run" },
  idle: { label: "空闲", tone: "ok", dot: "ok" },
  archiving: { label: "归档中", tone: "warn", dot: "warn" },
  archived: { label: "已归档", tone: null, dot: null },
  restoring: { label: "恢复中", tone: "accent", dot: "run" },
  failed: { label: "异常", tone: "bad", dot: "bad" },
};

const ARCHIVE_STATUS_META: Record<WorkerArchiveStatus, PillMeta> = {
  available: { label: "可恢复", tone: "accent" },
  restored: { label: "已恢复", tone: "ok" },
  superseded: { label: "已被新归档替代", tone: null },
};

const ARCHIVE_SOURCE_LABELS: Record<WorkerArchiveSource, string> = {
  manual: "手动归档",
  auto: "自动归档",
};

const ARCHIVE_BLOCKER_LABELS: Record<string, string> = {
  already_archived: "Worker 已经归档",
  worker_starting: "Worker 正在启动",
  worker_running: "Worker 正在执行任务",
  worker_archiving: "Worker 正在归档",
  worker_restoring: "Worker 正在恢复会话",
  worker_failed: "Worker 需要恢复后才能归档",
  current_task: "Worker 仍记录着当前任务",
  active_tasks: "仍有运行中或等待中的任务",
  pending_approvals: "仍有待审批的动作",
  pending_inputs: "仍有待处理的消息",
  execution_lease: "Worker 仍持有虚拟机执行租约",
};

const FILTER_PROJECT_PREFIX = "project:";
const ARCHIVE_PAGE_SIZE = 25;

export function WorkerRegistryPanel({
  revision,
  onChanged,
}: WorkerRegistryPanelProps): React.JSX.Element {
  const [roster, setRoster] = useState<ActiveRosterView | null>(null);
  const [archives, setArchives] = useState<WorkerArchiveSearchResult | null>(null);
  const [projectNames, setProjectNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [vmNames, setVmNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [query, setQuery] = useState("");
  const queryRef = useRef("");
  const appliedQueryRef = useRef("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  const [filter, setFilter] = useState<ArchiveFilter>("all");
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [selectedArchiveId, setSelectedArchiveId] = useState<string | null>(null);
  const [summary, setSummary] = useState<WorkerSummaryView | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryTick, setSummaryTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<WorkerArchiveRecord | null>(null);
  const toast = useToast();

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  const load = useCallback(async (archiveQuery?: string): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    setLoadMoreError(null);
    try {
      const trimmed = (archiveQuery ?? queryRef.current).trim();
      appliedQueryRef.current = trimmed;
      const [rosterResult, archivesResult, projectsResult, vmsResult] = await Promise.allSettled([
        api.activeRoster(),
        api.searchWorkerArchives({
          ...(trimmed ? { query: trimmed } : {}),
          limit: ARCHIVE_PAGE_SIZE,
          offset: 0,
        }),
        api.projects(),
        api.vms(),
      ]);
      if (rosterResult.status === "rejected") throw rosterResult.reason;
      if (archivesResult.status === "rejected") throw archivesResult.reason;
      setRoster(rosterResult.value);
      setArchives(archivesResult.value);
      if (projectsResult.status === "fulfilled") {
        const projects = new Map<string, string>();
        for (const item of projectsResult.value) projects.set(item.project.id, item.project.name);
        setProjectNames(projects);
      }
      if (vmsResult.status === "fulfilled") {
        const vms = new Map<string, string>();
        for (const item of vmsResult.value.items) vms.set(item.vm.id, item.vm.name);
        setVmNames(vms);
      }
    } catch (cause) {
      setLoadError(errorMessage(cause, "无法读取归档列表，请检查控制平面连接后重试。"));
    } finally {
      setLoading(false);
    }
  }, []);

  async function loadMoreArchives(): Promise<void> {
    if (loadingMore || archives === null) return;
    if (archives.items.length >= archives.total) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await api.searchWorkerArchives({
        ...(appliedQueryRef.current ? { query: appliedQueryRef.current } : {}),
        limit: ARCHIVE_PAGE_SIZE,
        offset: archives.items.length,
      });
      setArchives((current) => {
        if (!current) return page;
        const seen = new Set(current.items.map((item) => item.id));
        const appended = page.items.filter((item) => !seen.has(item.id));
        return { ...current, items: [...current.items, ...appended], total: page.total };
      });
    } catch (cause) {
      setLoadMoreError(errorMessage(cause, "没有加载到更多归档，请稍后重试。"));
    } finally {
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    void load();
  }, [load, revision]);

  useEffect(() => {
    if (!selectedWorkerId) {
      setSummary(null);
      setSummaryLoading(false);
      return;
    }
    let active = true;
    setSummaryLoading(true);
    setSummary(null);
    setSummaryError(null);
    void api
      .workerSummary(selectedWorkerId)
      .then((next) => {
        if (active) {
          setSummary(next);
          setSummaryError(null);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setSummaryError(errorMessage(cause, "无法读取 Worker 摘要，请稍后重试。"));
        }
      })
      .finally(() => {
        if (active) setSummaryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedWorkerId, revision, summaryTick]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key.toLowerCase() !== "k" || (!event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      searchRef.current?.focus();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  async function resumeWorker(workerId: string): Promise<void> {
    setBusy(true);
    setActionError(null);
    try {
      const result = await api.workerResume(workerId, { mode: "auto" });
      toast.success("Worker 会话已恢复", {
        description:
          "恢复方式：" +
          (result.restoreMode === "native" ? "原生会话" : "摘要语义恢复") +
          (result.notice ? "。" + result.notice : ""),
      });
      await load(appliedQueryRef.current);
      onChanged();
    } catch (cause) {
      setActionError(errorMessage(cause, "请检查 Worker 状态后重试。"));
    } finally {
      setBusy(false);
    }
  }

  async function restoreArchive(archive: WorkerArchiveRecord): Promise<void> {
    setBusy(true);
    setRestoreError(null);
    try {
      await api.createWorker({
        projectId: archive.projectId,
        vmId: archive.vmId,
        conversationId: archive.conversationId,
        restoreArchiveId: archive.id,
      });
      setRestoreTarget(null);
      toast.success("已从归档恢复为新的 Worker 会话", {
        description: "已按归档摘要启动新的 Worker 会话；截图和环境变化已注入首回合。",
      });
      await load(appliedQueryRef.current);
      onChanged();
    } catch (cause) {
      const detail = errorMessage(cause, "请检查归档状态和项目虚拟机后重试。");
      setRestoreError(detail.startsWith("恢复没有成功") ? detail : "恢复没有成功：" + detail);
    } finally {
      setBusy(false);
    }
  }

  const archiveItems = archives?.items ?? [];
  const visibleArchives = archiveItems.filter((archive) => archiveMatchesFilter(archive, filter));
  const selectedArchive = selectedWorkerId
    ? null
    : (visibleArchives.find((archive) => archive.id === selectedArchiveId) ??
      visibleArchives[0] ??
      null);
  const selectedWorkerCard =
    roster?.workers.find((card) => card.workerId === selectedWorkerId) ?? null;
  const workerSummary = summary?.worker.id === selectedWorkerId ? summary : null;

  const projectCounts = new Map<string, number>();
  for (const archive of archiveItems) {
    projectCounts.set(archive.projectId, (projectCounts.get(archive.projectId) ?? 0) + 1);
  }
  const artifactCount = archiveItems.filter((archive) => archive.artifacts.length > 0).length;
  const projectFilters = [...projectCounts.entries()].map(([projectId, count]) => ({
    projectId,
    count,
    name: projectNames.get(projectId) ?? "未命名项目",
  }));

  function focusDetailOnNarrow(): void {
    if (
      typeof window.matchMedia !== "function" ||
      !window.matchMedia("(max-width: 1000px)").matches
    ) {
      return;
    }
    requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: "start" }));
  }

  function selectWorker(workerId: string): void {
    const next = selectedWorkerId === workerId ? null : workerId;
    setSelectedWorkerId(next);
    setActionError(null);
    if (next) focusDetailOnNarrow();
  }

  function selectArchiveFilter(next: ArchiveFilter): void {
    setFilter(next);
    setSelectedWorkerId(null);
    setSelectedArchiveId(null);
    setLoadMoreError(null);
    // 筛选变化时回到第一页，避免分页游标混用。
    void load(appliedQueryRef.current);
  }

  function clearFilters(): void {
    setFilter("all");
    setQuery("");
    queryRef.current = "";
    setSelectedWorkerId(null);
    setSelectedArchiveId(null);
    void load("");
  }

  function onSearchSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setSelectedWorkerId(null);
    setSelectedArchiveId(null);
    void load(query);
  }

  function onClearSearch(): void {
    setQuery("");
    queryRef.current = "";
    setSelectedWorkerId(null);
    setSelectedArchiveId(null);
    void load("");
    searchRef.current?.focus();
  }

  function retrySummary(): void {
    setSummaryError(null);
    setSummaryTick((value) => value + 1);
  }

  const initialLoading = loading && archives === null;
  const noArchives = archives !== null && visibleArchives.length === 0;

  return (
    <Page className="archive-page">
      <PageHead title="归档" sub="已归档的 Worker 会话仍可搜索、查看摘要并恢复" />

      <div className="archive-roster" role="group" aria-label="活跃 Worker">
        <span className="r-label">活跃 Worker</span>
        {roster === null ? (
          loading ? (
            <LoadingState label="正在读取活跃 Worker…" />
          ) : (
            <span className="muted small">暂时无法读取活跃 Worker。</span>
          )
        ) : roster.workers.length === 0 ? (
          <span className="muted small">当前没有活跃 Worker。</span>
        ) : (
          roster.workers.map((card) => (
            <RosterChip
              key={card.workerId}
              card={card}
              selected={selectedWorkerId === card.workerId}
              onSelect={() => selectWorker(card.workerId)}
            />
          ))
        )}
      </div>

      {loadError && (
        <ErrorState title="归档没有加载完成" message={loadError} onRetry={() => void load()} />
      )}

      <PageBody className="split wide archive-body">
        <div className="stack col fixed archive-browser">
          <form className="archive-search" role="search" onSubmit={onSearchSubmit}>
            <Search aria-hidden="true" />
            <input
              id="archive-search-input"
              ref={searchRef}
              className="input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  onClearSearch();
                }
              }}
              placeholder="搜索任务目标、摘要或产物…"
              aria-label="搜索归档"
              autoComplete="off"
            />
            {query ? (
              <button
                type="button"
                className="ibtn search-clear"
                aria-label="清空搜索"
                onClick={onClearSearch}
              >
                <X aria-hidden="true" />
              </button>
            ) : (
              <kbd>Ctrl K</kbd>
            )}
          </form>

          <div className="chips archive-chips" role="group" aria-label="归档筛选">
            <button
              type="button"
              className="chip"
              aria-pressed={filter === "all"}
              onClick={() => selectArchiveFilter("all")}
            >
              全部<span className="count">{archives?.total ?? archiveItems.length}</span>
            </button>
            <button
              type="button"
              className="chip"
              aria-pressed={filter === "artifacts"}
              onClick={() => selectArchiveFilter("artifacts")}
            >
              有产物<span className="count">{artifactCount}</span>
            </button>
            {projectFilters.map((project) => (
              <button
                key={project.projectId}
                type="button"
                className="chip"
                aria-pressed={filter === FILTER_PROJECT_PREFIX + project.projectId}
                onClick={() => selectArchiveFilter(FILTER_PROJECT_PREFIX + project.projectId)}
              >
                <span className="truncate">{project.name}</span>
                <span className="count">{project.count}</span>
              </button>
            ))}
          </div>

          <div className="arch-list col-scroll" data-scroll>
            {initialLoading ? (
              <LoadingState label="正在加载归档…" />
            ) : noArchives ? (
              <EmptyState
                icon={<Archive aria-hidden="true" />}
                title={query ? "没有匹配的归档" : "还没有归档记录"}
                description={
                  query
                    ? "换一个关键词，或清空搜索查看全部归档。"
                    : "Worker 会话归档后会自动出现在这里，仍可搜索摘要和产物。"
                }
                action={
                  query || filter !== "all" ? (
                    <button type="button" className="secondary sm" onClick={clearFilters}>
                      清空筛选
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <ul className="archive-results" aria-label="归档结果">
                {visibleArchives.map((archive) => (
                  <li key={archive.id}>
                    <button
                      type="button"
                      className={cx("arch-item", selectedArchive?.id === archive.id && "active")}
                      aria-current={selectedArchive?.id === archive.id ? "true" : undefined}
                      onClick={() => {
                        setSelectedArchiveId(archive.id);
                        setSelectedWorkerId(null);
                        setActionError(null);
                        setRestoreError(null);
                        focusDetailOnNarrow();
                      }}
                    >
                      <span className="a-title">{archiveTitle(archive)}</span>
                      <span className="a-summary">{archiveSummaryText(archive.summary)}</span>
                      <span className="a-meta">
                        <span>{projectName(projectNames, archive.projectId)}</span>
                        <span>归档于 {formatWhen(archive.createdAt)}</span>
                        <span>{archive.artifacts.length} 个产物</span>
                        {archive.status !== "available" && (
                          <span className={pillClass(ARCHIVE_STATUS_META[archive.status].tone)}>
                            {ARCHIVE_STATUS_META[archive.status].label}
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {archives !== null && archives.total > 0 ? (
              <div className="archive-pager">
                <span className="muted xs">
                  已显示 {archiveItems.length} / 共 {archives.total} 条
                </span>
                {archives.total > archiveItems.length ? (
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={loadingMore}
                    aria-busy={loadingMore}
                    onClick={() => void loadMoreArchives()}
                  >
                    {loadingMore ? "正在加载更多…" : "加载更多"}
                  </button>
                ) : null}
              </div>
            ) : null}
            {loadMoreError ? (
              <ErrorState
                title="没有加载到更多归档"
                message={loadMoreError}
                onRetry={() => void loadMoreArchives()}
              />
            ) : null}
          </div>
        </div>

        {selectedWorkerId ? (
          <aside
            className="card detail archive-detail col fixed"
            aria-label="Worker 摘要"
            ref={detailRef}
          >
            <div className="detail-head">
              <div className="d-top">
                {workerSummary ? (
                  <span className={pillClass(WORKER_STATUS_META[workerSummary.worker.status].tone)}>
                    {WORKER_STATUS_META[workerSummary.worker.status].label}
                  </span>
                ) : (
                  <span className="pill">读取中</span>
                )}
                <span className="spacer" />
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => setSelectedWorkerId(null)}
                >
                  <ArrowLeft aria-hidden="true" />
                  返回归档
                </button>
              </div>
              <h2>Worker 会话摘要</h2>
              <p className="detail-meta">
                {selectedWorkerCard?.projectName ??
                  (workerSummary
                    ? projectName(projectNames, workerSummary.worker.projectId)
                    : "Worker")}
                {selectedWorkerCard?.vmName
                  ? " · " + selectedWorkerCard.vmName
                  : workerSummary
                    ? " · " + vmName(vmNames, workerSummary.worker.vmId)
                    : ""}
              </p>
            </div>
            <div className="detail-body col-scroll" data-scroll>
              {summaryLoading ? (
                <LoadingState label="正在读取 Worker 摘要…" />
              ) : summaryError ? (
                <ErrorState
                  title="摘要没有加载完成"
                  message={summaryError}
                  onRetry={retrySummary}
                />
              ) : workerSummary ? (
                <WorkerSummaryDetail
                  summary={workerSummary}
                  card={selectedWorkerCard}
                  projectLabel={projectName(projectNames, workerSummary.worker.projectId)}
                  vmLabel={vmName(vmNames, workerSummary.worker.vmId)}
                  busy={busy}
                  error={actionError}
                  onResume={() => void resumeWorker(workerSummary.worker.id)}
                />
              ) : (
                <EmptyState
                  icon={<ShieldAlert aria-hidden="true" />}
                  title="没有读取到摘要"
                  description="Worker 可能刚刚归档或已被移除，可以返回归档列表继续浏览。"
                />
              )}
            </div>
          </aside>
        ) : selectedArchive ? (
          <aside
            className="card detail archive-detail col fixed"
            aria-label="归档详情"
            ref={detailRef}
          >
            <div className="detail-head">
              <div className="d-top">
                <span className={pillClass(ARCHIVE_STATUS_META[selectedArchive.status].tone)}>
                  {ARCHIVE_STATUS_META[selectedArchive.status].label}
                </span>
                <span className="pill">{ARCHIVE_SOURCE_LABELS[selectedArchive.source]}</span>
                <span className="spacer" />
              </div>
              <h2>{archiveTitle(selectedArchive)}</h2>
              <p className="detail-meta">
                {projectName(projectNames, selectedArchive.projectId)} · 归档于{" "}
                {formatWhen(selectedArchive.createdAt)}
              </p>
            </div>
            <div className="detail-body col-scroll" data-scroll>
              <dl className="kv">
                <dt>项目</dt>
                <dd>{projectName(projectNames, selectedArchive.projectId)}</dd>
                <dt>虚拟机</dt>
                <dd>{vmName(vmNames, selectedArchive.vmId)}</dd>
                <dt>归档时间</dt>
                <dd>{formatDate(selectedArchive.createdAt)}</dd>
                <dt>归档方式</dt>
                <dd>{ARCHIVE_SOURCE_LABELS[selectedArchive.source]}</dd>
                <dt>任务</dt>
                <dd>
                  {selectedArchive.restorePoint
                    ? restorePointSummary(
                        selectedArchive.restorePoint.taskCount,
                        selectedArchive.restorePoint.latestTaskStatus,
                      )
                    : "没有记录任务数"}
                </dd>
                {selectedArchive.restorePoint && (
                  <>
                    <dt>归档时虚拟机</dt>
                    <dd>{VM_POWER_STATE_LABELS[selectedArchive.restorePoint.vmPowerState]}</dd>
                  </>
                )}
              </dl>

              <section className="detail-section">
                <div className="section-title">摘要</div>
                <p className="detail-copy">{archiveSummaryText(selectedArchive.summary)}</p>
              </section>

              <section className="detail-section">
                <div className="section-title">
                  产物
                  <span className="count">{selectedArchive.artifacts.length}</span>
                </div>
                {selectedArchive.artifacts.length > 0 ? (
                  <ul className="archive-artifacts">
                    {selectedArchive.artifacts.map((artifact) => {
                      const Icon = artifactIcon(artifact.name);
                      return (
                        <li
                          key={artifact.taskId + ":" + artifact.relativePath + ":" + artifact.name}
                        >
                          <span className="artifact-ic" aria-hidden="true">
                            <Icon />
                          </span>
                          <span className="artifact-main">
                            <strong>{artifact.name}</strong>
                            <span>{formatBytes(artifact.sizeBytes)}</span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="muted small">这次归档没有记录产物。</p>
                )}
              </section>

              <div className="detail-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || selectedArchive.status === "superseded"}
                  aria-busy={busy}
                  aria-describedby={
                    selectedArchive.status === "superseded" ? "archive-superseded-note" : undefined
                  }
                  onClick={() => {
                    setRestoreError(null);
                    setRestoreTarget(selectedArchive);
                  }}
                >
                  <RotateCcw aria-hidden="true" />
                  恢复会话
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled
                  aria-describedby="archive-delete-hint"
                >
                  <Trash2 aria-hidden="true" />
                  删除记录…
                </button>
              </div>
              {selectedArchive.status === "superseded" ? (
                <p className="muted xs detail-note" id="archive-superseded-note">
                  这份归档已被更新的归档替代
                </p>
              ) : (
                <p className="muted xs detail-note">
                  恢复后会重新观察桌面，并注入离开期间的环境变化。
                </p>
              )}
              <p className="muted xs detail-note" id="archive-delete-hint">
                当前控制平面还没有提供删除归档记录的接口，删除记录暂不可用。
              </p>
            </div>
          </aside>
        ) : (
          <aside
            className="card detail archive-detail col fixed"
            aria-label="归档详情"
            ref={detailRef}
          >
            <div className="detail-body col-scroll" data-scroll>
              <EmptyState
                icon={<Archive aria-hidden="true" />}
                title={noArchives ? "没有可查看的归档" : "选择一个归档"}
                description={
                  noArchives
                    ? "调整搜索或筛选条件后，归档详情会显示在这里。"
                    : "左侧列表中的归档会在这里显示摘要、产物和恢复操作。"
                }
              />
            </div>
          </aside>
        )}
      </PageBody>

      <ConfirmDialog
        open={restoreTarget !== null}
        title="从这份归档恢复会话？"
        description="将按这份归档的摘要启动一个新的 Worker 会话，并占用该项目的虚拟机。"
        confirmLabel="恢复会话"
        cancelLabel="取消"
        busy={busy}
        busyLabel="正在恢复…"
        error={restoreError}
        onCancel={() => {
          if (busy) return;
          setRestoreTarget(null);
          setRestoreError(null);
        }}
        onConfirm={() => {
          if (restoreTarget) void restoreArchive(restoreTarget);
        }}
      >
        {restoreTarget ? <p className="detail-copy small">{archiveTitle(restoreTarget)}</p> : null}
      </ConfirmDialog>
    </Page>
  );
}

interface RosterChipProps {
  card: ActiveWorkerCard;
  selected: boolean;
  onSelect(): void;
}

function RosterChip({ card, selected, onSelect }: RosterChipProps): React.JSX.Element {
  const meta = WORKER_STATUS_META[card.status];
  const detail = [
    card.projectName,
    meta.label,
    card.pendingApprovals > 0 ? "待审批 " + card.pendingApprovals : null,
    card.pendingInputs > 0 ? "待处理 " + card.pendingInputs : null,
  ]
    .filter((item): item is string => item !== null)
    .join("，");
  return (
    <button
      type="button"
      className={cx("roster-chip", selected && "active")}
      aria-pressed={selected}
      aria-label={"查看 " + detail + " 的 Worker 摘要"}
      onClick={onSelect}
    >
      <span className={dotClass(meta.dot)} aria-hidden="true" />
      <span className="r-name truncate">{card.projectName}</span>
      <span className="r-state">{meta.label}</span>
      {card.pendingApprovals > 0 && <span className="r-badge">待审批 {card.pendingApprovals}</span>}
    </button>
  );
}

interface WorkerSummaryDetailProps {
  summary: WorkerSummaryView;
  card: ActiveWorkerCard | null;
  projectLabel: string;
  vmLabel: string;
  busy: boolean;
  error: string | null;
  onResume(): void;
}

function WorkerSummaryDetail({
  summary,
  card,
  projectLabel,
  vmLabel,
  busy,
  error,
  onResume,
}: WorkerSummaryDetailProps): React.JSX.Element {
  const meta = WORKER_STATUS_META[summary.worker.status];
  const latest = summary.latestArchive;
  const activeCard = card ?? summary.card;
  const canResume = summary.worker.status === "archived" || summary.worker.status === "failed";
  return (
    <>
      <dl className="kv">
        <dt>状态</dt>
        <dd>{meta.label}</dd>
        <dt>项目</dt>
        <dd>{activeCard?.projectName ?? projectLabel}</dd>
        <dt>虚拟机</dt>
        <dd>{activeCard?.vmName ?? vmLabel}</dd>
        <dt>虚拟机状态</dt>
        <dd>{activeCard ? VM_POWER_STATE_LABELS[activeCard.vmPowerState] : "暂无数据"}</dd>
        <dt>当前任务</dt>
        <dd>{activeCard?.currentTask?.objective ?? activeCard?.recentTask?.objective ?? "空闲"}</dd>
        <dt>队列</dt>
        <dd>{activeCard ? activeCard.queueDepth + " 个任务" : "暂无数据"}</dd>
        <dt>待审批</dt>
        <dd>{activeCard ? activeCard.pendingApprovals + " 个动作" : "暂无数据"}</dd>
        <dt>待处理消息</dt>
        <dd>{activeCard ? activeCard.pendingInputs + " 条" : "暂无数据"}</dd>
        <dt>最后活跃</dt>
        <dd>{formatDate(summary.worker.lastActiveAt)}</dd>
      </dl>

      {summary.archiveBlockers.blocked && (
        <div className="callout warn">
          <span className="c-ic" aria-hidden="true">
            <ShieldAlert />
          </span>
          <div>
            <strong>归档仍有阻塞</strong>
            <ul className="blocker-list">
              {summary.archiveBlockers.reasons.map((reason) => (
                <li key={reason}>{blockerLabel(reason)}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <section className="detail-section">
        <div className="section-title">最近任务</div>
        {summary.recentTasks.length > 0 ? (
          <ul className="worker-task-list">
            {summary.recentTasks.map((task) => (
              <li key={task.id}>
                <span className={pillClass(taskStatusTone(task.status))}>
                  {TASK_STATUS_LABELS[task.status]}
                </span>
                <span className="truncate">{task.objective}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">还没有分配过任务。</p>
        )}
      </section>

      <section className="detail-section">
        <div className="section-title">最近归档</div>
        {latest ? (
          <div className="latest-archive">
            <div className="flex wrap">
              <span className={pillClass(ARCHIVE_STATUS_META[latest.status].tone)}>
                {ARCHIVE_STATUS_META[latest.status].label}
              </span>
              <span className="muted small">{formatWhen(latest.createdAt)}</span>
            </div>
            <p className="detail-copy small">{archiveSummaryText(latest.summary)}</p>
          </div>
        ) : (
          <p className="muted small">这个 Worker 还没有归档记录。</p>
        )}
      </section>

      {canResume ? (
        <>
          <div className="detail-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              aria-busy={busy}
              onClick={onResume}
            >
              <RotateCcw aria-hidden="true" />
              {busy ? "恢复中…" : "恢复会话"}
            </button>
          </div>
          <p className="muted xs detail-note">
            优先使用原生会话；格式不兼容时会回退到摘要语义恢复。
          </p>
          {error ? <ErrorState title="恢复没有成功" message={error} /> : null}
        </>
      ) : (
        <p className="muted xs detail-note">
          这个 Worker 正在运行或空闲，不需要恢复；要回到历史会话，请在下方归档列表中选择对应归档
        </p>
      )}
    </>
  );
}

function archiveMatchesFilter(archive: WorkerArchiveRecord, filter: ArchiveFilter): boolean {
  if (filter === "artifacts") return archive.artifacts.length > 0;
  if (filter.startsWith(FILTER_PROJECT_PREFIX)) {
    return archive.projectId === filter.slice(FILTER_PROJECT_PREFIX.length);
  }
  return true;
}

function archiveTitle(archive: WorkerArchiveRecord): string {
  const summary = archive.summary.trim();
  const taskLine = /^- \[[^\]]+\] (.+?)(?: — |\r?$)/m.exec(summary);
  const firstLine = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(
      (line) => line.length > 0 && !/^(Environment|Recent tasks|Recent conversation):/i.test(line),
    );
  const candidate = (taskLine?.[1] ?? firstLine ?? "").replace(/\s+/g, " ").trim();
  if (!candidate) return "Worker 会话归档";
  return candidate.length > 48 ? candidate.slice(0, 48) + "…" : candidate;
}

function archiveSummaryText(summary: string): string {
  const sections = summary
    .split(/\n\s*\n/)
    .map((section) => section.trim())
    .filter((section) => section.length > 0);
  const readable = sections.find(
    (section) => !/^(Environment|Recent tasks|Recent conversation):/i.test(section),
  );
  return (readable ?? "归档中没有可读的摘要。").replace(/\s+/g, " ").trim();
}

function restorePointSummary(taskCount: number, latestStatus: TaskStatus | null): string {
  const count = taskCount + " 个任务";
  return latestStatus ? count + " · 最近" + TASK_STATUS_LABELS[latestStatus] : count;
}

function blockerLabel(reason: string): string {
  const separator = reason.indexOf(":");
  const code = separator >= 0 ? reason.slice(0, separator) : reason;
  const mapped = ARCHIVE_BLOCKER_LABELS[code];
  if (mapped) return mapped;
  const text = separator >= 0 ? reason.slice(separator + 1).trim() : reason.trim();
  return text || "存在归档阻塞";
}

function projectName(names: ReadonlyMap<string, string>, id: string): string {
  return names.get(id) ?? "未命名项目";
}

function vmName(names: ReadonlyMap<string, string>, id: string): string {
  return names.get(id) ?? "未命名虚拟机";
}

function artifactIcon(name: string): LucideIcon {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"].includes(extension)) {
    return FileImage;
  }
  if (["csv", "xlsx", "xls", "pdf", "doc", "docx", "txt", "md", "json"].includes(extension)) {
    return FileText;
  }
  return File;
}

function taskStatusTone(status: TaskStatus): PillTone | null {
  switch (status) {
    case "completed":
      return "ok";
    case "failed":
    case "cancelled":
      return "bad";
    case "running":
      return "accent";
    case "waiting_approval":
    case "waiting_human":
    case "blocked":
      return "warn";
    default:
      return null;
  }
}

function pillClass(tone: PillTone | null): string {
  return tone ? "pill " + tone : "pill";
}

function dotClass(tone: DotTone | null): string {
  return tone ? "dot " + tone : "dot";
}

function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function formatWhen(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const now = new Date();
  if (sameDay(date, now)) return "今天 " + clock(date);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return "昨天 " + clock(date);
  if (date.getFullYear() === now.getFullYear()) {
    return date.getMonth() + 1 + " 月 " + date.getDate() + " 日";
  }
  return date.getFullYear() + " 年 " + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
}

function sameDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function clock(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return hours + ":" + minutes;
}

function errorMessage(error: unknown, fallback = "操作没有完成，请稍后重试。"): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /[\u3400-\u9fff]/.test(message) ? message : fallback;
}
