/* eslint-disable react-hooks/set-state-in-effect -- task trace loads as a server snapshot */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Ban,
  Check,
  Clock,
  FileText,
  Image as ImageIcon,
  ListRestart,
  MessageSquare,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  UserRound,
  X,
} from "lucide-react";
import {
  ACTIVE_TASK_STATUSES,
  TASK_STATUSES,
  type ComputerActionType,
  type CuaActionStatus,
  type CuaApprovalStatus,
  type CuaScreenshotKind,
  type CuaApprovalRecord,
  type HumanVerificationRecord,
  type HumanVerificationStatus,
  type InboxFileRecord,
  type ProjectDetail,
  type ResourcePressure,
  type TaskBoardItem,
  type TaskBoardSnapshot,
  type TaskDetail,
  type TaskEventRecord,
  type TaskStatus,
  type TaskTraceView,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { formatBytes, formatDate, TASK_STATUS_LABELS, VM_POWER_STATE_LABELS } from "./format";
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
import { useModalFocus } from "./useModalFocus";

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

type RunAction = <T>(action: () => Promise<T>, successMessage?: string) => Promise<T | null>;
type TaskScope = "all" | "active" | "approval" | "queued" | "done" | "failed";

const DETAIL_TABS = [
  { id: "overview", label: "概览" },
  { id: "trace", label: "轨迹" },
  { id: "shots", label: "截图" },
  { id: "artifacts", label: "产物" },
  { id: "events", label: "事件" },
] as const;

type DetailTab = (typeof DETAIL_TABS)[number]["id"];

const TRACE_PAGE_SIZE = 200;
const EVENT_PAGE_SIZE = 200;

const TASK_SCOPES: ReadonlyArray<{ id: TaskScope; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "进行中" },
  { id: "approval", label: "待审批" },
  { id: "queued", label: "排队" },
  { id: "done", label: "已完成" },
  { id: "failed", label: "失败" },
];

/** Every task status belongs to exactly one segment, so the counts add up. */
const TASK_SCOPE_STATUSES: Record<Exclude<TaskScope, "all">, readonly TaskStatus[]> = {
  active: ["running", "waiting_human"],
  approval: ["waiting_approval"],
  queued: ["created", "waiting_resources", "waiting_vm", "queued", "blocked"],
  done: ["completed"],
  failed: ["failed", "cancelled"],
};

const TASK_SCOPE_KEYS: ReadonlyArray<Exclude<TaskScope, "all">> = [
  "active",
  "approval",
  "queued",
  "done",
  "failed",
];

const STATUS_TONES: Record<TaskStatus, string> = {
  created: "",
  waiting_resources: "warn",
  waiting_vm: "warn",
  queued: "",
  running: "accent",
  waiting_approval: "warn",
  waiting_human: "warn",
  blocked: "bad",
  completed: "ok",
  failed: "bad",
  cancelled: "",
};

const ACTION_TYPE_LABELS: Record<ComputerActionType, string> = {
  screenshot: "截图",
  click: "点击",
  move: "移动",
  scroll: "滚动",
  type_text: "输入文本",
  keypress: "按键",
  drag: "拖拽",
  wait: "等待",
};

const ACTION_STATUS_LABELS: Record<CuaActionStatus, string> = {
  pending_approval: "等待审批",
  executed: "已执行",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
  failed: "失败",
  blocked: "已阻塞",
};

const APPROVAL_STATUS_LABELS: Record<CuaApprovalStatus, string> = {
  pending: "等待审批",
  approved: "已批准",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
};

const APPROVAL_TONES: Record<CuaApprovalStatus, string> = {
  pending: "warn",
  approved: "ok",
  rejected: "bad",
  timed_out: "bad",
  cancelled: "",
};

const SCREENSHOT_KIND_LABELS: Record<CuaScreenshotKind, string> = {
  observation: "观察",
  before: "操作前",
  after: "操作后",
  completion: "完成证据",
};

const HUMAN_VERIFICATION_STATUS_LABELS: Record<HumanVerificationStatus, string> = {
  pending: "等待处理",
  completed: "已处理",
  cancelled: "已取消",
};

const EXECUTION_OUTCOME_LABELS: Record<
  Exclude<NonNullable<TaskTraceView["execution"]>["outcome"], null>,
  string
> = {
  completed: "已完成",
  waiting_human: "等待人工处理",
  blocked: "已阻塞",
  failed: "失败",
  cancelled: "已取消",
};

const TASK_EVENT_LABELS: Record<string, string> = {
  "task.created": "任务创建",
  "task.status_changed": "状态变更",
  "task.priority_changed": "优先级调整",
  "task.claim_released": "Worker 释放任务",
  "task.human_verification_requested": "请求人工处理",
  "task.human_verification_resolved": "人工处理完成",
  "task.artifacts_verified": "产物校验通过",
  "task.artifact_verification_failed": "产物校验失败",
  "task.artifact_reverified": "产物重新校验",
  "task.requeued": "任务重新排队",
  "task.retried": "任务重试",
  "task.cancelled": "任务取消",
};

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [objective, setObjective] = useState("");
  const [vmId, setVmId] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [priority, setPriority] = useState(0);
  const [dependencyId, setDependencyId] = useState("");
  const [inboxFiles, setInboxFiles] = useState<InboxFileRecord[]>([]);
  const [attachmentIds, setAttachmentIds] = useState<string[]>([]);
  const [projectFilter, setProjectFilter] = useState("");
  const [vmFilter, setVmFilter] = useState("");
  const [workerFilter, setWorkerFilter] = useState("");
  const [scope, setScope] = useState<TaskScope>("all");
  const [search, setSearch] = useState("");
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [trace, setTrace] = useState<TaskTraceView | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceLoadingOlder, setTraceLoadingOlder] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<CuaApprovalRecord | null>(null);
  const [pendingVerification, setPendingVerification] = useState<HumanVerificationRecord | null>(
    null,
  );
  const [olderEvents, setOlderEvents] = useState<TaskEventRecord[]>([]);
  const [eventsLoadingOlder, setEventsLoadingOlder] = useState(false);
  const [eventPaging, setEventPaging] = useState<{
    nextOffset: number | null;
    truncated: boolean;
  }>({ nextOffset: null, truncated: false });
  const traceRequest = useRef(0);
  const eventsRequest = useRef(0);
  const hasOlderLoadedRef = useRef(false);
  const detailRef = useRef<HTMLElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const [cancelTarget, setCancelTarget] = useState<TaskBoardItem | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{ id: string; summary: string } | null>(null);
  const tabsId = useId();
  const createPanelRef = useModalFocus<HTMLFormElement>(createOpen, closeCreate);

  useEffect(() => {
    // Invalidate any in-flight page request for the previous task and drop
    // every page loaded for the previous task. Same-task refreshes keep them.
    traceRequest.current += 1;
    eventsRequest.current += 1;
    hasOlderLoadedRef.current = false;
    setTrace(null);
    setTraceLoading(false);
    setTraceLoadingOlder(false);
    setOlderEvents([]);
    setEventsLoadingOlder(false);
    setEventPaging({ nextOffset: null, truncated: false });
    setError(null);
  }, [selectedTaskId]);

  // The trace read model is expensive; only fetch it for tabs that display it.
  useEffect(() => {
    if (!selectedTaskId) return;
    if (detailTab !== "trace" && detailTab !== "shots") return;
    const request = ++traceRequest.current;
    let active = true;
    setTraceLoading(true);
    setTraceLoadingOlder(false);
    void api
      .taskTrace(selectedTaskId, { limit: TRACE_PAGE_SIZE })
      .then((next) => {
        if (active && request === traceRequest.current) {
          // 同一任务实时刷新时保留已加载的更早页，只把新首页合并去重进去。
          setTrace((current) =>
            current && current.taskId === next.taskId ? mergeTracePages(current, next) : next,
          );
          setTraceLoading(false);
        }
      })
      .catch((cause: unknown) => {
        if (active && request === traceRequest.current) {
          setError(errorMessage(cause, "加载执行轨迹失败，请稍后重试。"));
          setTraceLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [selectedTaskId, detailTab, revision]);

  useEffect(() => {
    setDetailTab("overview");
  }, [selectedTaskId]);

  useEffect(() => {
    const projectId = selectedProject?.project.id;
    if (!createOpen || !projectId) return;
    let active = true;
    void api
      .inbox(projectId)
      .then((result) => {
        if (active) setInboxFiles(result.items);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, "加载可附加文件失败"));
      });
    return () => {
      active = false;
    };
  }, [createOpen, selectedProject?.project.id]);

  const primaryBinding =
    selectedProject?.bindings.find((item) => item.binding.isPrimary) ??
    selectedProject?.bindings[0];
  const selectedVmId = selectedProject?.bindings.some((item) => item.vm.id === vmId)
    ? vmId
    : (primaryBinding?.vm.id ?? "");
  const selectedConversationId = selectedProject?.conversations.some(
    (item) => item.id === conversationId,
  )
    ? conversationId
    : (selectedProject?.conversations[0]?.id ?? "");

  const query = search.trim().toLocaleLowerCase();
  const scopedTasks = useMemo(() => {
    return (board?.tasks ?? []).filter(
      (task) =>
        (!projectFilter || task.projectId === projectFilter) &&
        (!vmFilter || task.vmId === vmFilter) &&
        (!workerFilter || task.assignedWorkerId === workerFilter) &&
        (!query || task.objective.toLocaleLowerCase().includes(query)),
    );
  }, [board, projectFilter, vmFilter, workerFilter, query]);

  const tasks = useMemo(
    () => scopedTasks.filter((task) => taskInScope(task.status, scope)),
    [scopedTasks, scope],
  );

  const counts = useMemo(() => {
    const next: Record<TaskScope, number> = {
      all: scopedTasks.length,
      active: 0,
      approval: 0,
      queued: 0,
      done: 0,
      failed: 0,
    };
    for (const task of scopedTasks) {
      for (const key of TASK_SCOPE_KEYS) {
        if (taskInScope(task.status, key)) next[key] += 1;
      }
    }
    return next;
  }, [scopedTasks]);

  const projects = useMemo(
    () => new Map(board?.projects.map((project) => [project.id, project]) ?? []),
    [board],
  );
  const vms = useMemo(() => new Map(board?.vms.map((vm) => [vm.id, vm]) ?? []), [board]);
  const workerLabels = useMemo(() => {
    const sorted = [...(board?.workers ?? [])].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
    const labels = new Map<string, string>();
    sorted.forEach((worker, index) => {
      labels.set(worker.id, "Worker-" + String(index + 1).padStart(2, "0"));
    });
    return labels;
  }, [board]);

  async function run<T>(action: () => Promise<T>, successMessage?: string): Promise<T | null> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      await onChanged();
      if (successMessage) toast.success(successMessage);
      return result;
    } catch (cause) {
      setError(errorMessage(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function uploadTaskAttachments(event: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (!selectedProject || files.length === 0) return;
    if (files.length + attachmentIds.length > 8) {
      setError("每个任务最多附加 8 个文件");
      return;
    }
    const uploaded = await run(async () => {
      const result: InboxFileRecord[] = [];
      for (const file of files) {
        result.push(await api.uploadInboxFile(file, selectedProject.project.id));
      }
      return result;
    }, "文件已上传并附加到任务");
    if (uploaded) {
      setInboxFiles((current) => [...uploaded, ...current]);
      setAttachmentIds((current) => [...current, ...uploaded.map((file) => file.id)]);
    }
  }

  async function createTask(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!selectedProject || !selectedVmId || !objective.trim()) return;
    const result = await run(() =>
      api.createTask(
        {
          projectId: selectedProject.project.id,
          vmId: selectedVmId,
          ...(selectedConversationId ? { originConversationId: selectedConversationId } : {}),
          objective,
          priority,
          ...(dependencyId ? { dependsOn: [dependencyId] } : {}),
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        },
        crypto.randomUUID(),
      ),
    );
    if (result) {
      setObjective("");
      setDependencyId("");
      setAttachmentIds([]);
      setCreateOpen(false);
      toast.success("任务已创建并入队");
      onSelectTask(result.task.id);
    }
  }

  async function confirmCancel(): Promise<void> {
    if (!cancelTarget) return;
    const result = await run(() => api.cancelTask(cancelTarget.id, "用户从看板取消"), "任务已取消");
    if (result) setCancelTarget(null);
  }

  async function confirmReject(): Promise<void> {
    if (!rejectTarget) return;
    const result = await run(
      () => api.rejectApproval(rejectTarget.id, "界面拒绝"),
      "已拒绝这次操作",
    );
    if (result) setRejectTarget(null);
  }

  function jumpToProject(projectId: string): void {
    // 任务页与项目页共用 WorkManager；切到项目视图并等详情到位后由它定位。
    onOpenProject(projectId);
  }

  function scrollDetailToTop(): void {
    requestAnimationFrame(() => {
      if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
    });
  }

  function selectTaskAndFocus(taskId: string): void {
    onSelectTask(taskId);
    if (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 1120px)").matches
    ) {
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: "start" }));
    }
  }

  const detail = taskDetail?.task.id === selectedTaskId ? taskDetail : null;
  const mergedEvents = mergeRecords(olderEvents, detail?.events ?? []);
  const traceHasOlder =
    trace !== null &&
    (trace as Partial<TaskTraceView>).truncated === true &&
    typeof trace.nextOffset === "number";

  // 同一个任务实时刷新时保留已加载的更早事件；只有还没翻过页时才跟随新首页更新游标。
  useEffect(() => {
    setEventPaging((current) => {
      if (hasOlderLoadedRef.current) return current;
      return {
        nextOffset:
          detail && typeof detail.eventsNextOffset === "number" ? detail.eventsNextOffset : null,
        truncated: detail?.eventsTruncated === true,
      };
    });
  }, [detail]);

  useEffect(() => {
    const status = detail?.task.status;
    if (!selectedTaskId || (status !== "waiting_approval" && status !== "waiting_human")) {
      setPendingApproval(null);
      setPendingVerification(null);
      return;
    }
    let active = true;
    void Promise.all([api.approvals(selectedTaskId), api.humanVerifications(selectedTaskId)])
      .then(([approvals, verifications]) => {
        if (!active) return;
        setPendingApproval(approvals.find((item) => item.status === "pending") ?? null);
        setPendingVerification(verifications.find((item) => item.status === "pending") ?? null);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selectedTaskId, detail?.task.status, revision]);

  async function loadOlderTrace(): Promise<void> {
    if (!selectedTaskId || !trace || traceLoadingOlder) return;
    const offset = trace.nextOffset;
    if (typeof offset !== "number") return;
    const taskId = selectedTaskId;
    const request = ++traceRequest.current;
    setTraceLoadingOlder(true);
    try {
      const older = await api.taskTrace(taskId, { limit: TRACE_PAGE_SIZE, offset });
      if (request !== traceRequest.current) return;
      setTrace((current) => (current ? mergeTracePages(older, current) : older));
      scrollDetailToTop();
    } catch (cause) {
      if (request === traceRequest.current) {
        setError(errorMessage(cause, "加载更早的轨迹失败，请稍后重试。"));
      }
    } finally {
      if (request === traceRequest.current) setTraceLoadingOlder(false);
    }
  }

  async function loadOlderEvents(): Promise<void> {
    if (!detail || eventsLoadingOlder || !eventPaging.truncated) return;
    const offset = eventPaging.nextOffset;
    if (offset === null) return;
    const request = ++eventsRequest.current;
    setEventsLoadingOlder(true);
    try {
      const page = await api.taskDetail(detail.task.id, {
        eventLimit: EVENT_PAGE_SIZE,
        eventOffset: offset,
      });
      if (request !== eventsRequest.current) return;
      hasOlderLoadedRef.current = true;
      setOlderEvents((current) => mergeRecords(page.events, current));
      setEventPaging({
        nextOffset: typeof page.eventsNextOffset === "number" ? page.eventsNextOffset : null,
        truncated: page.eventsTruncated === true,
      });
      scrollDetailToTop();
    } catch (cause) {
      if (request === eventsRequest.current) {
        setError(errorMessage(cause, "加载更早的事件失败，请稍后重试。"));
      }
    } finally {
      if (request === eventsRequest.current) setEventsLoadingOlder(false);
    }
  }

  const hasTasks = (board?.tasks.length ?? 0) > 0;
  const resources = board?.resources ?? null;
  const canCreate = Boolean(selectedProject && selectedProject.project.archivedAt === null);
  const filtersActive = Boolean(
    projectFilter || vmFilter || workerFilter || query || scope !== "all",
  );
  const detailActionError = error && !createOpen && !cancelTarget && !rejectTarget ? error : null;

  function resetFilters(): void {
    setProjectFilter("");
    setVmFilter("");
    setWorkerFilter("");
    setSearch("");
    setScope("all");
  }

  function closeCreate(): void {
    setCreateOpen(false);
    setAttachmentIds([]);
    setError(null);
  }

  function openCreateTask(): void {
    if (!canCreate) return;
    setError(null);
    setCreateOpen(true);
  }

  function changeCreateProject(projectId: string): void {
    if (!projectId || projectId === selectedProject?.project.id) return;
    setVmId("");
    setConversationId("");
    setDependencyId("");
    setAttachmentIds([]);
    onSelectProject(projectId);
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = DETAIL_TABS.findIndex((tab) => tab.id === detailTab);
    const lastIndex = DETAIL_TABS.length - 1;
    let nextIndex = currentIndex;
    if (event.key === "ArrowLeft") {
      nextIndex = currentIndex <= 0 ? lastIndex : currentIndex - 1;
    } else if (event.key === "ArrowRight") {
      nextIndex = currentIndex >= lastIndex ? 0 : currentIndex + 1;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else {
      nextIndex = lastIndex;
    }
    const nextTab = DETAIL_TABS[nextIndex];
    if (!nextTab) return;
    setDetailTab(nextTab.id);
    requestAnimationFrame(() => document.getElementById(tabsId + "-tab-" + nextTab.id)?.focus());
  }

  function showScreenshots(): void {
    setDetailTab("shots");
    requestAnimationFrame(() => document.getElementById(tabsId + "-tab-shots")?.focus());
  }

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
          <button
            type="button"
            className="primary"
            disabled={!canCreate || busy}
            title={canCreate ? undefined : "先选择一个未归档且已绑定虚拟机的项目"}
            onClick={openCreateTask}
          >
            <Plus aria-hidden="true" />
            新建任务
          </button>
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
              title="还没有任务"
              description={
                canCreate
                  ? "从主会话描述目标，或点击右上角「新建任务」为项目创建第一个任务。"
                  : "先在项目页创建项目并绑定虚拟机，再回到这里新建任务。"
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
                            : "未分配"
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
                    onProject={() => jumpToProject(detail.task.projectId)}
                    onOpenVmConsole={() => onOpenVmConsole?.(detail.task.vmId)}
                    onOpenWorker={() => {
                      const workerId = detail.task.assignedWorkerId;
                      if (workerId) onOpenWorker?.(detail.task.projectId, workerId);
                    }}
                    onOpenConversation={() =>
                      onOpenConversation(detail.task.projectId, detail.task.originConversationId)
                    }
                    onSelectTask={selectTaskAndFocus}
                    onApprove={(approvalId) => {
                      void run(() => api.approveApproval(approvalId, "界面批准"), "已批准这次操作");
                    }}
                    onReject={(approvalId, summary) => {
                      setError(null);
                      setRejectTarget({ id: approvalId, summary });
                    }}
                    onResolveHuman={(verificationId) => {
                      void run(
                        () => api.resolveHumanVerification(verificationId, "界面确认人工处理完成"),
                        "已确认人工处理完成，任务恢复执行",
                      );
                    }}
                    onShowScreenshots={showScreenshots}
                    onAction={run}
                  />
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
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCreate();
          }}
        >
          <form
            className="dlg task-create-dlg"
            role="dialog"
            aria-modal="true"
            aria-labelledby="task-create-title"
            ref={createPanelRef}
            onSubmit={(event) => void createTask(event)}
          >
            <div className="dlg-head">
              <h2 id="task-create-title">新建任务</h2>
              <p>任务会进入所选虚拟机的串行队列，同一虚拟机上的任务按优先级执行。</p>
            </div>
            <div className="dlg-body">
              {error ? <ErrorState message={error} /> : null}
              <label className="field">
                <span>项目</span>
                <Select
                  value={selectedProject?.project.id ?? ""}
                  onChange={(event) => changeCreateProject(event.target.value)}
                  required
                >
                  {!selectedProject ? <option value="">选择项目</option> : null}
                  {(board?.projects ?? [])
                    .filter((project) => project.archivedAt === null)
                    .map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                </Select>
              </label>
              <div className="cols-2">
                <label className="field">
                  <span>目标虚拟机</span>
                  <Select
                    value={selectedVmId}
                    onChange={(event) => setVmId(event.target.value)}
                    required
                  >
                    {(selectedProject?.bindings ?? []).map((item) => (
                      <option key={item.vm.id} value={item.vm.id}>
                        {item.vm.name} · {VM_POWER_STATE_LABELS[item.vm.powerState]}
                      </option>
                    ))}
                  </Select>
                </label>
                <label className="field">
                  <span>来源会话</span>
                  <Select
                    value={selectedConversationId}
                    onChange={(event) => setConversationId(event.target.value)}
                  >
                    <option value="">自动使用项目会话</option>
                    {(selectedProject?.conversations ?? []).map((conversation) => (
                      <option key={conversation.id} value={conversation.id}>
                        {conversation.title}
                      </option>
                    ))}
                  </Select>
                </label>
              </div>
              {selectedProject && selectedProject.bindings.length === 0 ? (
                <p className="field-help">这个项目还没有绑定虚拟机，请先在项目设置中绑定。</p>
              ) : null}
              <label className="field">
                <span>任务目标</span>
                <textarea
                  value={objective}
                  required
                  maxLength={4000}
                  placeholder="描述希望 Worker 在受控 Linux 桌面中完成的任务"
                  onChange={(event) => setObjective(event.target.value)}
                />
              </label>
              <div className="field">
                <span>任务附件（最多 8 个）</span>
                <input
                  type="file"
                  multiple
                  disabled={busy || attachmentIds.length >= 8}
                  onChange={(event) => void uploadTaskAttachments(event)}
                />
                {inboxFiles.length > 0 ? (
                  <div className="task-attachment-options">
                    {inboxFiles.map((file) => {
                      const checked = attachmentIds.includes(file.id);
                      return (
                        <label key={file.id}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy || (!checked && attachmentIds.length >= 8)}
                            onChange={() =>
                              setAttachmentIds((current) =>
                                checked
                                  ? current.filter((id) => id !== file.id)
                                  : [...current, file.id],
                              )
                            }
                          />
                          <span>{file.originalName}</span>
                          <small>{formatBytes(file.sizeBytes)}</small>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <p className="field-help">可从项目文件投递区上传，或在这里直接选择本地文件。</p>
                )}
                <p className="field-help">
                  已选择 {attachmentIds.length} 个；文件只会在任务认领后传入该任务的 Guest
                  输入目录。
                </p>
              </div>
              <div className="cols-2">
                <label className="field">
                  <span>优先级（-100～100）</span>
                  <input
                    type="number"
                    min={-100}
                    max={100}
                    value={priority}
                    onChange={(event) => setPriority(Number(event.target.value))}
                  />
                </label>
                <label className="field">
                  <span>依赖任务（可选）</span>
                  <Select
                    value={dependencyId}
                    onChange={(event) => setDependencyId(event.target.value)}
                  >
                    <option value="">无依赖</option>
                    {(board?.tasks ?? [])
                      .filter((task) => task.projectId === selectedProject?.project.id)
                      .map((task) => (
                        <option key={task.id} value={task.id}>
                          {task.objective.slice(0, 48)} · {TASK_STATUS_LABELS[task.status]}
                        </option>
                      ))}
                  </Select>
                </label>
              </div>
              <p className="field-help">
                停止虚拟机上的任务会进入「等待虚拟机」；资源预算不足时进入「等待资源」；
                依赖未完成时保持「已创建」。任务仍由服务端队列和 Worker 认领执行。
              </p>
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" onClick={closeCreate}>
                取消
              </button>
              <button
                type="submit"
                className="primary"
                disabled={busy || !canCreate || !selectedVmId || !objective.trim()}
              >
                创建并入队
              </button>
            </div>
          </form>
        </div>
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

      <ConfirmDialog
        open={rejectTarget !== null}
        title="拒绝这次操作？"
        description="拒绝后 Worker 会停止这次操作。"
        confirmLabel="拒绝操作"
        cancelLabel="再想想"
        danger
        busy={busy}
        onCancel={() => {
          setRejectTarget(null);
          setError(null);
        }}
        onConfirm={() => void confirmReject()}
      >
        {rejectTarget ? <p className="tasks-confirm-target">{rejectTarget.summary}</p> : null}
        {error ? <ErrorState message={error} /> : null}
      </ConfirmDialog>
    </Page>
  );
}

function TaskRow({
  task,
  projectName,
  vmName,
  workerName,
  selected,
  onSelect,
}: {
  task: TaskBoardItem;
  projectName: string;
  vmName: string;
  workerName: string;
  selected: boolean;
  onSelect(): void;
}): React.JSX.Element {
  return (
    <tr className={selected ? "selected" : undefined} onClick={onSelect}>
      <td>
        <TaskStatusPill status={task.status} />
      </td>
      <td>
        <button
          type="button"
          className="task-title"
          aria-current={selected ? "true" : undefined}
          title={task.objective}
          onClick={(event) => {
            event.stopPropagation();
            onSelect();
          }}
        >
          {task.objective}
        </button>
        <div className="t-meta task-hint">{taskHint(task)}</div>
      </td>
      <td>
        <div className="t-main">{projectName}</div>
        <div className="t-meta">
          {vmName} · {task.vmOsFamily === "windows" ? "Windows" : "Linux"}
        </div>
      </td>
      <td>{workerName}</td>
      <td className="t-time" title={formatDate(task.updatedAt)}>
        {formatRelativeTime(task.updatedAt)}
      </td>
    </tr>
  );
}

function OverviewTab({
  detail,
  trace,
  traceLoading,
  projectName,
  vmName,
  workerName,
  hasWorker,
  busy,
  pendingApproval,
  pendingVerification,
  onProject,
  onOpenVmConsole,
  onOpenWorker,
  onOpenConversation,
  onSelectTask,
  onApprove,
  onReject,
  onResolveHuman,
  onShowScreenshots,
  onAction,
}: {
  detail: TaskDetail;
  trace: TaskTraceView | null;
  traceLoading: boolean;
  projectName: string;
  vmName: string;
  workerName: string;
  hasWorker: boolean;
  busy: boolean;
  pendingApproval: CuaApprovalRecord | null;
  pendingVerification: HumanVerificationRecord | null;
  onProject(): void;
  onOpenVmConsole(): void;
  onOpenWorker(): void;
  onOpenConversation(): void;
  onSelectTask(taskId: string): void;
  onApprove(approvalId: string): void;
  onReject(approvalId: string, summary: string): void;
  onResolveHuman(verificationId: string): void;
  onShowScreenshots(): void;
  onAction: RunAction;
}): React.JSX.Element {
  const task = detail.task;
  const approval =
    pendingApproval ?? trace?.approvals.find((item) => item.status === "pending") ?? null;
  const verification =
    pendingVerification ??
    trace?.humanVerifications.find((item) => item.status === "pending") ??
    null;
  const execution = trace?.execution ?? null;

  return (
    <>
      {approval ? (
        <div className="approve">
          <strong>Worker 请求执行敏感操作</strong>
          <p>{approval.contextSummary}</p>
          <div className="flex wrap">
            <span className="pill warn">{ACTION_TYPE_LABELS[approval.actionType]}</span>
            <span className="spacer" />
            <button
              type="button"
              className="primary sm"
              disabled={busy}
              onClick={() => onApprove(approval.id)}
            >
              批准
            </button>
            <button
              type="button"
              className="danger sm"
              disabled={busy}
              onClick={() => onReject(approval.id, approval.contextSummary)}
            >
              拒绝
            </button>
            <button type="button" className="ghost sm" onClick={onShowScreenshots}>
              查看截图
            </button>
          </div>
          <span className="xs muted">有效期至 {formatDate(approval.expiresAt)}</span>
        </div>
      ) : null}

      {task.status === "waiting_approval" && !approval ? (
        traceLoading ? (
          <LoadingState label="正在读取审批请求…" />
        ) : (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Clock />
            </span>
            <div>
              <strong>等待审批</strong>
              <p>审批请求正在同步，稍后会自动刷新。</p>
            </div>
          </div>
        )
      ) : null}

      {task.status === "waiting_human" ? (
        verification ? (
          <div className="approve">
            <strong>需要你完成人工步骤</strong>
            <p>{verification.reason}</p>
            <a
              href={screenshotUrl(task.id, verification.screenshotId)}
              target="_blank"
              rel="noreferrer"
              title="打开验证截图"
            >
              <img
                className="verify-shot"
                src={screenshotUrl(task.id, verification.screenshotId)}
                alt="等待人工处理的虚拟机截图"
              />
            </a>
            <p className="small muted">
              二维码请用手机扫描截图；需要输入验证码或操作桌面时，请先打开实时控制台并「人工接管」。
            </p>
            <div className="flex wrap">
              <button type="button" className="secondary sm" onClick={onOpenVmConsole}>
                打开实时控制台
              </button>
              <button
                type="button"
                className="primary sm"
                disabled={busy}
                onClick={() => onResolveHuman(verification.id)}
              >
                人工已处理，恢复任务
              </button>
            </div>
          </div>
        ) : traceLoading ? (
          <LoadingState label="正在读取人工处理请求…" />
        ) : (
          <div className="callout warn">
            <span className="c-ic" aria-hidden="true">
              <Clock />
            </span>
            <div>
              <strong>等待人工处理</strong>
              <p>请求详情正在同步，可以先打开实时控制台完成人工步骤。</p>
            </div>
            <button type="button" className="secondary sm" onClick={onOpenVmConsole}>
              打开控制台
            </button>
          </div>
        )
      ) : null}

      {task.latestSummary ? <p className="tasks-summary">{task.latestSummary}</p> : null}

      {task.errorMessage && task.status !== "waiting_human" ? (
        <div className="callout bad">
          <span className="c-ic" aria-hidden="true">
            <AlertTriangle />
          </span>
          <div>
            <strong>任务没有完成</strong>
            <p>{task.errorMessage}</p>
          </div>
        </div>
      ) : null}

      <dl className="kv">
        <dt>目标</dt>
        <dd>{task.objective}</dd>
        <dt>项目</dt>
        <dd>
          <button type="button" className="link-button" onClick={onProject}>
            {projectName}
          </button>
        </dd>
        <dt>虚拟机</dt>
        <dd>
          {vmName} ·{" "}
          <button type="button" className="link-button" onClick={onOpenVmConsole}>
            打开实时控制台
          </button>
        </dd>
        <dt>Worker</dt>
        <dd>
          {hasWorker ? (
            <>
              {workerName} ·{" "}
              <button type="button" className="link-button" onClick={onOpenWorker}>
                打开 Worker 会话
              </button>
            </>
          ) : (
            "等待认领"
          )}
        </dd>
        <dt>来源会话</dt>
        <dd>
          <button type="button" className="link-button" onClick={onOpenConversation}>
            打开项目会话
          </button>
        </dd>
        <dt>创建 / 更新</dt>
        <dd>
          {formatDate(task.createdAt)} / {formatDate(task.updatedAt)}
        </dd>
        <dt>开始 / 结束</dt>
        <dd>
          {task.startedAt ? formatDate(task.startedAt) : "—"} /{" "}
          {task.completedAt ? formatDate(task.completedAt) : "—"}
        </dd>
        <dt>优先级</dt>
        <dd>
          <PriorityEditor
            key={task.id + ":" + task.priority}
            task={task}
            busy={busy}
            onAction={onAction}
          />
        </dd>
        <dt>尝试次数</dt>
        <dd>
          {task.attemptCount} 次
          {task.queuePosition ? " · 队列第 " + task.queuePosition + " 位" : ""}
        </dd>
        {execution ? (
          <>
            <dt>执行步数</dt>
            <dd>
              {execution.stepCount} 步 · {execution.actionCount} 个动作
            </dd>
          </>
        ) : null}
      </dl>

      {detail.dependencies.length > 0 ? (
        <section className="tasks-subsection">
          <h3>依赖任务</h3>
          <ul className="tasks-dep-list">
            {detail.dependencies.map((dependency) => (
              <li key={dependency.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => onSelectTask(dependency.id)}
                >
                  {dependency.objective}
                </button>
                <TaskStatusPill status={dependency.status} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {task.result !== null ? (
        <section className="tasks-subsection">
          <h3>任务结果</h3>
          <pre className="tasks-json">{JSON.stringify(task.result, null, 2) ?? "—"}</pre>
        </section>
      ) : null}
    </>
  );
}

function TraceTab({
  trace,
  traceLoading,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  trace: TaskTraceView | null;
  traceLoading: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder(): void;
}): React.JSX.Element {
  if (!trace) {
    return traceLoading ? (
      <LoadingState label="正在读取执行轨迹…" />
    ) : (
      <EmptyState
        title="还没有执行轨迹"
        description="任务被 Worker 认领后，执行动作会记录在这里。"
      />
    );
  }

  const execution = trace.execution;

  return (
    <>
      {hasOlder ? (
        <div className="tasks-pager">
          <button
            type="button"
            className="secondary sm"
            disabled={loadingOlder}
            aria-busy={loadingOlder}
            onClick={onLoadOlder}
          >
            {loadingOlder ? "正在加载更早的记录…" : "加载更早"}
          </button>
          <span className="xs muted">更早的记录会显示在列表顶部</span>
        </div>
      ) : null}

      {execution ? (
        <dl className="kv">
          <dt>执行窗口</dt>
          <dd>
            {formatDate(execution.startedAt)} → {formatDate(execution.deadlineAt)}
          </dd>
          <dt>步数 / 动作</dt>
          <dd>
            {execution.stepCount} / {execution.actionCount}
          </dd>
          <dt>无进展 / 重复</dt>
          <dd>
            {execution.noProgressStreak} / {execution.duplicateStreak}
          </dd>
          <dt>完成验证</dt>
          <dd>
            {execution.completionAttempts} 次尝试 ·{" "}
            {execution.outcome ? EXECUTION_OUTCOME_LABELS[execution.outcome] : "进行中"}
          </dd>
        </dl>
      ) : null}

      <section className="tasks-subsection">
        <h3>执行动作</h3>
        {trace.actions.length > 0 ? (
          <ol className="tl">
            {trace.actions.map((action) => {
              const stateClass = actionTimelineState(action.status);
              return (
                <li key={action.id} className={stateClass}>
                  <span className="t-dot" aria-hidden="true">
                    {action.status === "executed" ? (
                      <Check />
                    ) : action.status === "pending_approval" ? (
                      <Clock />
                    ) : (
                      <X />
                    )}
                  </span>
                  <div className="t-body">
                    <strong>{ACTION_TYPE_LABELS[action.type]}</strong>
                    <span>
                      {ACTION_STATUS_LABELS[action.status]}
                      {action.errorMessage ? " · " + action.errorMessage : ""}
                    </span>
                  </div>
                  <span className="t-time">{formatFeedTime(action.createdAt)}</span>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="muted small">还没有执行动作。</p>
        )}
      </section>

      {trace.approvals.length > 0 ? (
        <section className="tasks-subsection">
          <h3>审批记录</h3>
          <ul className="tasks-history">
            {trace.approvals.map((approval) => (
              <li key={approval.id}>
                <div>
                  <strong>{ACTION_TYPE_LABELS[approval.actionType]}</strong>
                  <span className="muted small">{approval.contextSummary}</span>
                  <span className="xs muted">{formatDate(approval.requestedAt)}</span>
                </div>
                <span className={pillClass(APPROVAL_TONES[approval.status])}>
                  {APPROVAL_STATUS_LABELS[approval.status]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {trace.humanVerifications.length > 0 ? (
        <section className="tasks-subsection">
          <h3>人工处理记录</h3>
          <ul className="tasks-history">
            {trace.humanVerifications.map((verification) => (
              <li key={verification.id}>
                <div>
                  <strong>人工处理</strong>
                  <span className="muted small">{verification.reason}</span>
                  <span className="xs muted">{formatDate(verification.requestedAt)}</span>
                </div>
                <span className={verification.status === "pending" ? "pill warn" : "pill"}>
                  {HUMAN_VERIFICATION_STATUS_LABELS[verification.status]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function ScreenshotsTab({
  taskId,
  trace,
  traceLoading,
}: {
  taskId: string;
  trace: TaskTraceView | null;
  traceLoading: boolean;
}): React.JSX.Element {
  if (!trace) {
    return traceLoading ? (
      <LoadingState label="正在读取截图…" />
    ) : (
      <EmptyState
        title="还没有截图"
        description="Worker 开始观察桌面后，截图会出现在这里。"
        icon={<ImageIcon aria-hidden="true" />}
      />
    );
  }

  if (trace.screenshots.length === 0) {
    return (
      <EmptyState
        title="还没有截图"
        description="Worker 开始观察桌面后，截图会出现在这里。"
        icon={<ImageIcon aria-hidden="true" />}
      />
    );
  }

  return (
    <>
      <div className="shots">
        {trace.screenshots
          .slice()
          .reverse()
          .map((shot) => (
            <a
              key={shot.id}
              className="shot"
              href={screenshotUrl(taskId, shot.id)}
              target="_blank"
              rel="noreferrer"
              title={
                SCREENSHOT_KIND_LABELS[shot.kind] +
                " · " +
                shot.width +
                "×" +
                shot.height +
                " · " +
                formatDate(shot.capturedAt)
              }
            >
              <img
                src={screenshotUrl(taskId, shot.id)}
                alt={SCREENSHOT_KIND_LABELS[shot.kind] + "截图"}
                loading="lazy"
              />
              <span>
                <b>{SCREENSHOT_KIND_LABELS[shot.kind]}</b>
                {formatFeedTime(shot.capturedAt)}
              </span>
            </a>
          ))}
      </div>
      <p className="xs muted">共 {trace.screenshots.length} 张截图，点击可在新窗口查看原图。</p>
    </>
  );
}

function ArtifactsTab({
  detail,
  busy,
  onAction,
}: {
  detail: TaskDetail;
  busy: boolean;
  onAction: RunAction;
}): React.JSX.Element {
  const attachments = detail.attachments ?? [];
  return (
    <>
      {attachments.length > 0 ? (
        <section aria-labelledby="task-attachments-title">
          <h3 id="task-attachments-title">输入附件</h3>
          <ul className="tasks-files">
            {attachments.map((file) => (
              <li key={file.inboxFileId}>
                <div className="f-main">
                  <strong>{file.name}</strong>
                  <code className="inline">{file.guestPath ?? "等待任务认领后传入 Guest"}</code>
                  <span className="xs muted">
                    {formatBytes(file.sizeBytes)} · SHA-256 {file.sha256.slice(0, 12)}…
                  </span>
                </div>
                <span className={file.guestPath ? "pill ok" : "pill"}>
                  {file.guestPath ? "已传入 Guest" : "待传输"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section aria-labelledby="task-artifacts-title">
        <h3 id="task-artifacts-title">回传产物</h3>
        {detail.artifacts.length === 0 ? (
          <EmptyState
            title="还没有产物"
            description="Worker 声明产物并通过 Guest 与宿主双重校验后，可在这里下载。"
            icon={<FileText aria-hidden="true" />}
          />
        ) : (
          <ul className="tasks-files">
            {detail.artifacts.map((artifact) => (
              <li key={artifact.id}>
                <div className="f-main">
                  <strong>{artifact.name}</strong>
                  <code className="inline">{artifact.relativePath}</code>
                  <span className="xs muted">
                    {formatBytes(artifact.sizeBytes)} · SHA-256 {artifact.sha256.slice(0, 12)}…
                  </span>
                </div>
                <div className="f-ctl">
                  <span className={artifact.verifiedAt ? "pill ok" : "pill"}>
                    {artifact.verifiedAt ? "已校验" : "待校验"}
                  </span>
                  <a
                    className="secondary sm"
                    href={`/api/v1/tasks/${encodeURIComponent(detail.task.id)}/artifacts/${encodeURIComponent(artifact.id)}/content`}
                    download={artifact.name}
                  >
                    下载
                  </a>
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={busy}
                    onClick={() =>
                      void onAction(
                        () => api.verifyTaskArtifact(detail.task.id, artifact.id),
                        "产物校验完成",
                      )
                    }
                  >
                    {artifact.verifiedAt ? "重新校验" : "校验产物"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function EventsTab({
  events,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  events: TaskEventRecord[];
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder(): void;
}): React.JSX.Element {
  if (events.length === 0) {
    return <EmptyState title="还没有事件" description="任务状态变化会记录在这里。" />;
  }

  return (
    <>
      {hasOlder ? (
        <div className="tasks-pager">
          <button
            type="button"
            className="secondary sm"
            disabled={loadingOlder}
            aria-busy={loadingOlder}
            onClick={onLoadOlder}
          >
            {loadingOlder ? "正在加载更早的事件…" : "加载更早"}
          </button>
          <span className="xs muted">更早的记录会显示在列表顶部</span>
        </div>
      ) : null}

      <ul className="tasks-feed">
        {events.map((event) => {
          const description = describeTaskEvent(event);
          return (
            <li key={event.id}>
              <span className="f-time" title={formatDate(event.createdAt)}>
                {formatFeedTime(event.createdAt)}
              </span>
              <span className="f-text">
                <strong>{TASK_EVENT_LABELS[event.type] ?? "任务事件"}</strong>
                {description ? <span>{description}</span> : null}
              </span>
              <span className="pill">{taskEventCategory(event.type)}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function PriorityEditor({
  task,
  busy,
  onAction,
}: {
  task: TaskBoardItem;
  busy: boolean;
  onAction: RunAction;
}): React.JSX.Element {
  const [value, setValue] = useState(task.priority);
  const editable = ["created", "waiting_resources", "waiting_vm", "queued", "blocked"].includes(
    task.status,
  );
  if (!editable) {
    return <span className="muted small">{task.priority}（仅排队时可调整）</span>;
  }
  return (
    <span className="priority-editor">
      <label>
        <span className="sr-only">任务优先级</span>
        <input
          type="number"
          min={-100}
          max={100}
          value={value}
          onChange={(event) => setValue(Number(event.target.value))}
        />
      </label>
      <button
        type="button"
        className="link-button"
        disabled={busy || value === task.priority}
        onClick={() => void onAction(() => api.setTaskPriority(task.id, value), "优先级已更新")}
      >
        保存
      </button>
    </span>
  );
}

function TaskStatusPill({ status }: { status: TaskStatus }): React.JSX.Element {
  return <span className={pillClass(STATUS_TONES[status])}>{TASK_STATUS_LABELS[status]}</span>;
}

function pillClass(tone: string): string {
  return tone ? "pill " + tone : "pill";
}

function isActiveStatus(status: TaskStatus): boolean {
  return (ACTIVE_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

function taskInScope(status: TaskStatus, scope: TaskScope): boolean {
  if (scope === "all") return true;
  return TASK_SCOPE_STATUSES[scope].includes(status);
}

function taskHint(task: TaskBoardItem): string {
  switch (task.status) {
    case "created":
      return task.dependencyIds.length > 0
        ? task.dependencyIds.length + " 个依赖任务未完成"
        : "等待入队";
    case "waiting_resources":
      return "等待宿主资源释放";
    case "waiting_vm":
      return "等待虚拟机启动";
    case "queued":
      return task.queuePosition ? "队列第 " + task.queuePosition + " 位" : "等待 Worker 认领";
    case "running":
      return task.latestSummary ?? "Worker 正在执行";
    case "waiting_approval":
      return "需要你确认后继续";
    case "waiting_human":
      return "等待你在虚拟机中完成人工步骤";
    case "blocked":
      return task.errorMessage ?? "执行受阻，可以重新排队";
    case "completed":
      return task.latestSummary ?? "任务已完成";
    case "failed":
      return task.errorMessage ?? "执行失败，可以重试";
    case "cancelled":
      return "任务已取消";
  }
}

function actionTimelineState(status: CuaActionStatus): string {
  if (status === "executed") return "done";
  if (status === "pending_approval") return "now";
  return "bad";
}

function resourcePressureTone(pressure: ResourcePressure): string {
  if (pressure === "ok") return "ok";
  if (pressure === "warning") return "warn";
  return "bad";
}

function screenshotUrl(taskId: string, screenshotId: string): string {
  return (
    "/api/v1/tasks/" +
    encodeURIComponent(taskId) +
    "/screenshots/" +
    encodeURIComponent(screenshotId)
  );
}

function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return formatDate(value);
  const delta = Date.now() - time;
  if (delta < 45_000) return "刚刚";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return minutes + " 分钟前";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + " 小时前";
  const days = Math.round(hours / 24);
  if (days < 7) return days + " 天前";
  return new Date(value).toLocaleDateString("zh-CN");
}

function formatFeedTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatDate(value);
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

function describeTaskEvent(event: TaskEventRecord): string {
  const payload = event.payload;
  if (!isRecord(payload)) return "";
  if (event.type === "task.status_changed") {
    const from = payload.from;
    const to = payload.to;
    if (isTaskStatus(from) && isTaskStatus(to)) {
      return TASK_STATUS_LABELS[from] + " → " + TASK_STATUS_LABELS[to];
    }
  }
  if (event.type === "task.priority_changed") {
    const from = payload.from;
    const to = payload.to;
    if (typeof from === "number" && typeof to === "number") {
      return "优先级 " + from + " → " + to;
    }
  }
  if (event.type === "task.human_verification_requested") {
    const reason = payload.reason;
    if (typeof reason === "string") return reason;
  }
  return "";
}

function taskEventCategory(type: string): string {
  if (type.includes("approval") || type.includes("human_verification")) return "审批";
  if (type.includes("claim") || type.includes("worker")) return "Worker";
  if (type.includes("artifact")) return "产物";
  return "任务";
}

export function mergeRecords<T extends { id: string | number }>(
  older: readonly T[],
  current: readonly T[],
): T[] {
  // Server pages are oldest-first within a page and older pages come first, so
  // concatenation preserves ascending time order; ids guard against a record
  // that moved between pages while paging.
  const seen = new Set<string | number>();
  const merged: T[] = [];
  for (const record of [...older, ...current]) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    merged.push(record);
  }
  return merged;
}

export function mergeTracePages(older: TaskTraceView, current: TaskTraceView): TaskTraceView {
  return {
    ...current,
    execution: current.execution ?? older.execution,
    actions: mergeRecords(older.actions, current.actions),
    screenshots: mergeRecords(older.screenshots, current.screenshots),
    approvals: mergeRecords(older.approvals, current.approvals),
    humanVerifications: mergeRecords(older.humanVerifications, current.humanVerifications),
    truncated: older.truncated === true,
    nextOffset: typeof older.nextOffset === "number" ? older.nextOffset : null,
  };
}

function errorMessage(error: unknown, fallback = "操作没有完成，请稍后重试。"): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /[\u3400-\u9fff]/.test(message) ? message : fallback;
}
