import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  BarChart3,
  Bell,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Folder,
  LayoutGrid,
  ListChecks,
  Lock,
  Monitor,
  Moon,
  PanelLeftClose,
  Plus,
  Settings,
  Sun,
  type LucideIcon,
} from "lucide-react";
import type { ProjectView, WorkerView } from "@agent-in-box/protocol";
import type { AppView } from "./routes";
import { api, subscribeTaskEvents } from "./api";
import { errorMessage } from "./errorMessage";
import {
  THEME_LABELS,
  applyThemePreference,
  cycleThemePreference,
  getThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "./theme";
import { useModalFocus } from "./useModalFocus";
import { workerLabelParts, workerLabelText } from "./workerLabel";
import "./WorkspaceSidebar.css";

interface PendingCounts {
  pendingApprovals: number;
  pendingInputs: number;
}

interface WorkspaceSidebarProps {
  view: AppView;
  selectedWorkerId: string | null;
  revision: number;
  modal: boolean;
  /** False while the sidebar is collapsed/hidden: roster badges pause fetching. */
  visible?: boolean;
  unreadCount: number;
  version: string | null;
  canLock: boolean;
  lockBusy: boolean;
  onSelectView(view: AppView): void;
  onSelectProject(projectId: string): void;
  onSelectWorker(workerId: string, projectId: string, vmId: string): void;
  onSelectRouter(): void;
  onCollapse(): void;
  onLock(): void;
}

const WORKSPACE_VIEWS: Array<{ id: AppView; label: string; icon: LucideIcon }> = [
  { id: "overview", label: "总览", icon: LayoutGrid },
  { id: "projects", label: "项目", icon: Folder },
  { id: "tasks", label: "任务", icon: ListChecks },
  { id: "analytics", label: "用量分析", icon: BarChart3 },
  { id: "schedules", label: "定时任务", icon: CalendarClock },
  { id: "vms", label: "虚拟机", icon: Monitor },
  { id: "archive", label: "归档", icon: Archive },
];

const FOOT_VIEWS: Array<{ id: AppView; label: string; icon: LucideIcon }> = [
  { id: "notifications", label: "通知", icon: Bell },
  { id: "settings", label: "设置", icon: Settings },
];

export function WorkspaceSidebar({
  view,
  selectedWorkerId,
  revision,
  modal,
  visible = true,
  unreadCount,
  version,
  canLock,
  lockBusy,
  onSelectView,
  onSelectProject,
  onSelectWorker,
  onSelectRouter,
  onCollapse,
  onLock,
}: WorkspaceSidebarProps): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [conversationTitles, setConversationTitles] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [pendingByWorker, setPendingByWorker] = useState<ReadonlyMap<string, PendingCounts>>(
    new Map(),
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemePreference>(() => getThemePreference());
  const loadInFlight = useRef(false);
  const loadQueued = useRef(false);
  const visibleRef = useRef(visible);
  const expandedRef = useRef<Set<string>>(new Set());
  const titlesRequest = useRef(0);
  const sidebarRef = useModalFocus<HTMLElement>(modal, onCollapse);
  const newSessionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const newSessionMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!newSessionOpen) return;
    const frame = requestAnimationFrame(() =>
      newSessionMenuRef.current?.querySelector("button")?.focus(),
    );
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setNewSessionOpen(false);
      newSessionTriggerRef.current?.focus();
    }
    function onPointerDown(event: PointerEvent): void {
      const target = event.target instanceof Node ? event.target : null;
      if (
        newSessionMenuRef.current?.contains(target) ||
        newSessionTriggerRef.current?.contains(target)
      ) {
        return;
      }
      setNewSessionOpen(false);
    }
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [newSessionOpen]);

  const load = useCallback(async (): Promise<void> => {
    if (loadInFlight.current) {
      loadQueued.current = true;
      return;
    }
    loadInFlight.current = true;
    try {
      do {
        loadQueued.current = false;
        try {
          // Pending badges come from the roster; hidden sidebars skip that call.
          const [allProjects, nextWorkers, roster] = await Promise.all([
            api.projects(true),
            api.workers(),
            visibleRef.current ? api.activeRoster().catch(() => null) : Promise.resolve(null),
          ]);
          const nextProjects = allProjects.filter((item) => item.project.archivedAt === null);
          setProjects(nextProjects);
          setWorkers(nextWorkers.filter((item) => item.worker.archivedAt === null));
          if (roster) {
            const pending = new Map<string, PendingCounts>();
            for (const card of roster.workers) {
              if (card.pendingApprovals > 0 || card.pendingInputs > 0) {
                pending.set(card.workerId, {
                  pendingApprovals: card.pendingApprovals,
                  pendingInputs: card.pendingInputs,
                });
              }
            }
            setPendingByWorker(pending);
          }
          setExpanded((current) => {
            if (current.size > 0) return current;
            return new Set(nextProjects.slice(0, 1).map((item) => item.project.id));
          });
          setError(null);
        } catch (cause) {
          setError(errorMessage(cause));
        }
      } while (loadQueued.current);
    } finally {
      loadInFlight.current = false;
    }
  }, []);

  // Conversation names live on the project detail, not on WorkerRecord. Only
  // expanded projects are fetched, so a large workspace stays at 2 requests
  // per invalidation instead of 2 + N.
  const loadTitles = useCallback(async (projectIds: readonly string[]): Promise<void> => {
    const request = ++titlesRequest.current;
    if (projectIds.length === 0) return;
    const details = await Promise.all(
      projectIds.map((projectId) => api.project(projectId).catch(() => null)),
    );
    if (request !== titlesRequest.current) return;
    setConversationTitles((current) => {
      const next = new Map(current);
      for (const detail of details) {
        for (const conversation of detail?.conversations ?? []) {
          next.set(conversation.id, conversation.title || "新会话");
        }
      }
      return next;
    });
  }, []);

  useEffect(() => {
    expandedRef.current = expanded;
    if (expanded.size > 0) void loadTitles([...expanded]);
  }, [expanded, loadTitles]);

  useEffect(() => {
    void load();
    if (expandedRef.current.size > 0) void loadTitles([...expandedRef.current]);
  }, [load, revision, loadTitles]);

  useEffect(() => {
    const wasVisible = visibleRef.current;
    visibleRef.current = visible;
    // Becoming visible again catches up on roster badges skipped while hidden.
    if (visible && !wasVisible) void load();
  }, [visible, load]);

  useEffect(
    () =>
      subscribeTaskEvents(
        () => {
          void load();
          void loadTitles([...expandedRef.current]);
        },
        () => undefined,
        { topics: ["task", "project", "worker"] },
      ),
    [load, loadTitles],
  );

  function toggleProject(projectId: string): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  function toggleTheme(): void {
    const next = cycleThemePreference(theme);
    setTheme(next);
    saveThemePreference(next);
    applyThemePreference(next);
  }

  async function createWorkerFor(project: ProjectView): Promise<void> {
    const vmId = project.bindings[0]?.binding.vmId ?? null;
    if (!vmId) {
      setNewSessionOpen(false);
      onSelectProject(project.project.id);
      setError("先为项目绑定虚拟机，再创建会话。");
      return;
    }
    setCreatingFor(project.project.id);
    setError(null);
    try {
      const created = await api.createWorker({ projectId: project.project.id, vmId });
      setExpanded((current) => new Set(current).add(project.project.id));
      setNewSessionOpen(false);
      onSelectWorker(created.worker.id, project.project.id, vmId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setCreatingFor(null);
    }
  }

  return (
    <aside
      className="workspace-sidebar"
      aria-label="会话导航"
      id="workspace-sidebar"
      ref={sidebarRef}
      role={modal ? "dialog" : undefined}
      aria-modal={modal || undefined}
      tabIndex={modal ? -1 : undefined}
    >
      <div className="side-brand">
        <img className="side-logo" src="/logo.svg" alt="" width={24} height={24} />
        <strong>Agent-in-Box</strong>
        <button
          type="button"
          className="ibtn"
          onClick={onCollapse}
          title="收起侧栏"
          aria-label="收起侧栏"
          data-dialog-close
        >
          <PanelLeftClose aria-hidden="true" />
        </button>
      </div>

      <button
        type="button"
        className="btn primary side-new"
        aria-expanded={newSessionOpen}
        aria-controls="new-session-menu"
        ref={newSessionTriggerRef}
        onClick={() => setNewSessionOpen((current) => !current)}
      >
        <Plus aria-hidden="true" />
        新会话
      </button>
      {newSessionOpen && (
        <div className="side-menu" id="new-session-menu" ref={newSessionMenuRef}>
          <button
            type="button"
            onClick={() => {
              setNewSessionOpen(false);
              setError(null);
              onSelectRouter();
            }}
          >
            主会话
          </button>
          {projects.map((item) => (
            <button
              key={item.project.id}
              type="button"
              disabled={creatingFor === item.project.id}
              onClick={() => void createWorkerFor(item)}
            >
              {creatingFor === item.project.id ? "正在创建…" : item.project.name}
            </button>
          ))}
          {projects.length === 0 && (
            <button type="button" onClick={() => onSelectView("projects")}>
              先创建项目
            </button>
          )}
        </div>
      )}

      {error && <div className="notice small side-notice">{error}</div>}

      <div className="side-scroll">
        <div className="side-group">
          <div className="side-label">
            <span>会话</span>
            <button type="button" className="link" onClick={() => onSelectView("projects")}>
              管理项目
            </button>
          </div>
          <button
            type="button"
            className={`side-item${view === "session" && selectedWorkerId === null ? " active" : ""}`}
            aria-current={view === "session" && selectedWorkerId === null ? "page" : undefined}
            onClick={onSelectRouter}
          >
            <span className="txt">主会话</span>
          </button>
          {projects.length === 0 ? (
            <p className="side-empty">还没有项目会话</p>
          ) : (
            <ul className="side-session-list">
              {projects.map((item) => {
                const projectWorkers = workers.filter(
                  (worker) => worker.worker.projectId === item.project.id,
                );
                const isExpanded = expanded.has(item.project.id);
                return (
                  <li key={item.project.id}>
                    <div className="side-project-row">
                      <button
                        type="button"
                        className="side-item"
                        aria-expanded={isExpanded}
                        onClick={() => toggleProject(item.project.id)}
                      >
                        <span className="chev" aria-hidden="true">
                          {isExpanded ? <ChevronDown /> : <ChevronRight />}
                        </span>
                        <span className="txt">{item.project.name}</span>
                      </button>
                      <button
                        type="button"
                        className="side-add"
                        title="在此项目中新建会话"
                        aria-label={`在 ${item.project.name} 中新建会话`}
                        disabled={creatingFor === item.project.id}
                        onClick={() => void createWorkerFor(item)}
                      >
                        <Plus aria-hidden="true" />
                      </button>
                    </div>
                    {isExpanded && (
                      <ul className="side-session-list">
                        {projectWorkers.length === 0 ? (
                          <li className="side-empty">暂无会话</li>
                        ) : (
                          projectWorkers.map((worker) => {
                            const active = selectedWorkerId === worker.worker.id;
                            const status = worker.worker.status;
                            const conversationTitle = conversationTitles.get(
                              worker.worker.conversationId,
                            );
                            const label = workerLabelParts({
                              workerId: worker.worker.id,
                              conversationTitle: conversationTitle ?? null,
                            });
                            const pending = pendingByWorker.get(worker.worker.id);
                            return (
                              <li key={worker.worker.id}>
                                <button
                                  type="button"
                                  className={`side-item sub${active ? " active" : ""}`}
                                  aria-current={active ? "page" : undefined}
                                  title={workerLabelText({
                                    workerId: worker.worker.id,
                                    conversationTitle: conversationTitle ?? null,
                                  })}
                                  onClick={() =>
                                    onSelectWorker(
                                      worker.worker.id,
                                      worker.worker.projectId,
                                      worker.worker.vmId,
                                    )
                                  }
                                >
                                  {status === "running" && (
                                    <span className="dot run" aria-hidden="true" />
                                  )}
                                  {status === "failed" && (
                                    <span className="dot bad" aria-hidden="true" />
                                  )}
                                  <span className="txt">{label.title}</span>
                                  <span className="sid">{label.shortId}</span>
                                  {status === "running" && <span className="tag">执行中</span>}
                                  {status === "failed" && <span className="tag bad">异常</span>}
                                  {pending && pending.pendingApprovals > 0 && (
                                    <span className="tag warn">
                                      待审批 {pending.pendingApprovals}
                                    </span>
                                  )}
                                  {pending && pending.pendingInputs > 0 && (
                                    <span className="tag warn">待处理 {pending.pendingInputs}</span>
                                  )}
                                </button>
                              </li>
                            );
                          })
                        )}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="side-group">
          <div className="side-label">
            <span>工作区</span>
          </div>
          {WORKSPACE_VIEWS.map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`side-item${active ? " active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectView(item.id)}
              >
                <Icon aria-hidden="true" />
                <span className="txt">{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="side-foot">
        {FOOT_VIEWS.map((item) => {
          const Icon = item.icon;
          const active = view === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`side-item${active ? " active" : ""}`}
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectView(item.id)}
            >
              <Icon aria-hidden="true" />
              <span className="txt">{item.label}</span>
              {item.id === "notifications" && unreadCount > 0 && (
                <span className="badge accent">{unreadCount}</span>
              )}
            </button>
          );
        })}
        <div className="side-tools">
          {version && <span className="ver">{version}</span>}
          <span className="spacer" />
          <button
            type="button"
            className="ibtn"
            onClick={toggleTheme}
            title={`主题：${THEME_LABELS[theme]}（点击切换）`}
            aria-label={`切换主题，当前${THEME_LABELS[theme]}`}
          >
            {theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
          </button>
          {canLock && (
            <button
              type="button"
              className="ibtn"
              onClick={onLock}
              disabled={lockBusy}
              title={lockBusy ? "正在锁定" : "锁定当前会话"}
              aria-label={lockBusy ? "正在锁定" : "锁定当前会话"}
            >
              <Lock aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
