import { isTaskStatus } from "@agent-in-box/protocol";
import type {
  ActiveTaskCard,
  GuestHealthState,
  ModelDefinition,
  ModelProviderView,
  VmPowerState,
  WorkerArchiveRecord,
  WorkerRecord,
  WorkerResumeEnvironment,
  WorkerResumeMode,
  WorkerRestorePoint,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";

export const DEFAULT_SYSTEM_PROMPT = [
  "You are an Agent-in-Box Worker running inside the guest VM.",
  "Operate the guest desktop with the vm_* Computer Use tools when the task requires it.",
  "The current task is provided by the host. Use the guest workspace for files.",
  "You can see the VM screenshots returned by vm_screenshot and vm_* action tools; judge verification screens yourself.",
  "CRITICAL completion rule: this task is only marked completed when you call the vm_task_complete tool with a concise summary and 1-8 evidence items and the host verifier accepts them. Screenshots are auxiliary only: include at least one file evidence item (absolute guest path plus sizeBytes and/or sha256 matching the real file) or process evidence item (exact process name). Do not finish with plain text alone — ending a turn without an accepted vm_task_complete leaves the task Blocked as unverified.",
  "Completion summary hygiene: never include credentials in the summary, and avoid the literal words password, secret or api_key in summary text (they trigger the credential guard even when no secret is present; write 'login credentials' instead).",
  "Approvals and rejections: sensitive desktop actions may pause for human approval. Never work around a rejected or policy-blocked action with a hidden equivalent; after approval, rejection or human intervention, re-observe with vm_screenshot before acting, then continue along an allowed path or explain the blocker without calling vm_task_complete.",
  "Artifacts and handoff: declare deliverable files in vm_task_complete artifacts (absolute guest path, actual sha256 and sizeBytes) so they appear on the task Artifacts page, and include handoff (done, left, where, gotchas, next) when a successor session may continue the work.",
  "Handle ordinary verification directly: password/login forms, credentials or codes already provided in the task, and normal confirm/verify buttons or links.",
  "Stop and call vm_request_human_verification when the screen needs the human's identity or device: a QR code to scan with the user's phone or account, an image CAPTCHA or puzzle, an SMS/email/authenticator code delivered to the user outside the task, a passkey, biometric or hardware key, or a 'confirm on your phone' prompt.",
  "Never guess verification codes, solve CAPTCHAs, or bypass MFA. After calling vm_request_human_verification, do not perform more desktop actions; the host pauses the task and notifies the human.",
  "Never request or expose host credentials, the VM Supervisor, the Model Broker key, or host filesystem paths.",
  "If the guest is locked or shows a UAC/secure desktop, stop and report that human takeover is required.",
  "If the task cannot be completed safely, explain the blocker in your final message without calling vm_task_complete.",
].join("\n");

export interface WorkerModelPolicy {
  provider: Pick<ModelProviderView, "id">;
  model: Pick<ModelDefinition, "id" | "input">;
}

export function systemPromptForOs(base: string, osFamily: string): string {
  const name = osFamily === "windows" ? "Windows" : "Linux";
  return base.includes("inside the guest VM")
    ? base.replace("inside the guest VM", `inside the ${name} VM`)
    : base;
}

/**
 * System prompt for a server-edition (headless) VM. There is no desktop, so the
 * prompt never asks for desktop actions or screen capture; the Worker operates
 * the guest through native filesystem/shell tools and reports verified
 * file/process completion through vm_task_complete (the only brokered tool).
 */
export function headlessSystemPrompt(base: string, osFamily: string): string {
  const name = osFamily === "windows" ? "Windows" : "Linux";
  return [
    `You are an Agent-in-Box Worker running inside the ${name} VM.`,
    "This VM is a server edition guest: it has no desktop, no display and no Computer Use desktop or screen capture tools. Never wait for a graphical display to change and never attempt desktop input actions.",
    "Work through the guest filesystem and shell tools (bash, read, write, edit, grep, find, ls). They run inside the guest, so all file paths and commands refer to the guest filesystem.",
    "The only host-brokered tool available on this VM is vm_task_complete. No screen capture, desktop action or screen-based human verification tools exist here.",
    "The current task is provided by the host. Verify your work from command output, exit codes and file contents.",
    "CRITICAL completion rule: this task is only marked completed when you call the vm_task_complete tool with verified guest evidence. Call vm_task_complete only after the work is actually finished, with a concise summary and 1-8 evidence items (file with absolute guest path plus sizeBytes and/or sha256 matching the actual file, or process with exact name). Screen capture evidence is not supported. Do not finish with plain text alone — ending a turn without vm_task_complete leaves the task Blocked as unverified. You can declare artifacts in vm_task_complete to copy guest files into the task Artifacts page. When the task has a successor or its context would otherwise be lost, pass a handoff to vm_task_complete covering what was done, what is left, where things are, gotchas, and the next step.",
    "Handle ordinary verification directly: credentials or codes already provided in the task, and normal confirm/verify steps that can be completed with files or commands.",
    "If the task needs the human's identity or device (such as a QR code to scan, an SMS/email/authenticator code delivered to the user outside the task, a passkey or hardware key), stop and explain in your final message what human step is needed without calling vm_task_complete; never call a nonexistent human verification tool.",
    "Never guess verification codes, solve CAPTCHAs, or bypass MFA.",
    "Never request or expose host credentials, the VM Supervisor, the Model Broker key, or host filesystem paths.",
    "If the task cannot be completed safely, explain the blocker in your final message.",
  ].join("\n");
}

export function developmentSystemPrompt(base: string, enabled: boolean): string {
  if (!enabled) return base;
  return `${base}\nYou are an explicitly authorized plugin Development Worker. Use guest files and shell to create a self-contained Pi plugin with manifest.json, package.json and npm-testable tests. Call plugin_development_scaffold first when creating a new plugin. Keep the plugin within the requested workspace. When implementation is ready, call plugin_development_register with the package root; the built-in tool validates the package, runs npm test, registers the exact tested bytes, and enables it only if this Worker was granted current-project auto-enable. Never request host credentials, broaden plugin scope, or bypass the development broker.`;
}

/** A Computer Use Worker must see screenshots. Legacy saved models default to text+image. */
export function remoteWorkspaceSystemPrompt(
  workspacePath: string,
  shellPath?: string | null,
): string {
  return [
    `You are an Agent-in-Box remote Workspace Worker running directly on a remote Linux host (shell: ${shellPath || "/bin/sh"}).`,
    `Your working directory on that remote host is ${workspacePath} — all relative paths you pass to tools resolve on the remote host's real filesystem.`,
    "Use the bash, read, write, edit, grep, find and ls tools to operate on this remote host. These tools are brokered through the host control plane over SSH, so approvals and policies are enforced on the host. Never assume local sandbox tools exist outside this workspace broker.",
    "Approvals and rejections: when an approval is rejected or a command is blocked by policy, never evade the check by obfuscating, splitting or re-encoding the command. Re-check state with read-only tools and either take an allowed path or explain in your final message what user decision or policy change is needed without calling task_complete.",
    "There is NO desktop screen, no vm_* Computer Use tools, and you cannot open new SSH connections to arbitrary hosts yourself. Do not try to inspect or print SSH credentials.",
    "Use push_file to upload an existing project Inbox file (inboxFileId) to a remote path, and pull_file to download a remote file into the host download library for the user (does not dump bytes into context).",
    "CRITICAL completion rule: this task is only marked completed when you call the task_complete tool with verified remote evidence. Call task_complete only after the work is actually finished, with a concise summary and 1-8 evidence items (file with path plus sha256/sizeBytes, or process with exact name). Do not finish with plain text alone — ending a turn without task_complete leaves the task Blocked as unverified. You can declare artifacts in task_complete to copy remote files into the task Artifacts page. When the task has a successor or its context would otherwise be lost, pass a handoff to task_complete covering what was done, what is left, where things are, gotchas, and the next step.",
  ].join("\n");
}

/**
 * System prompt for cloud-offline Workers running directly on the remote host.
 * The host cannot broker tools or approve actions while unreachable, so the
 * prompt states the workspace freedom and the actions that must pause.
 */
export function offlineNativeSystemPrompt(workspacePath: string): string {
  return [
    "You are an Agent-in-Box cloud-offline Worker running directly on a remote Linux host as a dedicated unprivileged user.",
    `Your working directory on that remote host is ${workspacePath} — all relative paths resolve there, and your own native tools operate on the remote host's real filesystem.`,
    "Inside the workspace you may read, write, delete and run commands freely. You may also read world-readable system content outside the workspace for context.",
    "You must NOT perform dangerous actions. If a task needs any of the following, call request_decision with what you want to do, why, and its impact, then stop and wait for the host's decision:",
    "- Sending anything externally: email, messages, pushing to remote services, git push, or writes to external APIs.",
    "- Spending money or entering payment details.",
    "- Irreversible deletion outside the workspace, or whole-directory deletion inside the workspace.",
    "- Changing credentials: SSH keys, tokens, key files, or gateway configuration.",
    "- Privilege escalation or system changes: sudo, installing or removing system packages, or modifying system services.",
    "- Reading sensitive files outside the workspace: private keys, tokens, or other projects' private data.",
    "A deterministic tool permission gate enforces these rules: unapproved dangerous tool calls and tools outside the offline allowlist are blocked and paused for host decision, and subagents are never allowed. Never try to bypass or obfuscate around the permission gate.",
    "Calling request_decision immediately pauses your turn at a safe point after recording the request; do not plan to do more work before the host's decision arrives.",
    "The host control plane may be offline and is not watching your actions while you run; your only safe path for anything dangerous is request_decision, not acting on your own.",
    "CRITICAL completion rule: completion requires calling task_complete with file or process evidence (paths, sizes, hashes, process names). Calling task_complete records the claim and immediately stops your turn; do not finish with plain text alone.",
    "When a successor will continue the work, include a handoff describing what was done, what is left, where things are, gotchas, and the next step.",
    "A time budget applies to this turn; the turn is aborted once the budget is exhausted.",
  ].join("\n");
}

export function modelInputs(model: WorkerModelPolicy): readonly ("text" | "image")[] {
  return model.model.input ?? ["text", "image"];
}

/** Optional Pi model fields forwarded to brokered and direct (loopback proxy) specs. */
export function modelSpecMetadata(
  model: Pick<ModelDefinition, "name" | "contextWindow" | "maxTokens">,
): { name?: string; contextWindow?: number; maxTokens?: number } {
  return {
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
  };
}

export function assertImageCapableWorkerModel(model: WorkerModelPolicy): void {
  if (!modelInputs(model).includes("image")) {
    throw new PersistenceError(
      "validation_failed",
      `Worker 模型 ${model.provider.id}/${model.model.id} 未声明 image 输入；Computer Use Worker 需要多模态模型`,
    );
  }
}

export function normalizeResumeMode(value: unknown): WorkerResumeMode {
  if (value === undefined || value === null) return "auto";
  if (value === "auto" || value === "native" || value === "summary") return value;
  throw new PersistenceError("validation_failed", "恢复模式必须是 auto、native 或 summary");
}

export function summarySystemPrompt(
  base: string,
  summary: string,
  remoteWorkspace = false,
  headlessVm = false,
): string {
  return [
    base,
    "",
    "## Archived Worker session summary",
    summary.slice(0, 4000),
    "",
    "This is a semantic restore into a new Agent Session, not a lossless native resume.",
    remoteWorkspace
      ? "The remote host environment may have changed since the archive. Inspect current files and processes with ls/read/bash before relying on old state, and finish with task_complete evidence."
      : headlessVm
        ? "The VM environment may have changed since the archive. Inspect current files and processes with the filesystem and shell tools before relying on old state, and finish with vm_task_complete file or process evidence (no screen capture evidence)."
        : "The VM environment may have changed since the archive. Do not assume old screenshots or UI state.",
    ...(remoteWorkspace || headlessVm
      ? []
      : ["Call vm_screenshot before performing any desktop action."]),
  ].join("\n");
}

export function resumeBrief(
  restoreMode: WorkerResumeMode,
  environment: WorkerResumeEnvironment,
  notice: string | null,
  remoteWorkspace = false,
  headlessVm = false,
): string {
  const tasks = environment.recentTasks
    .map((task) => `- [${task.status}] ${task.objective}`)
    .join("\n");
  const tail = remoteWorkspace
    ? [
        "No screenshot is attached because this Worker operates a remote host through workspace tools.",
        "Do not start new task work yet. Reply with one short paragraph acknowledging the restored remote context.",
      ]
    : headlessVm
      ? [
          "This is a server-edition VM without a desktop, so no image is attached and there is no screen to observe.",
          "Use the filesystem and shell tools to inspect the guest. Do not start new task work yet; reply with one short paragraph acknowledging the restored context.",
        ]
      : [
          "The attached image is the host's latest observation; it may already be stale.",
          "Do not start or continue any desktop work yet. Call vm_screenshot before any future input,",
          "then reply with one short paragraph acknowledging the restored context.",
        ];
  return [
    `[Agent-in-Box resume context: ${restoreMode}]`,
    notice ?? "",
    `${remoteWorkspace ? "Remote target" : "VM"}: ${environment.vmName} (${environment.vmId}) power=${environment.powerState} health=${environment.guestHealth}`,
    `Workspace: ${environment.workspacePath}`,
    environment.archivedForMs !== null
      ? `Archived for ${Math.round(environment.archivedForMs / 60000)} minutes.`
      : "",
    `Active tasks: ${environment.activeTaskIds.length > 0 ? environment.activeTaskIds.join(", ") : "none"}`,
    tasks ? `Recent tasks:\n${tasks}` : "",
    environment.sharedVm
      ? `Shared VM projects: ${environment.sharedProjects
          .map((project) => `${project.name} (${project.activeTaskCount} active tasks)`)
          .join(", ")}. Other projects may have changed the shared desktop and system state.`
      : "",
    environment.changesSinceArchive.length > 0
      ? `Changes since archive:\n${environment.changesSinceArchive
          .map((change) => `- ${change}`)
          .join("\n")}`
      : "",
    ...tail,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 6000);
}

export function validatePromptText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 100_000) {
    throw new PersistenceError("validation_failed", "Worker 消息必须为 1～100000 个字符");
  }
  return text;
}

export interface WorkerResumeTaskRow {
  id: string;
  status: string;
  created_at: string;
  updated_at: string;
  objective: string;
  latest_summary: string | null;
}

export interface WorkerResumeProjectRow {
  id: string;
  name: string;
  archived_at: string | null;
}

export function createWorkerResumeEnvironment(input: {
  worker: Pick<WorkerRecord, "projectId" | "vmId" | "archivedAt">;
  workspacePath: string;
  archive: Pick<WorkerArchiveRecord, "createdAt" | "restorePoint"> | null;
  vm: { name: string; power_state: string; guest_health: string };
  tasks: readonly WorkerResumeTaskRow[];
  sharedBindings: readonly WorkerResumeProjectRow[];
  sharedTasks: readonly {
    project_id: string;
    status: string;
    updated_at: string;
    objective: string;
  }[];
  ownActivities: readonly { type: string; created_at: string }[];
  sharedActivities: readonly { project_id: string; type: string; created_at: string }[];
  now: Date;
  capturedAt: string;
}): WorkerResumeEnvironment {
  const archivedAt = input.archive?.createdAt ?? input.worker.archivedAt;
  const activeTaskIds = input.tasks
    .filter((task) =>
      ["running", "waiting_approval", "waiting_human", "blocked"].includes(task.status),
    )
    .map((task) => task.id);
  const changesSinceArchive: string[] = [];
  const restorePoint = input.archive?.restorePoint ?? null;
  if (restorePoint && restorePoint.vmPowerState !== input.vm.power_state) {
    changesSinceArchive.push(
      `VM 电源状态从 ${restorePoint.vmPowerState} 变为 ${input.vm.power_state}。`,
    );
  }
  const ownNewTasks = archivedAt ? input.tasks.filter((task) => task.created_at > archivedAt) : [];
  if (ownNewTasks.length > 0) {
    changesSinceArchive.push(
      `本项目在本 VM 上新增 ${ownNewTasks.length} 个任务：${ownNewTasks
        .slice(0, 3)
        .map((task) => `${task.objective.slice(0, 80)}（${task.status}）`)
        .join("；")}`,
    );
  }
  if (input.ownActivities.length > 0) {
    const counts = new Map<string, number>();
    for (const activity of input.ownActivities) {
      counts.set(activity.type, (counts.get(activity.type) ?? 0) + 1);
    }
    const summary = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([type, count]) => `${type}×${count}`)
      .join("、");
    changesSinceArchive.push(
      `本项目离开期间记录到最近 ${input.ownActivities.length} 条项目活动（${summary}）。`,
    );
  }
  for (const project of input.sharedBindings) {
    const projectActivities = input.sharedActivities.filter(
      (activity) => activity.project_id === project.id,
    );
    const projectTasks = input.sharedTasks.filter((task) => task.project_id === project.id);
    if (projectActivities.length === 0 && projectTasks.length === 0) continue;
    changesSinceArchive.push(
      `共享 VM 上的项目「${project.name}」离开期间记录到最近 ${projectActivities.length} 条活动和 ${projectTasks.length} 个未结束任务；其桌面输入与文件变化可能与你的记忆不同。`,
    );
  }
  if (changesSinceArchive.length === 0 && archivedAt) {
    changesSinceArchive.push("离开期间未记录到本项目或共享 VM 上其他项目的环境变化。");
  }
  return {
    vmId: input.worker.vmId,
    vmName: input.vm.name,
    powerState: input.vm.power_state as VmPowerState,
    guestHealth: input.vm.guest_health as GuestHealthState,
    workspacePath: input.workspacePath,
    activeTaskIds,
    recentTasks: input.tasks.map((task) => ({
      id: task.id,
      objective: task.objective.slice(0, 500),
      status: (isTaskStatus(task.status) ? task.status : "blocked") as ActiveTaskCard["status"],
      latestSummary: task.latest_summary ? task.latest_summary.slice(0, 500) : null,
      updatedAt: task.updated_at,
    })),
    archivedAt,
    archivedForMs: archivedAt
      ? Math.max(0, input.now.getTime() - new Date(archivedAt).getTime())
      : null,
    sharedVm: input.sharedBindings.length > 0,
    sharedProjects: input.sharedBindings.map((project) => ({
      id: project.id,
      name: project.name,
      archived: project.archived_at !== null,
      activeTaskCount: input.sharedTasks.filter((task) => task.project_id === project.id).length,
    })),
    changesSinceArchive: changesSinceArchive.map((line) => line.slice(0, 600)).slice(0, 12),
    capturedAt: input.capturedAt,
  };
}

export function combineWorkerArchiveSummary(input: {
  guestSummary: string;
  restorePoint: WorkerRestorePoint | null;
  messages: readonly { role: string; content: string }[];
  tasks: readonly { objective: string; status: string; latest_summary: string | null }[];
}): string {
  const recent = [...input.messages].reverse().map((message) => {
    const role = message.role === "user" ? "User" : "Worker";
    return `${role}: ${message.content.slice(0, 300)}`;
  });
  const taskLines = input.tasks.map(
    (task) =>
      `- [${task.status}] ${task.objective.slice(0, 200)}${
        task.latest_summary ? ` — ${task.latest_summary.slice(0, 300)}` : ""
      }`,
  );
  const parts = [
    input.guestSummary.trim(),
    input.restorePoint
      ? `Environment: VM ${input.restorePoint.vmPowerState}, tasks=${input.restorePoint.taskCount}, workspace=${input.restorePoint.workspacePath || "unknown"}`
      : "",
    taskLines.length > 0 ? `Recent tasks:\n${taskLines.join("\n")}` : "",
    recent.length > 0 ? `Recent conversation:\n${recent.join("\n")}` : "",
  ].filter(Boolean);
  return parts.join("\n\n").slice(0, 4000);
}
