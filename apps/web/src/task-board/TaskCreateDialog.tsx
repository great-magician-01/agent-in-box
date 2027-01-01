import type { InboxFileRecord, ProjectDetail, TaskBoardSnapshot } from "@agent-in-box/protocol";
import { formatBytes, TASK_STATUS_LABELS, executionTargetStatusLabel } from "../format";
import { Select } from "../Select";
import { ErrorState } from "../ui";

export function TaskCreateDialog({
  board,
  selectedProject,
  selectedVmId,
  selectedConversationId,
  objective,
  priority,
  dependencyId,
  inboxFiles,
  attachmentIds,
  error,
  busy,
  canCreate,
  createPanelRef,
  setVmId,
  setConversationId,
  setObjective,
  setPriority,
  setDependencyId,
  setAttachmentIds,
  uploadTaskAttachments,
  changeCreateProject,
  closeCreate,
  createTask,
}: {
  board: TaskBoardSnapshot | null;
  selectedProject: ProjectDetail | null;
  selectedVmId: string;
  selectedConversationId: string;
  objective: string;
  priority: number;
  dependencyId: string;
  inboxFiles: InboxFileRecord[];
  attachmentIds: string[];
  error: string | null;
  busy: boolean;
  canCreate: boolean;
  createPanelRef: React.RefObject<HTMLFormElement | null>;
  setVmId(value: string): void;
  setConversationId(value: string): void;
  setObjective(value: string): void;
  setPriority(value: number): void;
  setDependencyId(value: string): void;
  setAttachmentIds: React.Dispatch<React.SetStateAction<string[]>>;
  uploadTaskAttachments(event: React.ChangeEvent<HTMLInputElement>): Promise<void>;
  changeCreateProject(projectId: string): void;
  closeCreate(): void;
  createTask(event: React.FormEvent): Promise<void>;
}): React.JSX.Element {
  const selectedBinding =
    selectedProject?.bindings.find((item) => item.vm.id === selectedVmId) ?? null;
  const targetWorkers = (board?.workers ?? []).filter(
    (worker) =>
      worker.projectId === selectedProject?.project.id &&
      worker.vmId === selectedVmId &&
      worker.archivedAt === null &&
      ["idle", "running", "starting", "restoring"].includes(worker.status),
  );
  return (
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
                    {item.vm.name} · {item.vm.targetKind === "ssh" ? "SSH 远程主机 · " : ""}
                    {executionTargetStatusLabel(item.vm)}
                    {item.vm.targetKind === "ssh" && item.vm.powerState !== "running"
                      ? "（连接后可执行）"
                      : ""}
                  </option>
                ))}
              </Select>
              {selectedBinding?.vm.targetKind === "ssh" &&
              selectedBinding.vm.powerState !== "running" ? (
                <span className="field-help">SSH 主机 · 未连接，请先在「虚拟机」页连接主机</span>
              ) : null}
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
              已选择 {attachmentIds.length} 个；文件只会在任务认领后传入该任务的 Guest 输入目录。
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
            {selectedVmId
              ? targetWorkers.length > 0
                ? `该目标当前有 ${targetWorkers.length} 个可用或正在启动的 Worker，创建后将优先复用并按虚拟机队列执行。`
                : "该目标当前还没有运行中的 Worker，创建任务后会自动复用归档或新建合适的受管 Worker。"
              : "任务创建后会自动准备合适的 Worker。"}
          </p>
          <p className="field-help">
            任务创建后会自动准备受管 Worker（不绕过审批与授权），并在详情页显示准备进度。
            停止的虚拟机按自动启动策略处理：手动策略需先启动虚拟机，目标就绪后 Worker
            会自动启动并认领。
            准备失败可在任务详情重试，不会重复创建任务。依赖未完成时保持「已创建」。
          </p>
        </div>
        <div className="dlg-foot">
          <button type="button" className="secondary" onClick={closeCreate} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || !canCreate || !selectedVmId || !objective.trim()}
          >
            {busy ? "正在创建…" : "创建并自动准备 Worker"}
          </button>
        </div>
      </form>
    </div>
  );
}
