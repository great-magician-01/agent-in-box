/* eslint-disable react-hooks/set-state-in-effect -- server snapshots and reconnects intentionally update state */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type {
  ProjectDetail,
  ProjectView,
  TaskBoardSnapshot,
  TaskDetail,
  TaskStreamState,
} from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "./api";
import { userFacingError } from "./errorMessage";
import type { ProjectTab } from "./ProjectManager";
import { RouterPanel } from "./RouterPanel";
import { TaskBoard } from "./TaskBoard";
import { LoadingState } from "./ui";

const ProjectManager = lazy(() =>
  import("./ProjectManager").then((module) => ({ default: module.ProjectManager })),
);

const WorkerRegistryPanel = lazy(() =>
  import("./WorkerRegistryPanel").then((module) => ({ default: module.WorkerRegistryPanel })),
);

export type WorkView = "session" | "projects" | "tasks" | "archive";

interface WorkManagerProps {
  view: WorkView;
  onOpenVmConsole?(vmId: string): void;
  onOpenWorker?(projectId: string, workerId: string): void;
  focusProjectId?: string;
  focusTaskId?: string;
  onTaskSelected(taskId: string | null): void;
  onProjectSelected(projectId: string): void;
  onNavigate?(view: "tasks" | "archive" | "settings"): void;
}

export function WorkManager({
  view,
  onOpenVmConsole,
  onOpenWorker,
  focusProjectId,
  focusTaskId,
  onTaskSelected,
  onProjectSelected,
  onNavigate,
}: WorkManagerProps): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [board, setBoard] = useState<TaskBoardSnapshot | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(focusTaskId ?? null);
  const [taskDetail, setTaskDetail] = useState<TaskDetail | null>(null);
  const [streamState, setStreamState] = useState<TaskStreamState>("reconnecting");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [projectVersion, setProjectVersion] = useState(0);
  const [taskVersion, setTaskVersion] = useState(0);
  const [detailTick, setDetailTick] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [taskDetailError, setTaskDetailError] = useState<string | null>(null);
  const [focusedConversationId, setFocusedConversationId] = useState<string | null>(null);
  const [focusedWorkerId, setFocusedWorkerId] = useState<string | null>(null);
  const [projectTab, setProjectTab] = useState<ProjectTab>("overview");
  const selectedProjectRef = useRef<string | null>(null);
  const selectedTaskIdRef = useRef<string | null>(focusTaskId ?? null);
  const projectSignatureRef = useRef<string | null>(null);
  const taskSignatureRef = useRef<string | null>(null);
  const handledWorkerFocusRef = useRef<string | null>(null);
  const pendingProjectScrollRef = useRef(false);
  const inFlightRef = useRef(false);
  const queuedRefreshRef = useRef(false);

  const load = useCallback(async (silent: boolean): Promise<void> => {
    if (inFlightRef.current) {
      queuedRefreshRef.current = true;
      return;
    }
    inFlightRef.current = true;
    if (!silent) setLoading(true);
    try {
      do {
        queuedRefreshRef.current = false;
        try {
          const [nextProjects, nextBoard] = await Promise.all([
            api.projects(true),
            api.taskBoard(),
          ]);
          setProjects(nextProjects);
          setBoard(nextBoard);
          if (
            selectedProjectRef.current === null ||
            !nextProjects.some((view) => view.project.id === selectedProjectRef.current)
          ) {
            const firstId = nextProjects[0]?.project.id ?? null;
            selectedProjectRef.current = firstId;
            setSelectedProjectId(firstId);
          }
          // Only a real change to the selected entities may cascade into
          // detail refetches; plain polling must not.
          const selectedId = selectedProjectRef.current;
          const selectedProjectView = nextProjects.find((view) => view.project.id === selectedId);
          const projectSignature = selectedProjectView?.project.updatedAt ?? null;
          if (projectSignature !== projectSignatureRef.current) {
            projectSignatureRef.current = projectSignature;
            setProjectVersion((value) => value + 1);
            setRevision((value) => value + 1);
          }
          const selectedTask = nextBoard.tasks.find(
            (task) => task.id === selectedTaskIdRef.current,
          );
          const taskSignature = selectedTask
            ? selectedTask.updatedAt + ":" + selectedTask.status
            : null;
          if (taskSignature !== taskSignatureRef.current) {
            taskSignatureRef.current = taskSignature;
            setTaskVersion((value) => value + 1);
          }
          setError(null);
        } catch (cause) {
          setError(userFacingError(cause, "无法读取任务看板，请检查控制平面连接后重试。"));
        }
      } while (queuedRefreshRef.current);
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!focusProjectId || !projects.some((item) => item.project.id === focusProjectId)) return;
    if (selectedProjectRef.current === focusProjectId) return;
    selectedProjectRef.current = focusProjectId;
    setSelectedProjectId(focusProjectId);
    setProjectDetail(null);
    setProjectTab("overview");
  }, [focusProjectId, projects]);

  useEffect(() => {
    setSelectedTaskId(focusTaskId ?? null);
  }, [focusTaskId]);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  const selectTask = useCallback(
    (taskId: string | null) => {
      setSelectedTaskId(taskId);
      onTaskSelected(taskId);
    },
    [onTaskSelected],
  );

  // Live-turn activity hints belong to the conversation view only; reloading
  // the project list and task board for them would be pure overhead.
  useEffect(
    () =>
      subscribeTaskEvents(() => void load(true), setStreamState, { excludeTopics: ["activity"] }),
    [load],
  );

  useEffect(() => {
    if (!selectedProjectId) {
      setProjectDetail(null);
      return;
    }
    let active = true;
    void api
      .project(selectedProjectId)
      .then((detail) => {
        if (active) setProjectDetail(detail);
      })
      .catch((cause: unknown) => {
        if (active) {
          pendingProjectScrollRef.current = false;
          setError(userFacingError(cause, "无法读取项目详情，请稍后重试。"));
        }
      });
    return () => {
      active = false;
    };
  }, [selectedProjectId, projectVersion]);

  useEffect(() => {
    if (!selectedTaskId) {
      setTaskDetail(null);
      setTaskDetailError(null);
      return;
    }
    let active = true;
    setTaskDetailError(null);
    void api
      .taskDetail(selectedTaskId, { eventLimit: 200 })
      .then((detail) => {
        if (active) {
          setTaskDetail(detail);
          setTaskDetailError(null);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setTaskDetailError(userFacingError(cause, "无法读取任务详情，请稍后重试。"));
        }
      });
    return () => {
      active = false;
    };
  }, [selectedTaskId, taskVersion, detailTick]);

  const selectProject = useCallback((projectId: string) => {
    const changed = selectedProjectRef.current !== projectId;
    selectedProjectRef.current = projectId;
    setSelectedProjectId(projectId);
    if (changed) setProjectDetail(null);
  }, []);

  const selectProjectDetail = useCallback(
    (projectId: string) => {
      selectProject(projectId);
      onProjectSelected(projectId);
    },
    [selectProject, onProjectSelected],
  );

  // 从任务页跳转到项目页：先路由到目标项目，等项目详情到位后再定位到详情区。
  const openProject = useCallback(
    (projectId: string) => {
      pendingProjectScrollRef.current = true;
      setProjectTab("overview");
      selectProjectDetail(projectId);
    },
    [selectProjectDetail],
  );

  const retryTaskDetail = useCallback(() => {
    setTaskDetailError(null);
    setDetailTick((value) => value + 1);
  }, []);

  const refreshNow = useCallback(() => {
    setRefreshTick((value) => value + 1);
    setDetailTick((value) => value + 1);
    void load(true);
  }, [load]);

  const selectedDetail = projectDetail?.project.id === selectedProjectId ? projectDetail : null;

  useEffect(() => {
    if (view !== "projects" || !selectedDetail || !pendingProjectScrollRef.current) return;
    pendingProjectScrollRef.current = false;
    document
      .getElementById("project-detail")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [view, selectedDetail]);

  // Opening a conversation jumps straight into its Worker chat in ProjectManager;
  // ProjectManager switches to the sessions tab and consumes focusConversationId.
  const openConversation = useCallback(
    (projectId: string, conversationId: string) => {
      const changed = selectedProjectRef.current !== projectId;
      selectedProjectRef.current = projectId;
      setSelectedProjectId(projectId);
      if (changed) setProjectDetail(null);
      setProjectTab("sessions");
      setFocusedConversationId(conversationId);
      // 任务页与项目页共用同一个 WorkManager：切换路由后定位 effect 才会生效。
      onProjectSelected(projectId);
    },
    [onProjectSelected],
  );

  const openWorker = useCallback(
    (projectId: string, workerId: string) => {
      if (onOpenWorker) {
        onOpenWorker(projectId, workerId);
        return;
      }
      const changed = selectedProjectRef.current !== projectId;
      selectedProjectRef.current = projectId;
      setSelectedProjectId(projectId);
      if (changed) setProjectDetail(null);
      handledWorkerFocusRef.current = null;
      setFocusedWorkerId(workerId);
    },
    [onOpenWorker],
  );

  const clearWorkerFocus = useCallback(() => setFocusedWorkerId(null), []);
  const clearConversationFocus = useCallback(() => setFocusedConversationId(null), []);

  useEffect(() => {
    if (view !== "projects" || !focusedWorkerId || !selectedDetail) return;
    if (handledWorkerFocusRef.current === focusedWorkerId) return;
    if (projectTab !== "sessions") {
      setProjectTab("sessions");
      return;
    }
    const panel = document.getElementById("worker-panel");
    panel?.scrollIntoView({ behavior: "smooth", block: "start" });
    handledWorkerFocusRef.current = focusedWorkerId;
    // An archived project has no Worker panel; clear the request instead of
    // leaving it pending forever.
    if (!panel) clearWorkerFocus();
  }, [view, focusedWorkerId, selectedDetail, projectTab, clearWorkerFocus]);

  if (view === "session") {
    return (
      <RouterPanel
        revision={revision}
        onChanged={() => load(true)}
        {...(onNavigate ? { onOpenSettings: () => onNavigate("settings") } : {})}
      />
    );
  }

  const showStreamChrome = view !== "projects";
  const streamNotice =
    streamState !== "live" ? (
      <p className="muted small work-stream" aria-live="polite">
        <span>连接中断，正在重连…</span>{" "}
        <button type="button" className="link-button" onClick={refreshNow}>
          刷新
        </button>
      </p>
    ) : null;

  return (
    <div className="work-manager">
      {showStreamChrome ? streamNotice : null}
      {showStreamChrome && error && !(view === "tasks" && board === null) ? (
        <div className="notice work-error" role="alert">
          {error}
        </div>
      ) : null}
      {view === "archive" ? (
        <Suspense fallback={<LoadingState label="正在加载归档…" />}>
          <WorkerRegistryPanel revision={revision + refreshTick} onChanged={() => load(true)} />
        </Suspense>
      ) : view === "tasks" ? (
        <TaskBoard
          board={board}
          boardError={error}
          selectedProject={selectedDetail}
          taskDetail={taskDetail}
          taskDetailError={taskDetailError}
          selectedTaskId={selectedTaskId}
          revision={taskVersion + refreshTick}
          onSelectTask={selectTask}
          onSelectProject={selectProject}
          onOpenProject={openProject}
          onOpenConversation={openConversation}
          onOpenWorker={openWorker}
          {...(onOpenVmConsole ? { onOpenVmConsole } : {})}
          onChanged={() => load(true)}
          onRetryBoard={() => void load(true)}
          onRetryTaskDetail={retryTaskDetail}
        />
      ) : (
        <Suspense fallback={<LoadingState label="正在加载项目…" />}>
          <ProjectManager
            projects={projects}
            vms={board?.vms ?? []}
            tasks={board?.tasks ?? []}
            detail={selectedDetail}
            selectedProjectId={selectedProjectId}
            selectedTab={projectTab}
            loading={loading}
            updating={streamState !== "live"}
            error={error}
            revision={revision}
            onSelect={selectProjectDetail}
            onSelectTab={setProjectTab}
            onChanged={() => load(true)}
            onRetry={() => void load(true)}
            onOpenTask={(taskId) => selectTask(taskId)}
            {...(onOpenVmConsole ? { onOpenVmConsole } : {})}
            onWorkerFocusApplied={clearWorkerFocus}
            focusWorkerId={focusedWorkerId}
            focusConversationId={focusedConversationId}
            onConversationFocusApplied={clearConversationFocus}
          />
        </Suspense>
      )}
    </div>
  );
}
