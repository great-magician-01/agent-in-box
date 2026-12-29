/* eslint-disable react-hooks/set-state-in-effect -- selected server records initialize edit forms */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComputerActionType,
  ConversationRecord,
  CuaPolicyView,
  ProjectBindingView,
  ProjectDetail,
  ProjectView,
  TaskBoardItem,
  TaskStatus,
  VmInstanceRecord,
  WorkerView,
} from "@agent-in-box/protocol";
import {
  AlertTriangle,
  Archive,
  Database,
  FolderOpen,
  FolderPlus,
  Info,
  Link2,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RotateCcw,
  Shield,
  Trash2,
  Unlink,
} from "lucide-react";
import { api } from "./api";
import { FileInboxPanel } from "./FileInboxPanel";
import { formatDate, TASK_STATUS_LABELS, VM_POWER_STATE_LABELS } from "./format";
import { ProjectBackupPanel } from "./ProjectBackupPanel";
import { Select } from "./Select";
import { useModalFocus } from "./useModalFocus";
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
} from "./ui";
import { WorkerPanel } from "./WorkerPanel";

const DEFAULT_LINUX_WORKSPACE = "/home/aib-worker/workspace";
const DEFAULT_WINDOWS_WORKSPACE = "C:\\Users\\aib\\AgentInBox\\workspace";

const POLICY_ACTIONS: ComputerActionType[] = [
  "type_text",
  "keypress",
  "drag",
  "click",
  "move",
  "scroll",
];

const COMPUTER_ACTION_LABELS: Record<ComputerActionType, string> = {
  screenshot: "截图",
  click: "点击",
  move: "移动鼠标",
  scroll: "滚动",
  type_text: "输入文字",
  keypress: "按键",
  drag: "拖动",
  wait: "等待",
};

const OS_LABELS: Record<VmInstanceRecord["osFamily"], string> = {
  linux: "Linux",
  windows: "Windows",
};

const ACTIVITY_LABELS: Record<string, string> = {
  "project.created": "创建项目",
  "project.updated": "更新项目",
  "project.archived": "归档项目",
  "project.restored": "恢复项目",
  "project.vm_bound": "绑定虚拟机",
  "project.vm_binding_updated": "更新虚拟机绑定",
  "project.vm_unbound": "解绑虚拟机",
  "project.conversation_created": "新建会话",
};

function defaultGuestWorkspace(osFamily: VmInstanceRecord["osFamily"]): string {
  return osFamily === "windows" ? DEFAULT_WINDOWS_WORKSPACE : DEFAULT_LINUX_WORKSPACE;
}

function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function activityLabel(type: string): string {
  return ACTIVITY_LABELS[type] ?? "项目活动";
}

function primaryBindingOf(project: ProjectDetail): ProjectBindingView | null {
  return project.bindings.find((item) => item.binding.isPrimary) ?? project.bindings[0] ?? null;
}

function taskTone(status: TaskStatus): string {
  if (status === "completed") return "ok";
  if (status === "failed") return "bad";
  if (status === "waiting_approval" || status === "waiting_human" || status === "blocked") {
    return "warn";
  }
  if (status === "running") return "accent";
  return "";
}

interface ProjectState {
  label: string;
  pill: string;
  dot: string;
}

function projectState(view: ProjectView, tasks: TaskBoardItem[]): ProjectState {
  if (view.project.archivedAt) return { label: "已归档", pill: "warn", dot: "" };
  const related = tasks.filter((task) => task.projectId === view.project.id);
  if (related.some((task) => task.status === "waiting_approval")) {
    return { label: "待审批", pill: "warn", dot: "warn" };
  }
  if (related.some((task) => task.status === "running")) {
    return { label: "执行中", pill: "accent", dot: "run" };
  }
  if (related.some((task) => task.status === "waiting_human" || task.status === "blocked")) {
    return { label: "需处理", pill: "warn", dot: "warn" };
  }
  if (view.activeTaskCount > 0) return { label: "进行中", pill: "", dot: "run" };
  return { label: "空闲", pill: "", dot: "" };
}

export type ProjectTab = "overview" | "sessions" | "tasks" | "files" | "settings";

const PROJECT_TABS: Array<{ id: ProjectTab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "sessions", label: "会话" },
  { id: "tasks", label: "任务" },
  { id: "files", label: "文件" },
  { id: "settings", label: "设置" },
];

interface ProjectManagerProps {
  projects: ProjectView[];
  vms: VmInstanceRecord[];
  tasks: TaskBoardItem[];
  detail: ProjectDetail | null;
  selectedProjectId: string | null;
  selectedTab: ProjectTab;
  loading: boolean;
  updating: boolean;
  error: string | null;
  revision: number;
  onSelect(projectId: string): void;
  onSelectTab(tab: ProjectTab): void;
  onChanged(): Promise<void>;
  onRetry(): void;
  onOpenTask(taskId: string): void;
  onOpenVmConsole?(vmId: string): void;
  onWorkerFocusApplied(): void;
  focusWorkerId?: string | null;
  focusConversationId?: string | null;
  onConversationFocusApplied?(): void;
}

export function ProjectManager({
  projects,
  vms,
  tasks,
  detail,
  selectedProjectId,
  selectedTab,
  loading,
  updating,
  error,
  revision,
  onSelect,
  onSelectTab,
  onChanged,
  onRetry,
  onOpenTask,
  onOpenVmConsole,
  onWorkerFocusApplied,
  focusWorkerId,
  focusConversationId,
  onConversationFocusApplied,
}: ProjectManagerProps): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [workspace, setWorkspace] = useState(DEFAULT_LINUX_WORKSPACE);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editWorkspace, setEditWorkspace] = useState("");
  const [editMcpEnabled, setEditMcpEnabled] = useState(false);
  const [bindVmId, setBindVmId] = useState("");
  const [bindPath, setBindPath] = useState(DEFAULT_LINUX_WORKSPACE);
  const [bindPrimary, setBindPrimary] = useState(false);
  const [conversationDialogOpen, setConversationDialogOpen] = useState(false);
  const [newConversationTitle, setNewConversationTitle] = useState("");
  const [newConversationVmId, setNewConversationVmId] = useState("");
  const [conversationDialogError, setConversationDialogError] = useState<string | null>(null);
  const [conversationBusy, setConversationBusy] = useState(false);
  const [sessionActionError, setSessionActionError] = useState<string | null>(null);
  const [startingConversationId, setStartingConversationId] = useState<string | null>(null);
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [workersProjectId, setWorkersProjectId] = useState<string | null>(null);
  const [loadingWorkers, setLoadingWorkers] = useState(true);
  const [workersError, setWorkersError] = useState<string | null>(null);
  const [workersToken, setWorkersToken] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{
    conversationId: string;
    focusComposer: boolean;
  } | null>(null);
  const [policyView, setPolicyView] = useState<CuaPolicyView | null>(null);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyMaxSteps, setPolicyMaxSteps] = useState("80");
  const [policyMinutes, setPolicyMinutes] = useState("15");
  const [policyApproval, setPolicyApproval] = useState<ComputerActionType[]>([]);
  const [policyHosts, setPolicyHosts] = useState("");
  const [policyRoots, setPolicyRoots] = useState("/home, /tmp, C:\\Users");
  const [projectConfirm, setProjectConfirm] = useState<"archive" | "delete" | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<ProjectBindingView | null>(null);
  const [scrollConversationId, setScrollConversationId] = useState<string | null>(null);
  const loadedProjectId = useRef<string | null>(null);
  const loadedPolicyProjectId = useRef<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const toast = useToast();
  const createDialogRef = useModalFocus<HTMLFormElement>(createOpen, closeCreateDialog);
  const editDialogRef = useModalFocus<HTMLFormElement>(editOpen, closeEditDialog);
  const conversationDialogRef = useModalFocus<HTMLFormElement>(
    conversationDialogOpen,
    closeConversationDialog,
  );

  useEffect(() => {
    if (!detail) {
      loadedProjectId.current = null;
      return;
    }
    // Background task invalidations reload detail; never overwrite a form
    // the operator is currently editing just because the object identity changed.
    if (loadedProjectId.current === detail.project.id) return;
    loadedProjectId.current = detail.project.id;
    setEditName(detail.project.name);
    setEditDescription(detail.project.description);
    setEditWorkspace(detail.project.workspaceConfig.defaultGuestWorkspacePath);
    setEditMcpEnabled(detail.project.agentConfig.mcpEnabled);
  }, [detail]);

  useEffect(() => {
    if (!detail) {
      loadedPolicyProjectId.current = null;
      setPolicyView(null);
      setPolicyLoading(false);
      return;
    }
    if (loadedPolicyProjectId.current === detail.project.id) return;
    loadedPolicyProjectId.current = detail.project.id;
    let active = true;
    setPolicyLoading(true);
    void api
      .projectPolicy(detail.project.id)
      .then((view) => {
        if (!active) return;
        setPolicyView(view);
        setPolicyMaxSteps(String(view.policy.maxSteps));
        setPolicyMinutes(String(Math.round(view.policy.maxDurationMs / 60_000)));
        setPolicyApproval(view.policy.approvalActionTypes);
        setPolicyHosts(view.policy.network.allowedHosts.join(", "));
        setPolicyRoots(view.policy.fileExchange.allowedRoots.join(", "));
      })
      .catch((cause: unknown) => {
        if (active) {
          loadedPolicyProjectId.current = null;
          setErrorMessage(errorMessageOf(cause));
        }
      })
      .finally(() => {
        if (active) setPolicyLoading(false);
      });
    return () => {
      active = false;
    };
  }, [detail]);

  useEffect(() => {
    setErrorMessage(null);
  }, [detail?.project.id]);

  useEffect(() => {
    if (!scrollConversationId || selectedTab !== "sessions") return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById("conversation-" + scrollConversationId);
      if (!element) return;
      element.scrollIntoView({ behavior: "smooth", block: "center" });
      setScrollConversationId(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollConversationId, selectedTab, detail?.conversations.length]);

  const detailProjectId = detail?.project.id ?? null;

  useEffect(() => {
    setWorkers([]);
    setWorkersProjectId(null);
    setLoadingWorkers(true);
    setWorkersError(null);
    setSessionActionError(null);
    setFocusRequest(null);
    setStartingConversationId(null);
    setConversationDialogOpen(false);
    setConversationDialogError(null);
  }, [detailProjectId]);

  // Single owner of the project's Worker roster: WorkerPanel shares this list
  // instead of issuing its own request on every refresh.
  useEffect(() => {
    if (!detailProjectId || selectedTab !== "sessions") return;
    let active = true;
    setLoadingWorkers(true);
    void api
      .workers(detailProjectId)
      .then((items) => {
        if (!active) return;
        setWorkers(items);
        setWorkersProjectId(detailProjectId);
        setWorkersError(null);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setWorkersProjectId(detailProjectId);
        setWorkersError(errorMessageOf(cause));
      })
      .finally(() => {
        if (active) setLoadingWorkers(false);
      });
    return () => {
      active = false;
    };
  }, [detailProjectId, selectedTab, revision, workersToken]);

  const reloadWorkers = useCallback(() => {
    setWorkersToken((value) => value + 1);
  }, []);

  const handleFocusConversationApplied = useCallback(() => {
    setFocusRequest(null);
  }, []);

  // Requests from outside ProjectManager (e.g. TaskBoard) open the conversation
  // directly in the Worker chat below instead of stopping on its list row.
  useEffect(() => {
    if (!focusConversationId || !detail) return;
    if (detail.project.archivedAt == null) {
      onSelectTab("sessions");
      setFocusRequest({ conversationId: focusConversationId, focusComposer: false });
    }
    onConversationFocusApplied?.();
  }, [focusConversationId, detail, onSelectTab, onConversationFocusApplied]);

  async function savePolicy(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail) return;
    const updated = await run(() =>
      api.updateProjectPolicy(detail.project.id, {
        maxSteps: Number(policyMaxSteps),
        maxDurationMs: Number(policyMinutes) * 60_000,
        approvalActionTypes: policyApproval,
        network: {
          allowedHosts: policyHosts
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        },
        fileExchange: {
          allowedRoots: policyRoots
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        },
      }),
    );
    if (updated) setPolicyView(updated);
  }

  function toggleApproval(action: ComputerActionType): void {
    setPolicyApproval((current) =>
      current.includes(action) ? current.filter((value) => value !== action) : [...current, action],
    );
  }

  const availableVms = useMemo(() => {
    const bound = new Set(detail?.bindings.map((item) => item.vm.id) ?? []);
    return vms.filter((vm) => !bound.has(vm.id));
  }, [detail, vms]);
  const selectedBindVm = availableVms.some((vm) => vm.id === bindVmId)
    ? bindVmId
    : (availableVms[0]?.id ?? "");
  const archived = detail?.project.archivedAt != null;
  const primaryBinding = detail ? primaryBindingOf(detail) : null;
  const primaryVmRunning = primaryBinding?.vm.powerState === "running";
  const projectTasks = useMemo(
    () => (detail ? tasks.filter((task) => task.projectId === detail.project.id) : []),
    [tasks, detail],
  );
  const sessionCount = detail?.conversationCount ?? 0;

  function selectBindingVm(nextId: string): void {
    setBindVmId(nextId);
    const vm = vms.find((item) => item.id === nextId);
    setBindPath(defaultGuestWorkspace(vm?.osFamily ?? "linux"));
  }

  // When the first unbound VM is selected automatically, keep the suggested
  // directory in sync with its Guest OS without overwriting a custom path.
  useEffect(() => {
    const vm = vms.find((item) => item.id === selectedBindVm);
    if (!vm) return;
    if (bindPath !== DEFAULT_LINUX_WORKSPACE && bindPath !== DEFAULT_WINDOWS_WORKSPACE) return;
    setBindPath(defaultGuestWorkspace(vm.osFamily));
  }, [selectedBindVm, vms, bindPath]);

  async function run<T>(
    action: () => Promise<T>,
    reportError: (message: string | null) => void = setErrorMessage,
  ): Promise<T | null> {
    if (busy) return null;
    setBusy(true);
    reportError(null);
    try {
      const result = await action();
      await onChanged();
      return result;
    } catch (cause) {
      reportError(errorMessageOf(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createProject(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const created = await run(
      () =>
        api.createProject({
          name,
          description,
          workspaceConfig: { defaultGuestWorkspacePath: workspace },
        }),
      setCreateError,
    );
    if (created) {
      setName("");
      setDescription("");
      setWorkspace(DEFAULT_LINUX_WORKSPACE);
      setCreateOpen(false);
      setCreateError(null);
      onSelectTab("overview");
      onSelect(created.project.id);
      toast.success("项目已创建");
    }
  }

  async function saveProject(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail) return;
    const updated = await run(
      () =>
        api.updateProject(detail.project.id, {
          name: editName,
          description: editDescription,
          workspaceConfig: { defaultGuestWorkspacePath: editWorkspace },
          agentConfig: { mcpEnabled: editMcpEnabled },
        }),
      setEditError,
    );
    if (updated) {
      setEditOpen(false);
      setEditError(null);
      toast.success("项目已保存");
    }
  }

  async function archiveProject(): Promise<void> {
    if (!detail) return;
    const archived = await run(() => api.archiveProject(detail.project.id), setConfirmError);
    if (archived) {
      setProjectConfirm(null);
      setConfirmError(null);
      toast.success("项目已归档");
    }
  }

  async function deleteProject(): Promise<void> {
    if (!detail) return;
    const deleted = await run(() => api.deleteProject(detail.project.id), setConfirmError);
    if (deleted) {
      setProjectConfirm(null);
      setConfirmError(null);
      toast.success("项目已删除");
    }
  }

  async function restoreProject(): Promise<void> {
    if (!detail) return;
    const restored = await run(() => api.restoreProject(detail.project.id));
    if (restored) toast.success("项目已恢复");
  }

  async function addBinding(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || !selectedBindVm) return;
    const created = await run(() =>
      api.bindProjectVm(detail.project.id, {
        vmId: selectedBindVm,
        guestWorkspacePath: bindPath,
        isPrimary: bindPrimary,
      }),
    );
    if (created) {
      setBindVmId("");
      setBindPrimary(false);
    }
  }

  function openConversationDialog(): void {
    if (archived || !detail) return;
    const binding = primaryBindingOf(detail);
    setNewConversationTitle("");
    setNewConversationVmId(binding?.vm.id ?? "");
    setConversationDialogError(null);
    setConversationDialogOpen(true);
  }

  function closeConversationDialog(): void {
    if (conversationBusy) return;
    setConversationDialogOpen(false);
    setConversationDialogError(null);
  }

  async function createConversation(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || conversationBusy) return;
    const projectId = detail.project.id;
    const title = newConversationTitle.trim() || "新会话";
    const binding =
      detail.bindings.find((item) => item.vm.id === newConversationVmId) ??
      primaryBindingOf(detail);
    setConversationBusy(true);
    setConversationDialogError(null);
    setSessionActionError(null);
    let created: ConversationRecord;
    try {
      created = await api.createProjectConversation(projectId, title);
    } catch (cause) {
      setConversationDialogError(errorMessageOf(cause));
      setConversationBusy(false);
      return;
    }
    setConversationDialogOpen(false);
    onSelectTab("sessions");
    try {
      if (binding && binding.vm.powerState === "running") {
        try {
          const worker = await api.createWorker({
            projectId,
            vmId: binding.vm.id,
            conversationId: created.id,
          });
          setWorkers((current) => [
            ...current.filter((item) => item.worker.id !== worker.worker.id),
            worker,
          ]);
          setFocusRequest({ conversationId: created.id, focusComposer: true });
          toast.success("会话已创建，Worker 已启动", { description: "可以在下方直接输入任务。" });
        } catch (cause) {
          const reason = errorMessageOf(cause);
          toast.error("会话已创建；Worker 启动失败", {
            description: reason + "。可在会话里重新启动 Worker。",
          });
          setScrollConversationId(created.id);
        }
      } else if (binding) {
        toast.info("会话已创建；启动虚拟机后可在会话里启动 Worker", {
          description: "虚拟机「" + binding.vm.name + "」当前未运行。",
        });
        setScrollConversationId(created.id);
      } else {
        toast.info("会话已创建", {
          description: "项目还没有绑定虚拟机，请先在「设置」标签绑定虚拟机后再启动 Worker。",
        });
        setScrollConversationId(created.id);
      }
      await onChanged();
    } catch (cause) {
      setSessionActionError(errorMessageOf(cause));
    } finally {
      setConversationBusy(false);
    }
  }

  function conversationHasWorker(conversationId: string): boolean {
    return workers.some((item) => item.worker.conversationId === conversationId);
  }

  async function startConversationWorker(conversation: ConversationRecord): Promise<void> {
    if (!detail || busy || startingConversationId || conversationBusy) return;
    const binding = primaryBindingOf(detail);
    if (!binding || binding.vm.powerState !== "running") return;
    setStartingConversationId(conversation.id);
    setSessionActionError(null);
    try {
      const created = await api.createWorker({
        projectId: detail.project.id,
        vmId: binding.vm.id,
        conversationId: conversation.id,
      });
      setWorkers((current) => [
        ...current.filter((item) => item.worker.id !== created.worker.id),
        created,
      ]);
      setFocusRequest({ conversationId: conversation.id, focusComposer: false });
      toast.success("已为会话「" + conversation.title + "」启动 Worker");
      await onChanged();
    } catch (cause) {
      setSessionActionError(errorMessageOf(cause));
    } finally {
      setStartingConversationId(null);
    }
  }

  function openConversation(conversationId: string): void {
    if (!detail) return;
    // "打开" only navigates. Starting a Worker stays an explicit action on the
    // conversation row or in the Worker panel's callout.
    onSelectTab("sessions");
    setFocusRequest({ conversationId, focusComposer: false });
  }

  async function unbindVm(target: ProjectBindingView): Promise<void> {
    if (!detail) return;
    const removed = await run(
      () => api.unbindProjectVm(detail.project.id, target.binding.id),
      setUnbindError,
    );
    if (removed) {
      setUnbindTarget(null);
      setUnbindError(null);
      toast.success("已解绑虚拟机「" + target.vm.name + "」");
    }
  }

  function closeCreateDialog(): void {
    setCreateOpen(false);
    setCreateError(null);
  }

  function closeEditDialog(): void {
    setEditOpen(false);
    setEditError(null);
  }

  function openCreate(): void {
    setCreateError(null);
    setCreateOpen(true);
  }

  function openEdit(): void {
    if (!detail) return;
    setEditName(detail.project.name);
    setEditDescription(detail.project.description);
    setEditWorkspace(detail.project.workspaceConfig.defaultGuestWorkspacePath);
    setEditMcpEnabled(detail.project.agentConfig.mcpEnabled);
    setEditError(null);
    setEditOpen(true);
  }

  function requestProjectConfirm(kind: "archive" | "delete"): void {
    setConfirmError(null);
    setProjectConfirm(kind);
  }

  function requestUnbind(target: ProjectBindingView): void {
    setUnbindError(null);
    setUnbindTarget(target);
  }

  function selectProjectItem(projectId: string): void {
    const changed = projectId !== selectedProjectId;
    if (changed) onSelectTab("overview");
    setErrorMessage(null);
    onSelect(projectId);
    if (!changed) return;
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 1000px)").matches
    ) {
      requestAnimationFrame(() => {
        document.getElementById("project-detail")?.scrollIntoView({ block: "start" });
      });
    }
  }

  function handleProjectKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    const currentIndex = PROJECT_TABS.findIndex((tab) => tab.id === selectedTab);
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % PROJECT_TABS.length;
    else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + PROJECT_TABS.length) % PROJECT_TABS.length;
    } else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = PROJECT_TABS.length - 1;
    else return;
    event.preventDefault();
    const nextTab = PROJECT_TABS[nextIndex];
    if (!nextTab) return;
    onSelectTab(nextTab.id);
    tabRefs.current[nextIndex]?.focus();
  }

  const selectedView =
    detail === null
      ? null
      : (projects.find((item) => item.project.id === detail.project.id) ?? null);
  const state = selectedView ? projectState(selectedView, tasks) : null;
  const errorText = error ?? errorMessage;

  function retry(): void {
    setErrorMessage(null);
    onRetry();
  }

  return (
    <Page className="projects-page">
      <PageHead
        title="项目"
        sub="每个项目隔离自己的会话、文件与虚拟机工作目录"
        actions={
          <>
            {updating ? (
              <span className="pill warn" aria-live="polite">
                <span className="dot warn" aria-hidden="true" />
                正在更新连接…
              </span>
            ) : null}
            <button type="button" className="primary" onClick={openCreate}>
              <Plus aria-hidden="true" />
              新建项目
            </button>
          </>
        }
      />
      <PageBody className="split projects-body">
        <div className="proj-list col scroll" role="group" aria-label="项目列表">
          {loading && projects.length === 0 ? (
            <LoadingState label="正在读取项目…" />
          ) : projects.length === 0 ? (
            <EmptyState
              icon={<FolderPlus aria-hidden="true" />}
              title="还没有项目"
              description="用右上角的「新建项目」创建第一个项目。"
            />
          ) : (
            projects.map((view) => {
              const viewState = projectState(view, tasks);
              const selected = view.project.id === selectedProjectId;
              return (
                <button
                  type="button"
                  key={view.project.id}
                  aria-current={selected ? "page" : undefined}
                  className={cx("proj-item", selected && "active")}
                  onClick={() => selectProjectItem(view.project.id)}
                >
                  <span className={cx("dot", viewState.dot)} aria-hidden="true" />
                  <span className="proj-item-main">
                    <strong className="truncate">{view.project.name}</strong>
                    <span>
                      {view.bindings.length} 台虚拟机 ·{" "}
                      {view.conversationCount > 0 ? view.conversationCount + " 个会话" : "暂无会话"}
                    </span>
                  </span>
                  <span className={cx("pill", viewState.pill)}>{viewState.label}</span>
                </button>
              );
            })
          )}
        </div>

        <div className="proj-detail col fixed" id="project-detail">
          {!detail ? (
            selectedProjectId ? (
              errorText ? (
                <ErrorState message={errorText} onRetry={retry} />
              ) : (
                <LoadingState label="正在读取项目详情…" />
              )
            ) : errorText ? (
              <ErrorState message={errorText} onRetry={retry} />
            ) : loading ? (
              <LoadingState label="正在读取项目…" />
            ) : (
              <EmptyState
                icon={<FolderOpen aria-hidden="true" />}
                title="选择一个项目"
                description="从左侧选择项目，查看它的会话、任务、文件与设置。"
              />
            )
          ) : (
            <>
              <div className="proj-head">
                <div className="proj-head-main">
                  <div className="flex wrap">
                    <h2>{detail.project.name}</h2>
                    <span className={cx("pill", archived ? "warn" : "ok")}>
                      {archived ? "已归档" : "活跃"}
                    </span>
                    {state && !archived && state.label !== "空闲" ? (
                      <span className={cx("pill", state.pill)}>{state.label}</span>
                    ) : null}
                  </div>
                  <p>{detail.project.description || "暂无项目说明"}</p>
                </div>
                <div className="page-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={archived || busy || conversationBusy}
                    onClick={openConversationDialog}
                  >
                    <Plus aria-hidden="true" />
                    新建会话
                  </button>
                  <MoreMenu
                    label="项目操作"
                    items={[
                      {
                        id: "edit",
                        label: "编辑名称与说明",
                        icon: Pencil,
                        disabled: archived || busy,
                        onSelect: openEdit,
                      },
                      archived
                        ? {
                            id: "restore",
                            label: "恢复项目",
                            description: "重新出现在项目列表中",
                            icon: RotateCcw,
                            disabled: busy,
                            onSelect: () => void restoreProject(),
                          }
                        : {
                            id: "archive",
                            label: "归档项目",
                            description: "标记为已归档，保留任务与历史",
                            icon: Archive,
                            disabled: busy,
                            onSelect: () => requestProjectConfirm("archive"),
                          },
                      {
                        id: "delete",
                        label: "删除项目…",
                        description: "不可撤销，不删除虚拟机或磁盘",
                        icon: Trash2,
                        danger: true,
                        disabled: busy,
                        onSelect: () => requestProjectConfirm("delete"),
                      },
                    ]}
                  />
                </div>
              </div>

              {errorText ? <ErrorState message={errorText} onRetry={retry} /> : null}

              <div
                className="tabs"
                role="tablist"
                aria-label="项目详情"
                onKeyDown={handleProjectKeyDown}
              >
                {PROJECT_TABS.map((tab, index) => {
                  const count =
                    tab.id === "sessions"
                      ? sessionCount
                      : tab.id === "tasks"
                        ? projectTasks.length
                        : null;
                  const selected = tab.id === selectedTab;
                  return (
                    <button
                      type="button"
                      key={tab.id}
                      ref={(element) => {
                        tabRefs.current[index] = element;
                      }}
                      role="tab"
                      id={"project-tab-" + tab.id}
                      aria-selected={selected}
                      aria-controls={"project-panel-" + tab.id}
                      tabIndex={selected ? 0 : -1}
                      className="tab"
                      onClick={() => onSelectTab(tab.id)}
                    >
                      {tab.label}
                      {count !== null ? <span className="count">{count}</span> : null}
                    </button>
                  );
                })}
              </div>

              <ScrollArea
                key={selectedTab}
                className="tab-panel"
                role="tabpanel"
                id={"project-panel-" + selectedTab}
                aria-labelledby={"project-tab-" + selectedTab}
              >
                <div className="proj-panel stack lg">
                  {selectedTab === "overview" ? (
                    <OverviewPanel
                      detail={detail}
                      onManageBindings={() => onSelectTab("settings")}
                      onOpenConversation={openConversation}
                      onOpenSessions={() => onSelectTab("sessions")}
                      {...(onOpenVmConsole ? { onOpenVmConsole } : {})}
                    />
                  ) : null}

                  {selectedTab === "sessions" ? (
                    <>
                      <section className="card">
                        <div className="card-h">
                          <MessageSquare aria-hidden="true" />
                          <h2>项目会话</h2>
                          <span className="spacer" />
                          <span className="muted small">{sessionCount} 个会话</span>
                        </div>
                        <div className="card-b stack">
                          {sessionActionError ? (
                            <div className="notice" role="alert">
                              {sessionActionError}
                            </div>
                          ) : null}
                          {detail.conversations.length === 0 ? (
                            <EmptyState
                              icon={<MessageSquare aria-hidden="true" />}
                              title="还没有会话"
                              description="新建会话后，可以在会话里启动 Worker 并发送任务。"
                              action={
                                !archived ? (
                                  <button
                                    type="button"
                                    className="secondary sm"
                                    disabled={conversationBusy}
                                    onClick={openConversationDialog}
                                  >
                                    新建会话
                                  </button>
                                ) : undefined
                              }
                            />
                          ) : (
                            <ul className="mini-list">
                              {detail.conversations.map((conversation) => {
                                const hasWorker = conversationHasWorker(conversation.id);
                                const starting = startingConversationId === conversation.id;
                                return (
                                  <li key={conversation.id} id={"conversation-" + conversation.id}>
                                    <MessageSquare className="mini-ic" aria-hidden="true" />
                                    <span className="m-main">
                                      <strong className="truncate">{conversation.title}</strong>
                                      <span>最近消息 {formatDate(conversation.lastMessageAt)}</span>
                                    </span>
                                    <span className="conversation-actions">
                                      {hasWorker ? (
                                        <button
                                          type="button"
                                          className="secondary sm"
                                          disabled={busy || conversationBusy}
                                          onClick={() => openConversation(conversation.id)}
                                        >
                                          打开对话
                                        </button>
                                      ) : (
                                        <>
                                          {!primaryBinding ? (
                                            <span className="muted xs">未绑定虚拟机</span>
                                          ) : !primaryVmRunning ? (
                                            <span className="muted xs">虚拟机未运行</span>
                                          ) : null}
                                          <button
                                            type="button"
                                            className="secondary sm"
                                            disabled={
                                              archived ||
                                              busy ||
                                              conversationBusy ||
                                              starting ||
                                              !primaryBinding ||
                                              !primaryVmRunning
                                            }
                                            onClick={() =>
                                              void startConversationWorker(conversation)
                                            }
                                          >
                                            {starting ? "正在启动…" : "启动 Worker"}
                                          </button>
                                        </>
                                      )}
                                    </span>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                          {archived ? (
                            <p className="muted small">项目已归档，恢复后才能新建会话。</p>
                          ) : null}
                        </div>
                      </section>

                      {!archived ? (
                        <WorkerPanel
                          project={detail}
                          revision={revision}
                          workers={workers}
                          workersProjectId={workersProjectId}
                          loadingWorkers={loadingWorkers}
                          workersError={workersError}
                          setWorkers={setWorkers}
                          onReloadWorkers={reloadWorkers}
                          focusWorkerId={focusWorkerId ?? null}
                          onFocusApplied={onWorkerFocusApplied}
                          focusConversationId={focusRequest?.conversationId ?? null}
                          focusComposer={focusRequest?.focusComposer ?? false}
                          onFocusConversationApplied={handleFocusConversationApplied}
                          onChanged={() => {
                            void onChanged();
                          }}
                        />
                      ) : (
                        <section className="card">
                          <div className="card-h">
                            <Monitor aria-hidden="true" />
                            <h2>Worker 会话</h2>
                          </div>
                          <div className="card-b">
                            <EmptyState
                              icon={<Monitor aria-hidden="true" />}
                              title="项目已归档"
                              description="恢复项目后，Worker 会话与执行记录会重新可用。"
                            />
                          </div>
                        </section>
                      )}
                    </>
                  ) : null}

                  {selectedTab === "tasks" ? (
                    <TasksPanel tasks={projectTasks} vms={vms} onOpenTask={onOpenTask} />
                  ) : null}

                  {selectedTab === "files" ? (
                    archived ? (
                      <section className="card">
                        <div className="card-h">
                          <Archive aria-hidden="true" />
                          <h2>文件投递</h2>
                        </div>
                        <div className="card-b">
                          <EmptyState
                            icon={<Archive aria-hidden="true" />}
                            title="项目已归档"
                            description="恢复项目后才能继续投递或移除文件。"
                          />
                        </div>
                      </section>
                    ) : (
                      <FileInboxPanel projectId={detail.project.id} revision={revision} />
                    )
                  ) : null}

                  {selectedTab === "settings" ? (
                    <>
                      <section className="card">
                        <div className="card-h">
                          <Link2 aria-hidden="true" />
                          <h2>虚拟机绑定</h2>
                          <span className="spacer" />
                          <span className="muted small">同一台虚拟机可以被多个项目共享</span>
                        </div>
                        <div className="card-b stack">
                          {detail.bindings.length === 0 && vms.length > 0 ? (
                            <p className="muted small">
                              尚未绑定虚拟机。从下方选择一台即可，停止的虚拟机也能绑定。
                            </p>
                          ) : null}
                          {detail.bindings.length > 0 ? (
                            <div className="binding-list">
                              {detail.bindings.map((item) => (
                                <BindingRow
                                  key={item.binding.id + ":" + item.binding.guestWorkspacePath}
                                  item={item}
                                  currentProjectId={detail.project.id}
                                  archived={archived}
                                  busy={busy}
                                  onChanged={onChanged}
                                  onError={setErrorMessage}
                                  onRequestUnbind={requestUnbind}
                                />
                              ))}
                            </div>
                          ) : null}

                          {!archived && vms.length === 0 ? (
                            <div className="callout warn">
                              <span className="c-ic" aria-hidden="true">
                                <AlertTriangle />
                              </span>
                              <div>
                                <strong>还没有可用的虚拟机</strong>
                                <p>
                                  推荐使用一键准备：自动下载镜像、创建并初始化默认 Linux 虚拟机。
                                </p>
                              </div>
                              <div className="flex wrap">
                                <button
                                  type="button"
                                  className="secondary sm"
                                  disabled={busy}
                                  onClick={() =>
                                    void run(async () => {
                                      await api.startBootstrap();
                                      window.location.hash = "#/session";
                                    })
                                  }
                                >
                                  一键准备默认虚拟机
                                </button>
                                <button
                                  type="button"
                                  className="ghost sm"
                                  onClick={() => {
                                    window.location.hash = "#/vms";
                                  }}
                                >
                                  手动管理
                                </button>
                              </div>
                            </div>
                          ) : null}

                          {!archived && vms.length > 0 ? (
                            <form
                              className="binding-form"
                              onSubmit={(event) => void addBinding(event)}
                            >
                              <label className="field">
                                <span>添加虚拟机</span>
                                <Select
                                  value={selectedBindVm}
                                  onChange={(event) => selectBindingVm(event.target.value)}
                                  disabled={!selectedBindVm || busy}
                                >
                                  {!selectedBindVm ? (
                                    <option value="">
                                      {vms.length === 0 ? "暂无可用虚拟机" : "所有虚拟机均已绑定"}
                                    </option>
                                  ) : null}
                                  {availableVms.map((vm) => (
                                    <option key={vm.id} value={vm.id}>
                                      {OS_LABELS[vm.osFamily]} · {vm.name} ·{" "}
                                      {VM_POWER_STATE_LABELS[vm.powerState]}
                                    </option>
                                  ))}
                                </Select>
                              </label>
                              <label className="field">
                                <span>Guest 工作目录</span>
                                <input
                                  value={bindPath}
                                  required
                                  spellCheck={false}
                                  onChange={(event) => setBindPath(event.target.value)}
                                />
                              </label>
                              <label className="toggle compact-toggle">
                                <input
                                  type="checkbox"
                                  checked={bindPrimary}
                                  onChange={(event) => setBindPrimary(event.target.checked)}
                                />
                                <span>设为主虚拟机</span>
                              </label>
                              <button
                                type="submit"
                                className="secondary"
                                disabled={busy || !selectedBindVm}
                              >
                                绑定
                              </button>
                            </form>
                          ) : null}
                        </div>
                      </section>

                      <section className="card">
                        <div className="card-h">
                          <Shield aria-hidden="true" />
                          <h2>Computer Use 策略</h2>
                          <span className="spacer" />
                          {policyView ? (
                            <span
                              className={cx(
                                "pill",
                                policyView.source === "project" ? "accent" : "",
                              )}
                            >
                              {policyView.source === "project" ? "项目覆盖" : "全局默认"}
                            </span>
                          ) : null}
                        </div>
                        <div className="card-b stack">
                          <p className="muted small">
                            限制单次任务的执行步数与时长；需要时可要求人工审批敏感桌面操作。
                          </p>
                          {policyLoading ? (
                            <LoadingState label="正在读取策略…" />
                          ) : policyView ? (
                            <form className="stack" onSubmit={(event) => void savePolicy(event)}>
                              <div className="form-grid">
                                <label className="field">
                                  <span>最大步数</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={1000}
                                    value={policyMaxSteps}
                                    disabled={archived || busy}
                                    onChange={(event) => setPolicyMaxSteps(event.target.value)}
                                  />
                                </label>
                                <label className="field">
                                  <span>最长执行（分钟）</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={1440}
                                    value={policyMinutes}
                                    disabled={archived || busy}
                                    onChange={(event) => setPolicyMinutes(event.target.value)}
                                  />
                                </label>
                                <label className="field">
                                  <span>允许访问的主机（逗号分隔）</span>
                                  <input
                                    value={policyHosts}
                                    disabled={archived || busy}
                                    placeholder="models.example.test"
                                    onChange={(event) => setPolicyHosts(event.target.value)}
                                  />
                                </label>
                                <label className="field">
                                  <span>文件证据允许的根目录（逗号分隔）</span>
                                  <input
                                    value={policyRoots}
                                    disabled={archived || busy}
                                    onChange={(event) => setPolicyRoots(event.target.value)}
                                  />
                                  <span className="help">
                                    支持 POSIX 与 Windows 绝对路径，不能使用文件系统根目录。
                                  </span>
                                </label>
                              </div>
                              <div className="field">
                                <span>必须人工审批的动作</span>
                                <div className="chips">
                                  {POLICY_ACTIONS.map((action) => (
                                    <button
                                      key={action}
                                      type="button"
                                      className="chip"
                                      aria-pressed={policyApproval.includes(action)}
                                      disabled={archived || busy}
                                      onClick={() => toggleApproval(action)}
                                    >
                                      {COMPUTER_ACTION_LABELS[action]}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              <div className="flex wrap">
                                <button
                                  type="submit"
                                  className="secondary sm"
                                  disabled={archived || busy}
                                >
                                  保存策略
                                </button>
                                <span className="muted xs">
                                  网络隔离在当前版本尚未启用；文件交换与凭据策略按项目配置审计。
                                </span>
                              </div>
                            </form>
                          ) : (
                            <p className="muted small">策略尚未加载。</p>
                          )}
                        </div>
                      </section>

                      {!archived ? (
                        <ProjectBackupPanel
                          project={detail}
                          revision={revision}
                          onChanged={() => {
                            void onChanged();
                          }}
                        />
                      ) : (
                        <section className="card">
                          <div className="card-h">
                            <Database aria-hidden="true" />
                            <h2>项目备份</h2>
                          </div>
                          <div className="card-b">
                            <EmptyState
                              icon={<Database aria-hidden="true" />}
                              title="项目已归档"
                              description="恢复项目后可以创建、校验或恢复备份。"
                            />
                          </div>
                        </section>
                      )}

                      <section className="card danger-zone">
                        <div className="card-h">
                          <AlertTriangle aria-hidden="true" />
                          <h2>危险操作</h2>
                        </div>
                        <div className="card-b tight">
                          {archived ? (
                            <div className="row">
                              <div className="row-main">
                                <strong>恢复项目</strong>
                                <span>恢复后重新出现在项目列表中，任务与历史保持原样。</span>
                              </div>
                              <div className="row-ctl">
                                <button
                                  type="button"
                                  className="secondary sm"
                                  disabled={busy}
                                  onClick={() => void restoreProject()}
                                >
                                  恢复项目
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="row">
                              <div className="row-main">
                                <strong>归档项目</strong>
                                <span>项目会标记为已归档，历史任务与产物保留，可随时恢复。</span>
                              </div>
                              <div className="row-ctl">
                                <button
                                  type="button"
                                  className="secondary sm"
                                  disabled={busy}
                                  onClick={() => requestProjectConfirm("archive")}
                                >
                                  归档…
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="row">
                            <div className="row-main">
                              <strong>删除项目</strong>
                              <span>
                                删除项目元数据，不删除虚拟机或磁盘；已有任务历史的项目只能归档。
                              </span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                className="danger sm"
                                disabled={busy}
                                onClick={() => requestProjectConfirm("delete")}
                              >
                                删除…
                              </button>
                            </div>
                          </div>
                        </div>
                      </section>
                    </>
                  ) : null}
                </div>
              </ScrollArea>
              {PROJECT_TABS.filter((tab) => tab.id !== selectedTab).map((tab) => (
                <div
                  key={tab.id}
                  className="tab-panel"
                  role="tabpanel"
                  id={"project-panel-" + tab.id}
                  aria-labelledby={"project-tab-" + tab.id}
                  hidden
                />
              ))}
            </>
          )}
        </div>
      </PageBody>

      {createOpen ? (
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCreateDialog();
          }}
        >
          <form
            ref={createDialogRef}
            className="dlg project-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-project-title"
            tabIndex={-1}
            onSubmit={(event) => void createProject(event)}
          >
            <div className="dlg-head">
              <h2 id="create-project-title">新建项目</h2>
              <p>一个项目隔离一套会话、文件与虚拟机工作目录。</p>
            </div>
            <div className="dlg-body">
              {createError ? (
                <div className="notice" role="alert">
                  {createError}
                </div>
              ) : null}
              <label className="field">
                <span>项目名称</span>
                <input
                  value={name}
                  maxLength={80}
                  required
                  placeholder="例如：数据整理"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="field">
                <span>默认 Guest 工作目录</span>
                <input
                  value={workspace}
                  required
                  spellCheck={false}
                  onChange={(event) => setWorkspace(event.target.value)}
                />
              </label>
              <label className="field">
                <span>项目说明（可选）</span>
                <textarea
                  value={description}
                  maxLength={2000}
                  placeholder="这个项目用来做什么？"
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" onClick={closeCreateDialog}>
                取消
              </button>
              <button type="submit" className="primary" disabled={busy}>
                {busy ? "正在创建…" : "创建项目"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {editOpen ? (
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeEditDialog();
          }}
        >
          <form
            ref={editDialogRef}
            className="dlg project-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-project-title"
            tabIndex={-1}
            onSubmit={(event) => void saveProject(event)}
          >
            <div className="dlg-head">
              <h2 id="edit-project-title">编辑项目</h2>
              <p>修改名称、说明、默认工作目录与 Agent 扩展。</p>
            </div>
            <div className="dlg-body">
              {editError ? (
                <div className="notice" role="alert">
                  {editError}
                </div>
              ) : null}
              <div className="form-grid">
                <label className="field">
                  <span>项目名称</span>
                  <input
                    value={editName}
                    required
                    onChange={(event) => setEditName(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span>默认 Guest 工作目录</span>
                  <input
                    value={editWorkspace}
                    required
                    spellCheck={false}
                    onChange={(event) => setEditWorkspace(event.target.value)}
                  />
                </label>
              </div>
              <label className="field">
                <span>项目说明</span>
                <textarea
                  value={editDescription}
                  onChange={(event) => setEditDescription(event.target.value)}
                />
              </label>
              <div className="field">
                <span>Agent 扩展</span>
                <label className="toggle compact-toggle">
                  <input
                    type="checkbox"
                    checked={editMcpEnabled}
                    onChange={(event) => setEditMcpEnabled(event.target.checked)}
                  />
                  <span>为此项目启用 MCP</span>
                </label>
                <span className="help">
                  Subagent 默认启用；MCP 开启后由该项目 Worker 的 Pi 会话加载 Guest 中的 MCP
                  配置。更改在新建或恢复 Worker 会话后生效。
                </span>
              </div>
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" onClick={closeEditDialog}>
                取消
              </button>
              <button type="submit" className="secondary" disabled={busy}>
                {busy ? "正在保存…" : "保存项目"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {conversationDialogOpen ? (
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeConversationDialog();
          }}
        >
          <form
            ref={conversationDialogRef}
            className="dlg project-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-conversation-title"
            tabIndex={-1}
            onSubmit={(event) => void createConversation(event)}
          >
            <div className="dlg-head">
              <h2 id="new-conversation-title">新建会话</h2>
              <p>会话创建后可以在其中启动 Worker 并发送任务。</p>
            </div>
            <div className="dlg-body">
              {conversationDialogError ? (
                <div className="notice" role="alert">
                  {conversationDialogError}
                </div>
              ) : null}
              <label className="field">
                <span>会话标题（可选）</span>
                <input
                  value={newConversationTitle}
                  maxLength={120}
                  placeholder="新会话"
                  disabled={conversationBusy}
                  onChange={(event) => setNewConversationTitle(event.target.value)}
                />
              </label>
              {detail && detail.bindings.length > 0 ? (
                <label className="field">
                  <span>绑定虚拟机</span>
                  <Select
                    value={newConversationVmId}
                    onChange={(event) => setNewConversationVmId(event.target.value)}
                    disabled={conversationBusy}
                  >
                    {detail.bindings.map((binding) => (
                      <option key={binding.vm.id} value={binding.vm.id}>
                        {binding.vm.name} · {VM_POWER_STATE_LABELS[binding.vm.powerState]}
                        {binding.vm.powerState !== "running" ? "（需先启动）" : ""}
                      </option>
                    ))}
                  </Select>
                  <span className="help">
                    虚拟机正在运行时，会同时创建一个绑定此会话的 Worker。
                  </span>
                </label>
              ) : (
                <p className="muted small">
                  项目还没有绑定虚拟机。请先在「设置」标签绑定虚拟机；现在只会创建会话。
                </p>
              )}
            </div>
            <div className="dlg-foot">
              <button
                type="button"
                className="secondary"
                disabled={conversationBusy}
                onClick={closeConversationDialog}
              >
                取消
              </button>
              <button type="submit" className="primary" disabled={conversationBusy}>
                {conversationBusy ? "正在创建…" : "创建会话"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <ConfirmDialog
        open={projectConfirm !== null}
        title={projectConfirm === "delete" ? "删除这个项目？" : "归档这个项目？"}
        description={
          projectConfirm === "delete"
            ? "删除项目元数据不会删除任何虚拟机或虚拟磁盘。已有任务历史的项目只能归档。此操作不可撤销。"
            : "归档后项目会标记为已归档，任务、会话与历史都会保留，可随时恢复。"
        }
        confirmLabel={projectConfirm === "delete" ? "删除项目" : "归档项目"}
        danger={projectConfirm === "delete"}
        busy={busy}
        busyLabel={projectConfirm === "delete" ? "正在删除…" : "正在归档…"}
        error={confirmError}
        onConfirm={() => {
          void (projectConfirm === "delete" ? deleteProject() : archiveProject());
        }}
        onCancel={() => {
          setProjectConfirm(null);
          setConfirmError(null);
        }}
      />

      <ConfirmDialog
        open={unbindTarget !== null}
        title="解绑这台虚拟机？"
        description={
          unbindTarget
            ? "解绑「" + unbindTarget.vm.name + "」不会删除虚拟机或磁盘，但项目将失去这个执行环境。"
            : ""
        }
        confirmLabel="解绑"
        danger
        busy={busy}
        busyLabel="正在解绑…"
        error={unbindError}
        onConfirm={() => {
          if (unbindTarget) void unbindVm(unbindTarget);
        }}
        onCancel={() => {
          setUnbindTarget(null);
          setUnbindError(null);
        }}
      />
    </Page>
  );
}

function OverviewPanel({
  detail,
  onManageBindings,
  onOpenConversation,
  onOpenSessions,
  onOpenVmConsole,
}: {
  detail: ProjectDetail;
  onManageBindings(): void;
  onOpenConversation(conversationId: string): void;
  onOpenSessions(): void;
  onOpenVmConsole?(vmId: string): void;
}): React.JSX.Element {
  const recentConversations = [...detail.conversations]
    .sort((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt))
    .slice(0, 3);
  const latestActivity = detail.activities.reduce<string | null>(
    (latest, activity) =>
      latest === null || activity.createdAt > latest ? activity.createdAt : latest,
    null,
  );
  const latestActivityLabel = detail.activities.reduce<{ type: string; createdAt: string } | null>(
    (latest, activity) =>
      latest === null || activity.createdAt > latest.createdAt
        ? { type: activity.type, createdAt: activity.createdAt }
        : latest,
    null,
  );

  return (
    <>
      <section className="card">
        <div className="card-h">
          <Link2 aria-hidden="true" />
          <h2>绑定的虚拟机</h2>
          <span className="spacer" />
          <button type="button" className="ghost sm" onClick={onManageBindings}>
            管理绑定
          </button>
        </div>
        <div className="card-b tight">
          {detail.bindings.length === 0 ? (
            <EmptyState
              icon={<Monitor aria-hidden="true" />}
              title="尚未绑定虚拟机"
              description="在设置中绑定一台虚拟机后，任务才能执行。"
              action={
                <button type="button" className="secondary sm" onClick={onManageBindings}>
                  去设置
                </button>
              }
            />
          ) : (
            <ul className="mini-list">
              {detail.bindings.map((item) => (
                <li key={item.binding.id}>
                  <span className="vm-ico" aria-hidden="true">
                    <Monitor />
                  </span>
                  <span className="m-main">
                    <strong>{item.vm.name}</strong>
                    <span>
                      {VM_POWER_STATE_LABELS[item.vm.powerState]} ·{" "}
                      {item.binding.isPrimary ? "主虚拟机" : "共享虚拟机"} · 工作目录{" "}
                      <code className="inline">{item.binding.guestWorkspacePath}</code>
                    </span>
                  </span>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => {
                      if (onOpenVmConsole) onOpenVmConsole(item.vm.id);
                      else window.location.hash = "#/vms";
                    }}
                  >
                    打开控制台
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-h">
          <MessageSquare aria-hidden="true" />
          <h2>最近的会话</h2>
        </div>
        <div className="card-b tight">
          {recentConversations.length === 0 ? (
            <EmptyState
              icon={<MessageSquare aria-hidden="true" />}
              title="还没有会话"
              description="项目中的会话会显示在这里。"
              action={
                <button type="button" className="secondary sm" onClick={onOpenSessions}>
                  前往会话
                </button>
              }
            />
          ) : (
            <ul className="mini-list">
              {recentConversations.map((conversation) => (
                <li key={conversation.id}>
                  <MessageSquare className="mini-ic" aria-hidden="true" />
                  <span className="m-main">
                    <strong className="truncate">{conversation.title}</strong>
                    <span>最近消息 {formatDate(conversation.lastMessageAt)}</span>
                  </span>
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => onOpenConversation(conversation.id)}
                  >
                    打开
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-h">
          <Info aria-hidden="true" />
          <h2>基本信息</h2>
        </div>
        <div className="card-b">
          <dl className="kv">
            <dt>创建时间</dt>
            <dd>{formatDate(detail.project.createdAt)}</dd>
            <dt>最近活动</dt>
            <dd>
              {formatDate(latestActivity ?? detail.project.updatedAt)}
              {latestActivityLabel ? " · " + activityLabel(latestActivityLabel.type) : ""}
            </dd>
            <dt>默认工作目录</dt>
            <dd>
              <code className="inline">
                {detail.project.workspaceConfig.defaultGuestWorkspacePath}
              </code>
            </dd>
            <dt>规模</dt>
            <dd>
              {detail.bindings.length} 台虚拟机 · {detail.conversationCount} 个会话
            </dd>
            <dt>Agent 扩展</dt>
            <dd>{detail.project.agentConfig.mcpEnabled ? "已启用 MCP" : "未启用 MCP"}</dd>
          </dl>
        </div>
      </section>
    </>
  );
}

function TasksPanel({
  tasks,
  vms,
  onOpenTask,
}: {
  tasks: TaskBoardItem[];
  vms: VmInstanceRecord[];
  onOpenTask(taskId: string): void;
}): React.JSX.Element {
  const vmNames = new Map(vms.map((vm) => [vm.id, vm.name]));
  const sorted = [...tasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  return (
    <section className="card">
      <div className="card-h">
        <Archive aria-hidden="true" />
        <h2>项目任务</h2>
        <span className="spacer" />
        <span className="muted small">{tasks.length} 个任务</span>
      </div>
      <div className="card-b tight">
        {sorted.length === 0 ? (
          <EmptyState
            icon={<Archive aria-hidden="true" />}
            title="还没有任务"
            description="任务由 Worker 会话创建，执行进度会显示在这里。"
          />
        ) : (
          <ul className="mini-list">
            {sorted.map((task) => (
              <li key={task.id}>
                <span className={cx("pill", taskTone(task.status))}>
                  {TASK_STATUS_LABELS[task.status]}
                </span>
                <span className="m-main">
                  <strong className="truncate">{task.objective}</strong>
                  <span>
                    {vmNames.get(task.vmId) ?? "未知虚拟机"} · 更新于 {formatDate(task.updatedAt)}
                  </span>
                </span>
                <button type="button" className="ghost sm" onClick={() => onOpenTask(task.id)}>
                  查看
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function BindingRow({
  item,
  currentProjectId,
  archived,
  busy,
  onChanged,
  onError,
  onRequestUnbind,
}: {
  item: ProjectBindingView;
  currentProjectId: string;
  archived: boolean;
  busy: boolean;
  onChanged(): Promise<void>;
  onError(message: string | null): void;
  onRequestUnbind(item: ProjectBindingView): void;
}): React.JSX.Element {
  const [workspace, setWorkspace] = useState(item.binding.guestWorkspacePath);
  const [rowBusy, setRowBusy] = useState(false);
  const others = item.sharedProjects.filter((project) => project.id !== currentProjectId);

  async function update(action: () => Promise<unknown>): Promise<void> {
    if (rowBusy) return;
    setRowBusy(true);
    onError(null);
    try {
      await action();
      await onChanged();
    } catch (cause) {
      onError(errorMessageOf(cause));
    } finally {
      setRowBusy(false);
    }
  }

  return (
    <article className="binding-card">
      <div className="binding-head">
        <span className="vm-ico" aria-hidden="true">
          <Monitor />
        </span>
        <div className="row-main">
          <strong>{item.vm.name}</strong>
          <span>
            {VM_POWER_STATE_LABELS[item.vm.powerState]} · {OS_LABELS[item.vm.osFamily]} 虚拟机
          </span>
        </div>
        {item.binding.isPrimary ? <span className="pill ok">主虚拟机</span> : null}
        <MoreMenu
          label={item.vm.name + " 的绑定操作"}
          items={[
            {
              id: "unbind",
              label: "解绑虚拟机…",
              description: "不会删除虚拟机或磁盘",
              icon: Unlink,
              danger: true,
              disabled: archived || busy || rowBusy,
              onSelect: () => onRequestUnbind(item),
            },
          ]}
        />
      </div>
      <label className="field">
        <span>项目工作目录</span>
        <input
          value={workspace}
          disabled={archived || busy || rowBusy}
          spellCheck={false}
          onChange={(event) => setWorkspace(event.target.value)}
        />
      </label>
      <p className={others.length ? "shared-warning" : "muted small"}>
        {others.length ? (
          <>
            共享给：{item.sharedProjects.map((project) => project.name).join("、")}
            。桌面、软件和系统状态共同影响；当前虚拟机有 {item.sharedActiveTaskCount}{" "}
            个未结束任务，跨项目串行。
          </>
        ) : (
          <>当前仅由此项目绑定；之后新增共享项目时，任务也会进入同一虚拟机串行队列。</>
        )}{" "}
        本项目在此虚拟机的活跃任务：{item.queueDepth}。活跃 Worker：{item.activeWorkers.length} 个。
      </p>
      {!archived ? (
        <div className="flex wrap">
          <button
            type="button"
            className="secondary sm"
            disabled={busy || rowBusy}
            onClick={() =>
              void update(() =>
                api.updateProjectVmBinding(currentProjectId, item.binding.id, {
                  guestWorkspacePath: workspace,
                }),
              )
            }
          >
            保存目录
          </button>
          {!item.binding.isPrimary ? (
            <button
              type="button"
              className="secondary sm"
              disabled={busy || rowBusy}
              onClick={() =>
                void update(() =>
                  api.updateProjectVmBinding(currentProjectId, item.binding.id, {
                    isPrimary: true,
                  }),
                )
              }
            >
              设为主虚拟机
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
