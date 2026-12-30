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
                      ? "（启动时自动连接）"
                      : ""}
                  </option>
                ))}
              </Select>
              {selectedBinding?.vm.targetKind === "ssh" &&
              selectedBinding.vm.powerState !== "running" ? (
                <span className="field-help">SSH 主机 · 未连接（启动时自动连接）</span>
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
  );
}
