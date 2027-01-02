import { lazy, Suspense, useMemo } from "react";
import {
  Ban,
  ListRestart,
  MessageSquare,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  UserRound,
  X,
} from "lucide-react";
import type { ProjectDetail, TaskBoardSnapshot, TaskDetail } from "@agent-in-box/protocol";
import { api } from "./api";
import { formatBytes } from "./format";
import { Select } from "./Select";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  MoreMenu,
  Page,
  PageBody,
  PageHead,
  ScrollArea,
  useToast,
  type MoreMenuItem,
} from "./ui";
import { ArtifactsTab } from "./task-board/ArtifactsTab";
import { EventsTab } from "./task-board/EventsTab";
import { OverviewTab } from "./task-board/OverviewTab";
import { ScreenshotsTab } from "./task-board/ScreenshotsTab";
import { TaskCreateDialog } from "./task-board/TaskCreateDialog";
import { TaskRow } from "./task-board/TaskRow";
import { TaskStatusPill } from "./task-board/TaskStatusPill";
import { TraceTab } from "./task-board/TraceTab";
import {
  DETAIL_TABS,
  TASK_SCOPES,
  isActiveStatus,
  resourcePressureTone,
} from "./task-board/taskBoardModel";
import { useTaskBoardActions } from "./task-board/useTaskBoardActions";
import { useTaskBoardData } from "./task-board/useTaskBoardData";
import { useTaskBoardDetail } from "./task-board/useTaskBoardDetail";
import { useTaskBoardFilters } from "./task-board/useTaskBoardFilters";
import {
  isPreQueueTaskStatus,
  provisioningFromEvents,
  unassignedWorkerLabel,
} from "./task-board/workerProvisioningModel";

const TaskReplay = lazy(() =>
  import("./TaskReplay").then((module) => ({ default: module.TaskReplay })),
);
const AcceptanceTab = lazy(() =>
  import("./task-board/AcceptanceTab").then((module) => ({ default: module.AcceptanceTab })),
);

export { mergeRecords, mergeTracePages } from "./task-board/taskBoardModel";

interface TaskBoardProps {
  board: TaskBoardSnapshot | null;
  boardError: string | null;
  selectedProject: ProjectDetail | null;
  taskDetail: TaskDetail | null;
  taskDetailError: string | null;
  selectedTaskId: string | null;
  revision: number;
  onSelectTask(taskId: string | null): void;
  onSelectProject(projectId: string): void;
  onOpenProject(projectId: string): void;
  onOpenConversation(projectId: string, conversationId: string): void;
  onOpenWorker?(projectId: string, workerId: string): void;
  onOpenVmConsole?(vmId: string): void;
  onChanged(): Promise<void>;
  onRetryBoard(): void;
  onRetryTaskDetail(): void;
}

export function TaskBoard({
  board,
  boardError,
  selectedProject,
  taskDetail,
  taskDetailError,
  selectedTaskId,
  revision,
  onSelectTask,
  onSelectProject,
  onOpenProject,
  onOpenConversation,
  onOpenWorker,
  onOpenVmConsole,
  onChanged,
  onRetryBoard,
  onRetryTaskDetail,
}: TaskBoardProps): React.JSX.Element {
  const toast = useToast();
  const {
    busy,
    error,
    setError,
    lastProvisioning,
    createOpen,
    objective,
    setObjective,
    setVmId,
    setConversationId,
    priority,
    setPriority,
    dependencyId,
    setDependencyId,
    inboxFiles,
    attachmentIds,
    setAttachmentIds,
    uploadTaskAttachments,
    cancelTarget,
    setCancelTarget,
    createPanelRef,
    selectedVmId,
    selectedConversationId,
    canCreate,
    run,
    createTask,
    confirmCancel,
    closeCreate,
    openCreateTask,
    changeCreateProject,
  } = useTaskBoardActions({
    selectedProject,
    onSelectTask,
    onSelectProject,
    onChanged,
    toast,
  });
  const {
    detailTab,
    setDetailTab,
    detailRef,
    tabsId,
    detail,
    selectTaskAndFocus,
    handleTabKeyDown,
    showScreenshots,
  } = useTaskBoardDetail({ taskDetail, selectedTaskId, onSelectTask });
  const {
    trace,
    traceLoading,
    traceLoadingOlder,
    pendingApproval,
    pendingVerification,
    pendingDecisions,
    pendingError,
    pendingLoading,
    refreshPending,
    eventsLoadingOlder,
    eventPaging,
    mergedEvents,
    traceHasOlder,
    loadOlderTrace,
    loadOlderEvents,
    detailScrollRef,
    projects,
    vms,
    workerLabels,
  } = useTaskBoardData({ board, detail, selectedTaskId, detailTab, revision, setError });
  const {
    projectFilter,
    setProjectFilter,
    vmFilter,
    setVmFilter,
    workerFilter,
    setWorkerFilter,
    scope,
    setScope,
    search,
    setSearch,
    tasks,
    counts,
    filtersActive,
    resetFilters,
  } = useTaskBoardFilters(board);

  function jumpToProject(projectId: string): void {
    // 任务页与项目页共用 WorkManager；切到项目视图并等详情到位后由它定位。
    onOpenProject(projectId);
  }

  const hasTasks = (board?.tasks.length ?? 0) > 0;
  const projectsMissing = board !== null && (board.projects?.length ?? 0) === 0;
  const resources = board?.resources ?? null;
  const detailActionError = error && !createOpen && !cancelTarget ? error : null;
  const overviewProvisioning = useMemo(() => {
    if (!detail) return null;
    const fromEvents = provisioningFromEvents(detail.events);
    if (fromEvents) return fromEvents;
    if (detail.task.latestSummary?.startsWith("Worker 准备失败")) {
      return {
        state: "failed" as const,
        stage: "Worker 准备失败",
        message: detail.task.latestSummary,
        workerId: null,
        action: null,
        error: detail.task.latestSummary,
        retryable: true,
        reason: "worker_start_failed",
        updatedAt: detail.task.updatedAt,
      };
    }
    if (lastProvisioning && lastProvisioning.taskId === detail.task.id) {
      return lastProvisioning.value;
    }
    return null;
  }, [detail, lastProvisioning]);
  const pendingApprovalCount =
    (pendingApproval ? 1 : 0) +
    pendingDecisions.length +
    (detail?.task.status === "waiting_human" ? 1 : 0);

  const actionItems: MoreMenuItem[] = [];
  if (detail) {
    const task = detail.task;
    if (task.status === "blocked") {
      actionItems.push({
        id: "requeue",
        label: "重新排队",
        description: "清空阻塞状态并重新进入队列",
        icon: ListRestart,
        disabled: busy,
        onSelect: () => void run(() => api.requeueTask(task.id), "任务已重新排队"),
      });
    }
    if (task.status === "failed") {
      actionItems.push({
        id: "retry",
        label: "重试",
        description: "使用同一目标重新执行",
        icon: RefreshCw,
        disabled: busy,
        onSelect: () => void run(() => api.retryTask(task.id), "任务已重新提交"),
      });
    }
    if (onOpenVmConsole) {
      actionItems.push({
        id: "console",
        label: "打开实时控制台",
        description: "查看或人工接管虚拟机桌面",
        icon: Monitor,
        onSelect: () => onOpenVmConsole?.(task.vmId),
      });
    }
    if (task.assignedWorkerId && onOpenWorker) {
      actionItems.push({
        id: "worker",
        label: "打开 Worker 会话",
        description: "查看执行者的完整会话",
        icon: UserRound,
        onSelect: () => onOpenWorker?.(task.projectId, task.assignedWorkerId as string),
      });
    }
    actionItems.push({
      id: "conversation",
      label: "打开项目会话",
      description: "回到任务来源会话",
      icon: MessageSquare,
      onSelect: () => onOpenConversation(task.projectId, task.originConversationId),
    });
    if (isActiveStatus(task.status)) {
      actionItems.push({
        id: "cancel",
        label: "取消任务",
        description: "停止当前桌面操作并标记为已取消",
        icon: Ban,
        danger: true,
        disabled: busy,
        onSelect: () => {
          setError(null);
          setCancelTarget(task);
        },
      });
    }
  }

  return (
    <Page className="tasks-page">
      <PageHead
        title="任务"
        sub="每台虚拟机串行执行，不同虚拟机可以并行"
        actions={
          <>
            {projectsMissing ? (
              <span className="xs muted tasks-create-hint">还没有项目，请先创建项目</span>
            ) : null}
            <button
              type="button"
              className="primary"
              disabled={projectsMissing || !canCreate || busy}
              title={
                projectsMissing || canCreate ? undefined : "先选择一个未归档且已绑定虚拟机的项目"
              }
              onClick={openCreateTask}
            >
              <Plus aria-hidden="true" />
              新建任务
            </button>
          </>
        }
      />

      {hasTasks ? (
        <div className="toolbar tasks-toolbar">
          <div className="seg" role="group" aria-label="按状态筛选">
            {TASK_SCOPES.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={scope === item.id}
                onClick={() => setScope(item.id)}
              >
                {item.label}
                <span className="count">{counts[item.id]}</span>
              </button>
            ))}
          </div>
          <div className="toolbar-right">
            <Select
              value={projectFilter}
              onChange={(event) => setProjectFilter(event.target.value)}
              aria-label="按项目筛选"
            >
              <option value="">全部项目</option>
              {(board?.projects ?? []).map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </Select>
            <Select
              value={vmFilter}
              onChange={(event) => setVmFilter(event.target.value)}
              aria-label="按虚拟机筛选"
            >
              <option value="">全部虚拟机</option>
              {(board?.vms ?? []).map((vm) => (
                <option key={vm.id} value={vm.id}>
                  {vm.name}
                </option>
              ))}
            </Select>
            <Select
              value={workerFilter}
              onChange={(event) => setWorkerFilter(event.target.value)}
              aria-label="按 Worker 筛选"
            >
              <option value="">全部 Worker</option>
              {(board?.workers ?? []).map((worker) => (
                <option key={worker.id} value={worker.id}>
                  {workerLabels.get(worker.id) ?? "Worker"}
                </option>
              ))}
            </Select>
            <div className="search">
              <Search aria-hidden="true" />
              <input
                className="input"
                type="search"
                value={search}
                placeholder="搜索任务目标"
                aria-label="搜索任务目标"
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {filtersActive ? (
              <button type="button" className="ghost sm" onClick={resetFilters}>
                清除筛选
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {hasTasks && resources ? (
        <div className="tasks-resbar" role="status">
          <span className="rb-item">
            <span
              className={"dot " + resourcePressureTone(resources.pressure)}
              aria-hidden="true"
            />
            资源预算 <strong>{formatBytes(resources.allocatedMemoryBytes)}</strong> /{" "}
            {formatBytes(resources.effectiveBudgetBytes)}
          </span>
          <span className="rb-sep" aria-hidden="true" />
          <span className="rb-item">
            等待资源 <strong>{resources.waitingResourceTaskCount}</strong>
          </span>
          <span className="rb-item">
            等待虚拟机 <strong>{resources.waitingVmTaskCount}</strong>
          </span>
          <span className="rb-item">
            排队 <strong>{resources.queuedTaskCount}</strong>
          </span>
          {resources.blockedAutoStarts.map((blocked) => (
            <span key={blocked.vmId} className="rb-warn">
              「{blocked.vmName}」自动启动受阻：{blocked.reason}
            </span>
          ))}
        </div>
      ) : null}

      {board === null && boardError ? (
        <PageBody className="tasks-loading">
          <ErrorState
            title="任务看板没有加载完成"
            message={boardError}
            onRetry={onRetryBoard}
            retryLabel="重新加载"
          />
        </PageBody>
      ) : board === null ? (
        <PageBody className="tasks-loading">
          <LoadingState label="正在读取任务看板…" />
        </PageBody>
      ) : board.tasks.length === 0 ? (
        <PageBody className="tasks-empty-body">
          <div className="card">
            <EmptyState
              title={projectsMissing ? "还没有项目" : "还没有任务"}
              description={
                projectsMissing
                  ? "先在项目页创建项目并绑定虚拟机，再回来新建任务。"
                  : canCreate
                    ? "从主会话描述目标，或点击「新建任务」为项目创建第一个任务。"
                    : "先在项目页为项目绑定虚拟机，再回来新建任务。"
              }
              action={
                projectsMissing ? (
                  <button type="button" className="primary" onClick={() => onOpenProject("")}>
                    创建项目
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary"
                    disabled={!canCreate || busy}
                    onClick={openCreateTask}
                  >
                    新建任务
                  </button>
                )
              }
            />
          </div>
        </PageBody>
      ) : (
        <PageBody className="split mid tasks-split">
          <ScrollArea
            className="col scroll tasks-list"
            tabIndex={0}
            role="region"
            aria-label="任务列表"
          >
            {tasks.length > 0 ? (
              <div className="card tbl-wrap">
                <table className="tbl tasks-tbl">
                  <caption className="sr-only">
                    任务看板，可按状态、项目、虚拟机和 Worker 筛选
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">状态</th>
                      <th scope="col">任务</th>
                      <th scope="col">项目 · 虚拟机</th>
                      <th scope="col">Worker</th>
                      <th scope="col">更新</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tasks.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        projectName={projects.get(task.projectId)?.name ?? "未知项目"}
                        vmName={vms.get(task.vmId)?.name ?? "未知虚拟机"}
                        workerName={
                          task.assignedWorkerId
                            ? (workerLabels.get(task.assignedWorkerId) ?? "未知 Worker")
                            : unassignedWorkerLabel(task, board?.workers)
                        }
                        selected={task.id === selectedTaskId}
                        onSelect={() => selectTaskAndFocus(task.id)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="card">
                <EmptyState
                  title="没有符合条件的任务"
                  description="调整状态分段、筛选条件或搜索关键词后再试。"
                  action={
                    <button type="button" className="secondary" onClick={resetFilters}>
                      清除筛选
                    </button>
                  }
                />
              </div>
            )}
          </ScrollArea>

          {!selectedTaskId ? (
            <aside className="card detail col fixed" aria-label="任务详情" ref={detailRef}>
              <ScrollArea className="detail-body">
                <EmptyState
                  title="选择一个任务"
                  description="点选左侧任务，查看概览、执行轨迹、截图和产物。"
                />
              </ScrollArea>
            </aside>
          ) : taskDetailError ? (
            <aside className="card detail col fixed" aria-label="任务详情" ref={detailRef}>
              <div className="detail-head">
                <div className="d-top">
                  <span className="spacer" />
                  <button
                    type="button"
                    className="ibtn"
                    aria-label="关闭详情"
                    onClick={() => onSelectTask(null)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
                <h2>任务详情没有加载完成</h2>
              </div>
              <ScrollArea className="detail-body">
                <ErrorState
                  message={taskDetailError}
                  onRetry={onRetryTaskDetail}
                  retryLabel="重新加载"
                />
              </ScrollArea>
            </aside>
          ) : !detail ? (
            <aside className="card detail col fixed" aria-label="任务详情" ref={detailRef}>
              <div className="detail-head">
                <div className="d-top">
                  <span className="spacer" />
                  <button
                    type="button"
                    className="ibtn"
                    aria-label="关闭详情"
                    onClick={() => onSelectTask(null)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
                <h2>正在读取任务详情…</h2>
              </div>
              <ScrollArea className="detail-body">
                <LoadingState label="正在读取任务详情…" />
              </ScrollArea>
            </aside>
          ) : (
            <aside className="card detail col fixed" aria-label="任务详情" ref={detailRef}>
              <div className="detail-head">
                <div className="d-top">
                  <TaskStatusPill status={detail.task.status} />
                  {detail.task.queuePosition ? (
                    <span className="pill">队列第 {detail.task.queuePosition} 位</span>
                  ) : null}
                  {overviewProvisioning &&
                  isPreQueueTaskStatus(detail.task.status) &&
                  !detail.task.assignedWorkerId ? (
                    <span
                      className={
                        "pill " +
                        (overviewProvisioning.state === "failed"
                          ? "bad"
                          : overviewProvisioning.state === "preparing"
                            ? "accent"
                            : overviewProvisioning.state === "ready"
                              ? "ok"
                              : "warn")
                      }
                      data-testid="provisioning-status-pill"
                    >
                      {overviewProvisioning.stage}
                    </span>
                  ) : null}
                  {pendingApprovalCount > 0 ||
                  detail.task.status === "waiting_approval" ||
                  detail.task.status === "waiting_human" ? (
                    <button
                      type="button"
                      className="secondary sm approval-shortcut"
                      onClick={() => setDetailTab("overview")}
                    >
                      处理审批{pendingApprovalCount > 0 ? ` (${pendingApprovalCount})` : ""}
                    </button>
                  ) : null}
                  <span className="spacer" />
                  <MoreMenu items={actionItems} label="任务操作" />
                  <button
                    type="button"
                    className="ibtn"
                    aria-label="关闭详情"
                    onClick={() => onSelectTask(null)}
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
                <h2 title={detail.task.objective}>{detail.task.objective}</h2>
              </div>

              {detailActionError ? (
                <div className="tasks-detail-error">
                  <ErrorState message={detailActionError} />
                </div>
              ) : null}

              <div
                className="tabs"
                role="tablist"
                aria-label="任务详情"
                onKeyDown={handleTabKeyDown}
              >
                {DETAIL_TABS.map((tab) => {
                  const active = detailTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      id={tabsId + "-tab-" + tab.id}
                      className="tab"
                      aria-selected={active}
                      tabIndex={active ? 0 : -1}
                      onClick={() => setDetailTab(tab.id)}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {detailTab === "overview" ? (
                <ScrollArea
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-overview"}
                  tabIndex={0}
                >
                  <OverviewTab
                    detail={detail}
                    trace={trace}
                    traceLoading={traceLoading}
                    projectName={projects.get(detail.task.projectId)?.name ?? "未知项目"}
                    vmName={vms.get(detail.task.vmId)?.name ?? "未知虚拟机"}
                    workerName={
                      detail.task.assignedWorkerId
                        ? (workerLabels.get(detail.task.assignedWorkerId) ?? "未知 Worker")
                        : "等待认领"
                    }
                    hasWorker={Boolean(detail.task.assignedWorkerId)}
                    busy={busy}
                    pendingApproval={pendingApproval}
                    pendingVerification={pendingVerification}
                    pendingDecisions={pendingDecisions}
                    pendingError={pendingError}
                    pendingLoading={pendingLoading}
                    provisioning={overviewProvisioning}
                    workers={board?.workers ?? []}
                    onProject={() => jumpToProject(detail.task.projectId)}
                    onOpenVmConsole={() => onOpenVmConsole?.(detail.task.vmId)}
                    onOpenWorker={() => {
                      const workerId =
                        detail.task.assignedWorkerId ?? overviewProvisioning?.workerId;
                      if (workerId) onOpenWorker?.(detail.task.projectId, workerId);
                    }}
                    onOpenConversation={() =>
                      onOpenConversation(detail.task.projectId, detail.task.originConversationId)
                    }
                    onSelectTask={selectTaskAndFocus}
                    onApprove={(approvalId) => {
                      void run(
                        () => api.approveApproval(approvalId, "界面批准"),
                        "已批准这次操作",
                      ).then(() => {
                        refreshPending();
                        onRetryTaskDetail();
                      });
                    }}
                    onReject={(approvalId) => {
                      // The shared approval card already asked for confirmation.
                      void run(
                        () => api.rejectApproval(approvalId, "界面拒绝"),
                        "已拒绝这次操作",
                      ).then(() => {
                        refreshPending();
                        onRetryTaskDetail();
                      });
                    }}
                    onResolveHuman={(verificationId) => {
                      void run(
                        () => api.resolveHumanVerification(verificationId, "界面确认人工处理完成"),
                        "已确认人工处理完成，任务恢复执行",
                      ).then(() => {
                        refreshPending();
                        onRetryTaskDetail();
                      });
                    }}
                    onRetryPending={refreshPending}
                    onResolveDecision={(decisionId, approve, note) => {
                      void run(
                        () =>
                          api.resolveTaskDecision(detail.task.id, decisionId, {
                            approve,
                            ...(note ? { note } : {}),
                          }),
                        approve ? "已批准该决策" : "已拒绝该决策",
                      ).then(() => {
                        refreshPending();
                        onRetryTaskDetail();
                      });
                    }}
                    onRetryProvisioning={() => {
                      void run(() => api.retryTask(detail.task.id), "正在重新准备 Worker").then(
                        () => {
                          refreshPending();
                          onRetryTaskDetail();
                        },
                      );
                    }}
                    onRetryTask={() => {
                      void run(() => api.retryTask(detail.task.id), "任务已重新提交").then(() => {
                        refreshPending();
                        onRetryTaskDetail();
                      });
                    }}
                    onRequeue={() => {
                      void run(() => api.requeueTask(detail.task.id), "任务已重新排队").then(() => {
                        refreshPending();
                        onRetryTaskDetail();
                      });
                    }}
                    onShowScreenshots={showScreenshots}
                    onAction={run}
                  />
                </ScrollArea>
              ) : null}

              {detailTab === "acceptance" ? (
                <ScrollArea
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-acceptance"}
                  tabIndex={0}
                >
                  <Suspense fallback={<LoadingState label="正在加载验收信息…" />}>
                    <AcceptanceTab
                      key={detail.task.id}
                      taskId={detail.task.id}
                      revision={revision}
                    />
                  </Suspense>
                </ScrollArea>
              ) : null}

              {detailTab === "trace" ? (
                <ScrollArea
                  ref={detailScrollRef}
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-trace"}
                  tabIndex={0}
                >
                  <TraceTab
                    trace={trace}
                    traceLoading={traceLoading}
                    hasOlder={traceHasOlder}
                    loadingOlder={traceLoadingOlder}
                    onLoadOlder={() => void loadOlderTrace()}
                  />
                </ScrollArea>
              ) : null}

              {detailTab === "replay" ? (
                <ScrollArea
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-replay"}
                  tabIndex={0}
                >
                  <Suspense fallback={<LoadingState label="正在加载只读回放…" />}>
                    <TaskReplay key={detail.task.id} taskId={detail.task.id} />
                  </Suspense>
                </ScrollArea>
              ) : null}

              {detailTab === "shots" ? (
                <ScrollArea
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-shots"}
                  tabIndex={0}
                >
                  <ScreenshotsTab
                    taskId={detail.task.id}
                    trace={trace}
                    traceLoading={traceLoading}
                  />
                </ScrollArea>
              ) : null}

              {detailTab === "artifacts" ? (
                <ScrollArea
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-artifacts"}
                  tabIndex={0}
                >
                  <ArtifactsTab detail={detail} busy={busy} onAction={run} />
                </ScrollArea>
              ) : null}

              {detailTab === "events" ? (
                <ScrollArea
                  ref={detailScrollRef}
                  className="detail-body"
                  role="tabpanel"
                  aria-labelledby={tabsId + "-tab-events"}
                  tabIndex={0}
                >
                  <EventsTab
                    events={mergedEvents}
                    hasOlder={eventPaging.truncated}
                    loadingOlder={eventsLoadingOlder}
                    onLoadOlder={() => void loadOlderEvents()}
                  />
                </ScrollArea>
              ) : null}
            </aside>
          )}
        </PageBody>
      )}

      {createOpen ? (
        <TaskCreateDialog
          board={board}
          selectedProject={selectedProject}
          selectedVmId={selectedVmId}
          selectedConversationId={selectedConversationId}
          objective={objective}
          priority={priority}
          dependencyId={dependencyId}
          inboxFiles={inboxFiles}
          attachmentIds={attachmentIds}
          error={error}
          busy={busy}
          canCreate={canCreate}
          createPanelRef={createPanelRef}
          setVmId={setVmId}
          setConversationId={setConversationId}
          setObjective={setObjective}
          setPriority={setPriority}
          setDependencyId={setDependencyId}
          setAttachmentIds={setAttachmentIds}
          uploadTaskAttachments={uploadTaskAttachments}
          changeCreateProject={changeCreateProject}
          closeCreate={closeCreate}
          createTask={createTask}
        />
      ) : null}

      <ConfirmDialog
        open={cancelTarget !== null}
        title="取消这个任务？"
        description="当前桌面操作会被停止，任务将标记为已取消。"
        confirmLabel="取消任务"
        cancelLabel="保留任务"
        danger
        busy={busy}
        onCancel={() => {
          setCancelTarget(null);
          setError(null);
        }}
        onConfirm={() => void confirmCancel()}
      >
        {cancelTarget ? <p className="tasks-confirm-target">「{cancelTarget.objective}」</p> : null}
        {error ? <ErrorState message={error} /> : null}
      </ConfirmDialog>
    </Page>
  );
}
