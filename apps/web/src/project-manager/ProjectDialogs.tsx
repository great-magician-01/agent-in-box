import type { ProjectDetail } from "@agent-in-box/protocol";
import { executionTargetStatusLabel } from "../format";
import { vmWorkerStartGate } from "../vm-provisioning-gate";
import { Select } from "../Select";
import { LocalDirectoryField } from "./LocalDirectoryField";

export function CreateProjectDialog({
  createDialogRef,
  createError,
  name,
  setName,
  localDirectory,
  setLocalDirectory,
  description,
  setDescription,
  busy,
  closeCreateDialog,
  createProject,
}: {
  createDialogRef: React.RefObject<HTMLFormElement | null>;
  createError: string | null;
  name: string;
  setName(value: string): void;
  localDirectory: string;
  setLocalDirectory(value: string): void;
  description: string;
  setDescription(value: string): void;
  busy: boolean;
  closeCreateDialog(): void;
  createProject(event: React.FormEvent): Promise<void>;
}): React.JSX.Element {
  return (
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
          <p>一个项目隔离一套会话、文件和执行目标工作目录。</p>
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
          <div className="notice info info-note">
            <strong>执行目录会自动按项目隔离</strong>
            <p className="muted small">
              无需填写虚拟机里的路径。绑定虚拟机或 SSH
              主机时，系统会在其工作区内自动创建该项目专属目录；你也可以在「设置」里浏览并选择已有文件夹。
            </p>
          </div>
          <LocalDirectoryField
            value={localDirectory}
            onChange={setLocalDirectory}
            disabled={busy}
          />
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
  );
}

export function EditProjectDialog({
  editDialogRef,
  editError,
  editName,
  setEditName,
  editLocalDirectory,
  setEditLocalDirectory,
  editDescription,
  setEditDescription,
  editMcpEnabled,
  setEditMcpEnabled,
  busy,
  closeEditDialog,
  saveProject,
}: {
  editDialogRef: React.RefObject<HTMLFormElement | null>;
  editError: string | null;
  editName: string;
  setEditName(value: string): void;
  editLocalDirectory: string;
  setEditLocalDirectory(value: string): void;
  editDescription: string;
  setEditDescription(value: string): void;
  editMcpEnabled: boolean;
  setEditMcpEnabled(value: boolean): void;
  busy: boolean;
  closeEditDialog(): void;
  saveProject(event: React.FormEvent): Promise<void>;
}): React.JSX.Element {
  return (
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
          <p>修改名称、说明、本机资料/交付目录与 Agent 扩展。</p>
        </div>
        <div className="dlg-body">
          {editError ? (
            <div className="notice" role="alert">
              {editError}
            </div>
          ) : null}
          <label className="field">
            <span>项目名称</span>
            <input
              value={editName}
              required
              onChange={(event) => setEditName(event.target.value)}
            />
          </label>
          <LocalDirectoryField
            value={editLocalDirectory}
            onChange={setEditLocalDirectory}
            disabled={busy}
            label="本机资料与交付目录"
          />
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
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "正在保存…" : "保存项目"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function ConversationDialog({
  detail,
  conversationDialogRef,
  conversationDialogError,
  newConversationTitle,
  setNewConversationTitle,
  newConversationVmId,
  setNewConversationVmId,
  conversationBusy,
  closeConversationDialog,
  createConversation,
}: {
  detail: ProjectDetail | null;
  conversationDialogRef: React.RefObject<HTMLFormElement | null>;
  conversationDialogError: string | null;
  newConversationTitle: string;
  setNewConversationTitle(value: string): void;
  newConversationVmId: string;
  setNewConversationVmId(value: string): void;
  conversationBusy: boolean;
  closeConversationDialog(): void;
  createConversation(event: React.FormEvent): Promise<void>;
}): React.JSX.Element {
  const selectedBinding = detail
    ? (detail.bindings.find((binding) => binding.vm.id === newConversationVmId) ??
      detail.bindings[0] ??
      null)
    : null;
  const localGate =
    selectedBinding && selectedBinding.vm.targetKind !== "ssh"
      ? vmWorkerStartGate(selectedBinding.vm)
      : null;
  const provisioningBlocked =
    localGate?.kind === "provisioning_in_progress" || localGate?.kind === "provisioning_failed";
  return (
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
              <span>执行目标</span>
              <Select
                id="new-conversation-vm"
                value={newConversationVmId}
                onChange={(event) => setNewConversationVmId(event.target.value)}
                disabled={conversationBusy}
              >
                {detail.bindings.map((binding) => {
                  const suffix =
                    binding.vm.targetKind === "ssh"
                      ? ""
                      : vmWorkerStartGate(binding.vm).optionSuffix;
                  return (
                    <option key={binding.vm.id} value={binding.vm.id}>
                      {binding.vm.name} · {binding.vm.targetKind === "ssh" ? "SSH 主机 · " : ""}
                      {executionTargetStatusLabel(binding.vm)}
                      {binding.vm.targetKind === "ssh"
                        ? binding.vm.powerState === "running"
                          ? ""
                          : "（启动时自动连接）"
                        : binding.vm.powerState !== "running"
                          ? "（需先启动）"
                          : suffix}
                    </option>
                  );
                })}
              </Select>
              <span className="help">
                本地虚拟机运行时会同时创建 Worker；SSH 远程主机未连接时会在启动 Worker 时自动连接。
              </span>
              {provisioningBlocked && localGate?.reason ? (
                <span className="help warning-line" role="status">
                  {localGate.kind === "provisioning_failed"
                    ? "该虚拟机系统初始化失败：本次只创建会话，不会自动启动 Worker。可先重试初始化后再在会话里启动。"
                    : "该虚拟机正在初始化系统：本次只创建会话，等初始化完成后再在会话里启动 Worker。"}
                </span>
              ) : null}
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
  );
}
