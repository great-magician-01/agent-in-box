import type {
  ComputerActionType,
  ProjectBindingView,
  ProjectDetail,
  ProjectView,
  TaskBoardItem,
  TaskStatus,
  VmInstanceRecord,
} from "@agent-in-box/protocol";

export const DEFAULT_LINUX_WORKSPACE = "/home/aib-worker/workspace";
export const DEFAULT_WINDOWS_WORKSPACE = "C:\\Users\\aib\\AgentInBox\\workspace";

export const POLICY_ACTIONS: ComputerActionType[] = [
  "type_text",
  "keypress",
  "drag",
  "click",
  "move",
  "scroll",
];

export const COMPUTER_ACTION_LABELS: Record<ComputerActionType, string> = {
  screenshot: "截图",
  click: "点击",
  move: "移动鼠标",
  scroll: "滚动",
  type_text: "输入文字",
  keypress: "按键",
  drag: "拖动",
  wait: "等待",
};

export const OS_LABELS: Record<VmInstanceRecord["osFamily"], string> = {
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

export function defaultGuestWorkspace(osFamily: VmInstanceRecord["osFamily"]): string {
  return osFamily === "windows" ? DEFAULT_WINDOWS_WORKSPACE : DEFAULT_LINUX_WORKSPACE;
}

export function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export function activityLabel(type: string): string {
  return ACTIVITY_LABELS[type] ?? "项目活动";
}

export function primaryBindingOf(project: ProjectDetail): ProjectBindingView | null {
  return project.bindings.find((item) => item.binding.isPrimary) ?? project.bindings[0] ?? null;
}

export function taskTone(status: TaskStatus): string {
  if (status === "completed") return "ok";
  if (status === "failed" || status === "disconnected") return "bad";
  if (
    status === "waiting_approval" ||
    status === "waiting_human" ||
    status === "blocked" ||
    status === "awaiting_acceptance"
  ) {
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

export function projectState(view: ProjectView, tasks: TaskBoardItem[]): ProjectState {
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

export const PROJECT_TABS: Array<{ id: ProjectTab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "sessions", label: "会话" },
  { id: "tasks", label: "任务" },
  { id: "files", label: "文件" },
  { id: "settings", label: "设置" },
];
