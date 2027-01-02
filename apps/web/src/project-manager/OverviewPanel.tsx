import { FolderOpen, Info, Link2, MessageSquare, Monitor, Server } from "lucide-react";
import type { ProjectDetail } from "@agent-in-box/protocol";
import { executionTargetStatusLabel, formatDate } from "../format";
import { EmptyState, useToast } from "../ui";
import { activityLabel } from "./projectManagerModel";
import { openLocalProjectDirectory, supportsLocalDirectoryOpen } from "./localDirectoryBridge";

export function OverviewPanel({
  detail,
  onManageBindings,
  onOpenConversation,
  onOpenSessions,
  onOpenVmConsole,
  onOpenFiles,
}: {
  detail: ProjectDetail;
  onManageBindings(): void;
  onOpenConversation(conversationId: string): void;
  onOpenSessions(): void;
  onOpenVmConsole?(vmId: string): void;
  onOpenFiles?(): void;
}): React.JSX.Element {
  const toast = useToast();
  const localDir = detail.project.workspaceConfig.localDirectoryPath ?? "";
  const openFiles = (): void => {
    if (onOpenFiles) onOpenFiles();
    else window.location.hash = "#/projects/" + encodeURIComponent(detail.project.id);
  };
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
                    {item.vm.targetKind === "ssh" ? <Server /> : <Monitor />}
                  </span>
                  <span className="m-main">
                    <strong>{item.vm.name}</strong>
                    <span>
                      {executionTargetStatusLabel(item.vm)} ·{" "}
                      {item.binding.isPrimary
                        ? item.vm.targetKind === "ssh"
                          ? "主目标"
                          : "主虚拟机"
                        : item.vm.targetKind === "ssh"
                          ? "SSH 目标"
                          : "共享虚拟机"}{" "}
                      · 工作目录{" "}
                      <code className="inline workspace-path-code">
                        {item.binding.guestWorkspacePath}
                      </code>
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
                    {item.vm.targetKind === "ssh" ? "远程终端" : "打开控制台"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-h">
          <FolderOpen aria-hidden="true" />
          <h2>本机资料与交付目录</h2>
          <span className="spacer" />
          {localDir && supportsLocalDirectoryOpen() ? (
            <button
              type="button"
              className="ghost sm"
              onClick={() =>
                void openLocalProjectDirectory(localDir).catch((cause: unknown) =>
                  toast.error(cause instanceof Error ? cause.message : String(cause)),
                )
              }
            >
              打开文件夹
            </button>
          ) : null}
          <button type="button" className="secondary sm" onClick={openFiles}>
            资料与交付
          </button>
        </div>
        <div className="card-b">
          {localDir ? (
            <div className="stack">
              <code className="workspace-path-code">{localDir}</code>
              <p className="muted small">
                本机文件夹不会自动共享给执行目标；资料勾选后按文件传入任务，交付产物可一键保存到这里（覆盖需确认）。
              </p>
            </div>
          ) : (
            <p className="muted small">
              尚未设置本机资料与交付目录。你可以稍后在「文件」页选择（纯网页模式可填写绝对路径），也可以只使用受控投递与下载。
            </p>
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
            <dt>工作目录</dt>
            <dd>
              {detail.project.workspaceConfig.defaultGuestWorkspacePath ? (
                <code className="inline workspace-path-code">
                  {detail.project.workspaceConfig.defaultGuestWorkspacePath}
                </code>
              ) : (
                "各执行目标按项目自动隔离（见上方绑定目录）"
              )}
            </dd>
            <dt>本机目录</dt>
            <dd>
              {localDir ? <code className="inline workspace-path-code">{localDir}</code> : "未设置"}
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
