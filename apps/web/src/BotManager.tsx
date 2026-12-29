/* eslint-disable react-hooks/set-state-in-effect -- server snapshot polling intentionally updates state */
import { useCallback, useEffect, useState } from "react";
import type {
  BotAccountView,
  BotChatRecord,
  BotIdentityRecord,
  BotIngressState,
  BotOverview,
  BotPlatform,
  BotRuntimeState,
  BotTurnStatus,
  DesktopBridge,
} from "@agent-in-box/protocol";
import {
  Activity,
  Bot,
  Eye,
  EyeOff,
  KeyRound,
  ListChecks,
  MessageSquare,
  Monitor,
  Plus,
  Power,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Unplug,
  Users,
  X,
} from "lucide-react";
import { api, ApiRequestError, subscribeTaskEvents } from "./api";
import { formatDate } from "./format";
import { usePolling } from "./usePolling";
import { Select } from "./Select";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  MoreMenu,
  useToast,
  type MoreMenuItem,
} from "./ui";

const STATE_LABELS: Record<BotRuntimeState, string> = {
  disabled: "已停用",
  disconnected: "未连接",
  connecting: "连接中",
  connected: "已连接",
  degraded: "重连中",
};

const INGRESS_LABELS: Record<BotIngressState, string> = {
  pending: "待处理",
  processing: "处理中",
  processed: "已处理",
  failed: "失败",
};

const TURN_LABELS: Record<BotTurnStatus, string> = {
  running: "进行中",
  completed: "已完成",
  failed: "失败",
};

const CAPABILITIES: Array<{
  key: "longConnection" | "textTasks" | "progress" | "approvals" | "groupChat" | "attachments";
  label: string;
}> = [
  { key: "longConnection", label: "长连接" },
  { key: "textTasks", label: "文本任务" },
  { key: "progress", label: "进度通知" },
  { key: "approvals", label: "审批确认" },
  { key: "groupChat", label: "群聊" },
  { key: "attachments", label: "附件" },
];

interface BotManagerProps {
  bridge: DesktopBridge | null;
}

interface AccountForm {
  platform: BotPlatform;
  name: string;
  appId: string;
  credentialProviderId: string;
  secret: string;
  domain: string;
  apiBase: string;
  tokenBaseUrl: string;
  botUserId: string;
  intents: string;
  enabled: boolean;
}

const EMPTY_FORM: AccountForm = {
  platform: "feishu",
  name: "",
  appId: "",
  credentialProviderId: "",
  secret: "",
  domain: "",
  apiBase: "",
  tokenBaseUrl: "",
  botUserId: "",
  intents: "",
  enabled: true,
};

interface IdentityForm {
  platform: BotPlatform;
  platformUserId: string;
  displayName: string;
  role: "admin" | "member";
}

const EMPTY_IDENTITY: IdentityForm = {
  platform: "feishu",
  platformUserId: "",
  displayName: "",
  role: "admin",
};

interface ChatForm {
  platform: BotPlatform;
  conversationId: string;
  kind: "p2p" | "group";
  title: string;
  projectId: string;
  allowed: boolean;
}

const EMPTY_CHAT: ChatForm = {
  platform: "feishu",
  conversationId: "",
  kind: "group",
  title: "",
  projectId: "",
  allowed: true,
};

type PendingConfirm =
  | { kind: "delete-account"; account: BotAccountView }
  | { kind: "disconnect-account"; account: BotAccountView }
  | { kind: "unbind-device" }
  | { kind: "remove-identity"; identity: BotIdentityRecord }
  | { kind: "remove-chat"; chat: BotChatRecord }
  | { kind: "test-message"; account: BotAccountView };

interface DialogCopy {
  title: string;
  description: string;
  confirmLabel: string;
  danger: boolean;
}

type BotErrorScope = "device" | "accounts" | "accountForm" | "identity" | "chats";

export function BotManager({ bridge }: BotManagerProps): React.JSX.Element {
  const [overview, setOverview] = useState<BotOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{
    scope: BotErrorScope;
    message: string;
  } | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [showAccountForm, setShowAccountForm] = useState(false);
  const [secretVisible, setSecretVisible] = useState(false);
  const [form, setForm] = useState<AccountForm>(EMPTY_FORM);
  const [identityForm, setIdentityForm] = useState<IdentityForm>(EMPTY_IDENTITY);
  const [chatForm, setChatForm] = useState<ChatForm>(EMPTY_CHAT);
  const [accessCode, setAccessCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [testMessages, setTestMessages] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const toast = useToast();

  const reload = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true);
    try {
      setOverview(await api.bots());
      setLoadError(null);
    } catch (cause) {
      setLoadError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Polling pauses while the tab is hidden, refreshes once on return, and
  // coalesces event/in-flight triggers through the shared hook.
  const { refresh } = usePolling(() => reload(true), { intervalMs: 5000 });
  useEffect(() => subscribeTaskEvents(() => refresh()), [refresh]);

  async function run(action: () => Promise<void>, scope: BotErrorScope): Promise<void> {
    setBusy(true);
    setActionError(null);
    try {
      await action();
      // Polling and event refreshes only update data; a successful refresh
      // must not erase feedback that belongs to the operation the user ran.
      await reload(true);
    } catch (cause) {
      setActionError({ scope, message: errorMessage(cause) });
    } finally {
      setBusy(false);
    }
  }

  function openPending(next: PendingConfirm): void {
    setDialogError(null);
    setPending(next);
  }

  function actionErrorNotice(scope: BotErrorScope): React.JSX.Element | null {
    if (actionError?.scope !== scope) return null;
    return (
      <div className="notice sp-notice-row" role="alert">
        <span>{actionError.message}</span>
        <button
          type="button"
          className="ibtn"
          aria-label="关闭错误提示"
          title="关闭"
          onClick={() => setActionError(null)}
        >
          <X aria-hidden="true" />
        </button>
      </div>
    );
  }

  async function saveAccount(): Promise<void> {
    const appId = form.appId.trim();
    if (!appId) {
      setActionError({
        scope: "accountForm",
        message: "App ID 不能为空，请填写平台应用的 App ID 后再保存",
      });
      return;
    }
    const secretValue = form.secret.trim();
    const credentialProviderId =
      form.credentialProviderId.trim() || defaultCredentialId(form.platform, appId);
    const config = {
      ...(form.domain.trim() ? { domain: form.domain.trim() } : {}),
      ...(form.apiBase.trim() ? { apiBase: form.apiBase.trim() } : {}),
      ...(form.tokenBaseUrl.trim() ? { tokenBaseUrl: form.tokenBaseUrl.trim() } : {}),
      ...(form.botUserId.trim() ? { botUserId: form.botUserId.trim() } : {}),
      ...(form.intents.trim() ? { intents: Number(form.intents.trim()) } : {}),
    };
    await run(async () => {
      if (bridge && secretValue) {
        await bridge.credentials.save({
          kind: "bot",
          providerId: credentialProviderId,
          secret: secretValue,
        });
      }
      const created = await api.createBotAccount({
        platform: form.platform,
        ...(form.name.trim() ? { name: form.name.trim() } : {}),
        appId,
        credentialProviderId,
        config,
        enabled: form.enabled,
      });
      setForm(EMPTY_FORM);
      setSecretVisible(false);
      setShowAccountForm(false);
      if (!bridge && secretValue) {
        try {
          const tested = await api.testBotAccount(created.id, { secret: secretValue });
          if (tested.ok) {
            toast.success("机器人账号已保存", {
              description: "临时连接测试成功；但 Secret 未持久化，请配置开发凭据文件后再启用。",
            });
          } else {
            toast.error("机器人账号已保存，但连接测试失败", {
              description: `${tested.lastError ?? "未知错误"}。请检查 Secret 与平台配置后再启用。`,
            });
          }
        } catch (cause) {
          toast.error("机器人账号已保存，但连接测试失败", {
            description: `${errorMessage(cause)}。请检查 Secret 与平台配置后再启用。`,
          });
        }
      } else if (bridge) {
        toast.success("机器人账号已保存", { description: "Secret 已写入系统安全存储。" });
      } else {
        toast.success("机器人账号已保存", {
          description: "未检测到桌面凭据桥；请在开发凭据文件中提供 Secret 后再启用连接。",
        });
      }
    }, "accountForm");
  }

  async function toggleAccount(account: BotAccountView): Promise<void> {
    await run(async () => {
      await api.updateBotAccount(account.id, { enabled: !account.enabled });
      toast.success(account.enabled ? "已停用机器人" : "已启用机器人");
    }, "accounts");
  }

  async function testAccount(account: BotAccountView): Promise<void> {
    await run(async () => {
      const result = await api.testBotAccount(account.id);
      if (!result.ok) {
        throw new Error(
          `${account.name || platformLabel(account.platform)} 连接测试失败：${
            result.lastError ?? "未知错误"
          }。请检查平台凭据与网络后重试。`,
        );
      }
      toast.success(`${account.name || platformLabel(account.platform)} 连接测试成功`);
    }, "accounts");
  }

  async function deleteAccountRecord(account: BotAccountView): Promise<void> {
    const sharedCredential = (overview?.accounts ?? []).some(
      (candidate) =>
        candidate.id !== account.id &&
        candidate.credentialProviderId === account.credentialProviderId,
    );
    await api.deleteBotAccount(account.id);
    if (!sharedCredential && bridge) {
      try {
        await bridge.credentials.remove("bot", account.credentialProviderId);
      } catch (cause) {
        // The account is already gone; surface the leftover secret instead of
        // pretending the credential was removed.
        toast.error("机器人已删除，但安全存储中的凭据没有清理", {
          description: `${errorMessage(cause)}。请在系统安全存储中手动删除。`,
        });
      }
    }
  }

  async function setDeviceActive(active: boolean): Promise<void> {
    await run(async () => {
      await api.setBotDevice({ active });
      toast.success(active ? "已绑定此电脑" : "已解除本机绑定");
    }, "device");
  }

  async function saveIdentity(): Promise<void> {
    if (!identityForm.platformUserId.trim()) {
      setActionError({
        scope: "identity",
        message: "平台用户 ID 不能为空，请填写后再添加",
      });
      return;
    }
    await run(async () => {
      await api.upsertBotIdentity(identityForm.platform, identityForm.platformUserId.trim(), {
        platformUserId: identityForm.platformUserId.trim(),
        ...(identityForm.displayName.trim()
          ? { displayName: identityForm.displayName.trim() }
          : {}),
        role: identityForm.role,
        bound: true,
      });
      setIdentityForm(EMPTY_IDENTITY);
      toast.success("平台用户绑定已添加");
    }, "identity");
  }

  async function saveChat(): Promise<void> {
    if (!chatForm.conversationId.trim()) {
      setActionError({ scope: "chats", message: "会话 ID 不能为空，请填写后再保存" });
      return;
    }
    await run(async () => {
      await api.upsertBotChat({
        platform: chatForm.platform,
        conversationId: chatForm.conversationId.trim(),
        kind: chatForm.kind,
        ...(chatForm.title.trim() ? { title: chatForm.title.trim() } : {}),
        allowed: chatForm.allowed,
        ...(chatForm.projectId.trim() ? { projectId: chatForm.projectId.trim() } : {}),
      });
      setChatForm(EMPTY_CHAT);
      toast.success("会话白名单已保存");
    }, "chats");
  }

  async function toggleChat(chat: BotChatRecord): Promise<void> {
    await run(async () => {
      await api.upsertBotChat({
        platform: chat.platform,
        conversationId: chat.conversationId,
        kind: chat.kind,
        title: chat.title,
        allowed: !chat.allowed,
      });
      toast.success(chat.allowed ? "已移出白名单" : "已加入白名单");
    }, "chats");
  }

  async function generateCode(): Promise<void> {
    await run(async () => {
      const created = await api.createBotAccessCode({ role: "admin" });
      setAccessCode({ code: created.code, expiresAt: created.expiresAt });
      toast.success("已生成一次性绑定码");
    }, "identity");
  }

  function accountMenu(account: BotAccountView): MoreMenuItem[] {
    const items: MoreMenuItem[] = [
      {
        id: "test-message",
        label: "发送测试消息…",
        description: "向指定会话发送一条消息",
        icon: Send,
        onSelect: () => openPending({ kind: "test-message", account }),
      },
    ];
    if (account.state === "connected") {
      items.push({
        id: "disconnect",
        label: "断开连接",
        description: "机器人将停止收发消息",
        icon: Unplug,
        danger: true,
        onSelect: () => openPending({ kind: "disconnect-account", account }),
      });
    } else {
      items.push({
        id: "reconnect",
        label: "重新连接",
        icon: RefreshCw,
        disabled: busy || !account.enabled || overview?.thisDeviceActive !== true,
        onSelect: () => {
          void run(async () => {
            await api.reconnectBotAccount(account.id);
            toast.success("已重新连接机器人");
          }, "accounts");
        },
      });
    }
    items.push({
      id: "toggle",
      label: account.enabled ? "停用机器人" : "启用机器人",
      icon: Power,
      onSelect: () => void toggleAccount(account),
    });
    items.push({
      id: "delete",
      label: "删除机器人",
      description: "同时清理事件与待发送消息",
      icon: Trash2,
      danger: true,
      onSelect: () => openPending({ kind: "delete-account", account }),
    });
    return items;
  }

  function deleteAccountDescription(account: BotAccountView): string {
    const sharedCredential = (overview?.accounts ?? []).some(
      (candidate) =>
        candidate.id !== account.id &&
        candidate.credentialProviderId === account.credentialProviderId,
    );
    const cleanup = sharedCredential
      ? "；该凭据仍被其他机器人使用，不会删除"
      : bridge
        ? "，并从系统安全存储删除这条机器人凭据"
        : "";
    return `其事件、会话映射和待发送消息也会删除${cleanup}。`;
  }

  function dialogCopy(current: PendingConfirm): DialogCopy {
    switch (current.kind) {
      case "delete-account":
        return {
          title: `删除机器人 ${current.account.name || platformLabel(current.account.platform)}？`,
          description: deleteAccountDescription(current.account),
          confirmLabel: "删除机器人",
          danger: true,
        };
      case "disconnect-account":
        return {
          title: "断开机器人连接？",
          description: `${current.account.name || platformLabel(current.account.platform)} 将停止收发消息；账号配置与队列会保留，可以稍后重新连接。`,
          confirmLabel: "断开连接",
          danger: true,
        };
      case "unbind-device":
        return {
          title: "解除本机绑定？",
          description: "机器人将停止收发消息，其他电脑可以接管。已排队的事件会保留。",
          confirmLabel: "解除绑定",
          danger: true,
        };
      case "remove-identity":
        return {
          title: "移除平台用户绑定？",
          description: `${current.identity.displayName || current.identity.platformUserId} 将不能再通过机器人发起管理操作。`,
          confirmLabel: "移除绑定",
          danger: true,
        };
      case "remove-chat":
        return {
          title: "删除会话白名单？",
          description: `${current.chat.title || current.chat.conversationId} 将不再被机器人响应。`,
          confirmLabel: "删除白名单",
          danger: true,
        };
      case "test-message":
        return {
          title: "发送测试消息",
          description: "向指定会话发送一条测试消息；若连接未就绪，会在连接后重试。",
          confirmLabel: "发送",
          danger: false,
        };
    }
  }

  async function confirmPending(): Promise<void> {
    const current = pending;
    if (!current) return;
    setDialogError(null);
    setActionError(null);
    setBusy(true);
    try {
      switch (current.kind) {
        case "delete-account":
          await deleteAccountRecord(current.account);
          toast.success("机器人已删除");
          break;
        case "disconnect-account":
          await api.disconnectBotAccount(current.account.id);
          toast.success("已断开机器人连接");
          break;
        case "unbind-device":
          await api.setBotDevice({ active: false });
          toast.success("已解除本机绑定");
          break;
        case "remove-identity":
          await api.deleteBotIdentity(current.identity.platform, current.identity.platformUserId);
          toast.success("已移除平台用户绑定");
          break;
        case "remove-chat":
          await api.deleteBotChat(current.chat.platform, current.chat.conversationId);
          toast.success("已删除会话白名单");
          break;
        case "test-message": {
          const conversationId = (testMessages[current.account.id] ?? "").trim();
          if (!conversationId) {
            setDialogError("请先填写测试会话 ID，再发送测试消息");
            return;
          }
          await api.sendBotTestMessage(current.account.id, {
            accountId: current.account.id,
            conversationId,
            text: "Agent-in-Box 机器人测试消息。",
          });
          setTestMessages((value) => ({ ...value, [current.account.id]: "" }));
          toast.success("测试消息已加入发送队列", {
            description: "若连接未就绪，会在连接后重试。",
          });
          break;
        }
      }
      setPending(null);
      await reload(true);
    } catch (cause) {
      setDialogError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack lg bot-manager">
      {loadError && (
        <ErrorState
          title="机器人状态没有刷新完成"
          message={loadError}
          onRetry={() => void reload()}
        />
      )}

      {loading && !overview ? (
        <section className="card">
          <LoadingState label="正在读取机器人状态…" />
        </section>
      ) : overview ? (
        <>
          <section className="card" aria-labelledby="bot-device-title">
            <div className="card-h">
              <Monitor aria-hidden="true" />
              <h2 id="bot-device-title">执行电脑</h2>
              <span className="spacer" />
              <span className={`pill ${overview.thisDeviceActive ? "ok" : "warn"}`}>
                {overview.thisDeviceActive ? "本机已绑定" : "未绑定本机"}
              </span>
            </div>
            <div className="card-b tight">
              {actionErrorNotice("device")}
              <div className="row">
                <div className="row-main">
                  <strong>{overview.deviceName}</strong>
                  <span>
                    {overview.computerOnline ? "控制平面在线" : "控制平面离线"} · 启动于{" "}
                    {formatDate(overview.startedAt)}
                  </span>
                </div>
                <div className="row-ctl">
                  {overview.thisDeviceActive ? (
                    <MoreMenu
                      label="执行电脑操作"
                      items={[
                        {
                          id: "unbind-device",
                          label: "解除本机绑定",
                          description: "机器人将停止收发消息",
                          icon: Unplug,
                          danger: true,
                          onSelect: () => openPending({ kind: "unbind-device" }),
                        },
                      ]}
                    />
                  ) : (
                    <button
                      type="button"
                      className="btn secondary sm"
                      disabled={busy}
                      onClick={() => void setDeviceActive(true)}
                    >
                      绑定此电脑
                    </button>
                  )}
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>消息队列</strong>
                  <span>
                    入站 {overview.pendingIngress} · 入站失败 {overview.failedIngress} · 出站{" "}
                    {overview.pendingOutbound} · 出站失败 {overview.failedOutbound}
                  </span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.reconcileBots();
                        toast.success("已处理机器人队列");
                      }, "device")
                    }
                  >
                    <RefreshCw aria-hidden="true" />
                    立即处理队列
                  </button>
                </div>
              </div>
              <p className="muted small sp-note">
                同一机器人只应有一台活跃执行电脑，避免多实例随机消费平台事件。
              </p>
            </div>
          </section>

          <section className="card" aria-labelledby="bot-accounts-title">
            <div className="card-h">
              <MessageSquare aria-hidden="true" />
              <h2 id="bot-accounts-title">机器人账号</h2>
              <span className="spacer" />
              <span className="muted small">{overview.accounts.length} 个账号</span>
              {showAccountForm ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    setShowAccountForm(false);
                    setActionError(null);
                  }}
                >
                  <X aria-hidden="true" />
                  收起
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => setShowAccountForm(true)}
                >
                  <Plus aria-hidden="true" />
                  添加机器人
                </button>
              )}
            </div>
            <div className="card-b tight">
              {actionErrorNotice("accounts")}
              {overview.accounts.length === 0 ? (
                <EmptyState
                  icon={<Bot aria-hidden="true" />}
                  title="还没有机器人账号"
                  description="添加飞书或 QQ 机器人后，就可以在聊天里与主会话对话并接收任务通知。"
                  action={
                    !showAccountForm ? (
                      <button
                        type="button"
                        className="btn secondary sm"
                        onClick={() => setShowAccountForm(true)}
                      >
                        添加机器人
                      </button>
                    ) : undefined
                  }
                />
              ) : (
                overview.accounts.map((account) => (
                  <div className="row" key={account.id}>
                    <div className="row-main">
                      <strong>
                        {account.name || `${platformLabel(account.platform)}机器人`}
                        <span className="tagchip">{platformLabel(account.platform)}</span>
                      </strong>
                      <span>
                        {STATE_LABELS[account.state]} · 最近连接{" "}
                        {account.lastConnectedAt ? formatDate(account.lastConnectedAt) : "—"} ·
                        最近事件 {account.lastEventAt ? formatDate(account.lastEventAt) : "—"}
                      </span>
                      <span>
                        队列 入站 {account.ingressPending} · 出站 {account.outboundPending} · 失败{" "}
                        {account.outboundFailed}
                      </span>
                      {account.lastError && (
                        <span className="error-line small">最近错误：{account.lastError}</span>
                      )}
                    </div>
                    <div className="row-ctl">
                      <span className={`pill ${stateClass(account.state)}`}>
                        {STATE_LABELS[account.state]}
                      </span>
                      <button
                        type="button"
                        className="btn secondary sm"
                        disabled={busy}
                        onClick={() => void testAccount(account)}
                      >
                        测试连接
                      </button>
                      <MoreMenu
                        label={`${account.name || platformLabel(account.platform)} 的更多操作`}
                        items={accountMenu(account)}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>

            {showAccountForm && (
              <div className="card-b sp-account-form">
                {actionErrorNotice("accountForm")}
                <h3 className="sp-subhead">添加机器人</h3>
                <p className="muted small">
                  飞书使用官方 WebSocket；QQ 使用 Bot API v2
                  Intents。首次接入请先在平台创建应用并开通消息事件与发送消息权限。
                </p>
                <div className="sp-form-grid">
                  <label className="field">
                    <span>平台</span>
                    <Select
                      value={form.platform}
                      aria-label="机器人平台"
                      onChange={(event) =>
                        setForm((current) => ({
                          ...current,
                          platform: event.target.value as BotPlatform,
                        }))
                      }
                    >
                      <option value="feishu">飞书</option>
                      <option value="qq">QQ</option>
                    </Select>
                  </label>
                  <label className="field">
                    <span>名称</span>
                    <input
                      className="input"
                      value={form.name}
                      onChange={(event) =>
                        setForm((current) => ({ ...current, name: event.target.value }))
                      }
                      placeholder="例如 工作助手"
                    />
                  </label>
                  <label className="field">
                    <span>App ID</span>
                    <input
                      className="input"
                      value={form.appId}
                      onChange={(event) =>
                        setForm((current) => ({ ...current, appId: event.target.value }))
                      }
                      placeholder={form.platform === "feishu" ? "cli_0123456789abcdef" : "QQ AppID"}
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>凭据标识（系统安全存储）</span>
                    <input
                      className="input"
                      value={form.credentialProviderId}
                      onChange={(event) =>
                        setForm((current) => ({
                          ...current,
                          credentialProviderId: event.target.value,
                        }))
                      }
                      placeholder={defaultCredentialId(form.platform, form.appId || "app")}
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>{form.platform === "feishu" ? "App Secret" : "Client Secret"}</span>
                    <div className="input-affix">
                      <input
                        className="input"
                        type={secretVisible ? "text" : "password"}
                        value={form.secret}
                        onChange={(event) =>
                          setForm((current) => ({ ...current, secret: event.target.value }))
                        }
                        placeholder={bridge ? "写入系统安全存储" : "需开发凭据文件"}
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        className="ibtn"
                        aria-label={secretVisible ? "隐藏密钥" : "显示密钥"}
                        title={secretVisible ? "隐藏密钥" : "显示密钥"}
                        onClick={() => setSecretVisible((current) => !current)}
                      >
                        {secretVisible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                      </button>
                    </div>
                  </label>
                  {form.platform === "feishu" ? (
                    <>
                      <label className="field">
                        <span>API 域名（可选）</span>
                        <input
                          className="input"
                          value={form.domain}
                          onChange={(event) =>
                            setForm((current) => ({ ...current, domain: event.target.value }))
                          }
                          placeholder="https://open.feishu.cn"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        <span>机器人 Open ID（群聊 @ 校验）</span>
                        <input
                          className="input"
                          value={form.botUserId}
                          onChange={(event) =>
                            setForm((current) => ({ ...current, botUserId: event.target.value }))
                          }
                          placeholder="ou_xxx，建议填写"
                          spellCheck={false}
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <label className="field">
                        <span>API Base（可选）</span>
                        <input
                          className="input"
                          value={form.apiBase}
                          onChange={(event) =>
                            setForm((current) => ({ ...current, apiBase: event.target.value }))
                          }
                          placeholder="https://api.bot.qq.com"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        <span>Token Base（可选）</span>
                        <input
                          className="input"
                          value={form.tokenBaseUrl}
                          onChange={(event) =>
                            setForm((current) => ({
                              ...current,
                              tokenBaseUrl: event.target.value,
                            }))
                          }
                          placeholder="https://bots.qq.com"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        <span>Intents（可选）</span>
                        <input
                          className="input"
                          value={form.intents}
                          onChange={(event) =>
                            setForm((current) => ({ ...current, intents: event.target.value }))
                          }
                          placeholder="默认群聊与单聊事件"
                          inputMode="numeric"
                        />
                      </label>
                    </>
                  )}
                </div>
                <div className="sp-actions">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void saveAccount()}
                    disabled={busy}
                  >
                    {busy ? "保存中…" : "保存机器人"}
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => {
                      setShowAccountForm(false);
                      setActionError(null);
                    }}
                  >
                    取消
                  </button>
                  {!bridge && (
                    <span className="muted small">
                      本地 Web 无法写入系统安全存储；请设置 AGENT_IN_BOX_BOT_CREDENTIALS_FILE
                      或从桌面应用配置。
                    </span>
                  )}
                </div>
              </div>
            )}
          </section>

          <section className="card" aria-labelledby="bot-identity-title">
            <div className="card-h">
              <Users aria-hidden="true" />
              <h2 id="bot-identity-title">身份绑定</h2>
              <span className="spacer" />
              <button
                type="button"
                className="btn secondary sm"
                onClick={() => void generateCode()}
                disabled={busy}
              >
                <KeyRound aria-hidden="true" />
                生成一次性绑定码
              </button>
            </div>
            <div className="card-b tight">
              {actionErrorNotice("identity")}
              {accessCode ? (
                <div className="sp-code-box">
                  <div>
                    <strong>一次性绑定码</strong>
                    <code className="inline">{accessCode.code}</code>
                  </div>
                  <span className="muted small">
                    有效期至 {formatDate(accessCode.expiresAt)}。在与机器人的单聊中发送 /bind
                    &lt;绑定码&gt;。
                  </span>
                </div>
              ) : (
                <p className="muted small sp-note">
                  生成绑定码后在单聊中发送
                  /bind，即可把平台身份绑定到本机管理员；平台用户仍必须通过白名单或绑定码授权。
                </p>
              )}

              {overview.identities.length === 0 ? (
                <EmptyState
                  icon={<Users aria-hidden="true" />}
                  title="还没有绑定平台用户"
                  description="绑定后，平台用户才能通过机器人发起任务或接收通知。"
                />
              ) : (
                overview.identities.map((identity) => (
                  <div className="row" key={identity.id}>
                    <div className="row-main">
                      <strong>{identity.displayName || identity.platformUserId}</strong>
                      <span>
                        {platformLabel(identity.platform)} ·{" "}
                        {identity.role === "admin" ? "管理员" : "只读成员"} · 最近活跃{" "}
                        {formatDate(identity.lastSeenAt)}
                      </span>
                    </div>
                    <div className="row-ctl">
                      <span className={`pill ${identity.bound ? "ok" : "warn"}`}>
                        {identity.bound ? "已授权" : "未授权"}
                      </span>
                      <MoreMenu
                        label={`${identity.displayName || identity.platformUserId} 的绑定操作`}
                        items={[
                          {
                            id: "remove-identity",
                            label: "移除绑定",
                            description: "该用户将不能再发起管理操作",
                            icon: Trash2,
                            danger: true,
                            onSelect: () => openPending({ kind: "remove-identity", identity }),
                          },
                        ]}
                      />
                    </div>
                  </div>
                ))
              )}

              <div className="sp-form-grid sp-form-block">
                <label className="field">
                  <span>平台</span>
                  <Select
                    value={identityForm.platform}
                    aria-label="身份所属平台"
                    onChange={(event) =>
                      setIdentityForm((current) => ({
                        ...current,
                        platform: event.target.value as BotPlatform,
                      }))
                    }
                  >
                    <option value="feishu">飞书</option>
                    <option value="qq">QQ</option>
                  </Select>
                </label>
                <label className="field">
                  <span>平台用户 ID</span>
                  <input
                    className="input"
                    value={identityForm.platformUserId}
                    onChange={(event) =>
                      setIdentityForm((current) => ({
                        ...current,
                        platformUserId: event.target.value,
                      }))
                    }
                    placeholder="例如 ou_xxx"
                  />
                </label>
                <label className="field">
                  <span>显示名称（可选）</span>
                  <input
                    className="input"
                    value={identityForm.displayName}
                    onChange={(event) =>
                      setIdentityForm((current) => ({
                        ...current,
                        displayName: event.target.value,
                      }))
                    }
                    placeholder="例如 张三"
                  />
                </label>
                <label className="field">
                  <span>角色</span>
                  <Select
                    value={identityForm.role}
                    aria-label="平台用户角色"
                    onChange={(event) =>
                      setIdentityForm((current) => ({
                        ...current,
                        role: event.target.value as "admin" | "member",
                      }))
                    }
                  >
                    <option value="admin">管理员</option>
                    <option value="member">只读成员</option>
                  </Select>
                </label>
              </div>
              <div className="sp-actions">
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => void saveIdentity()}
                  disabled={busy}
                >
                  添加用户
                </button>
              </div>
            </div>
          </section>

          <section className="card" aria-labelledby="bot-chat-title">
            <div className="card-h">
              <ListChecks aria-hidden="true" />
              <h2 id="bot-chat-title">群聊白名单</h2>
              <span className="spacer" />
              <span className="muted small">{overview.chats.length} 个会话</span>
            </div>
            <div className="card-b tight">
              {actionErrorNotice("chats")}
              <p className="muted small sp-note">
                单聊由已绑定用户授权；群聊必须显式加入白名单。未授权群消息会被静默忽略，避免机器人在无关群中响应。
              </p>
              {overview.chats.length === 0 ? (
                <EmptyState
                  icon={<ListChecks aria-hidden="true" />}
                  title="还没有白名单会话"
                  description="把需要响应的群聊加入白名单后，机器人才会在这些群里工作。"
                />
              ) : (
                overview.chats.map((chat) => (
                  <div className="row" key={chat.id}>
                    <div className="row-main">
                      <strong>{chat.title || chat.conversationId}</strong>
                      <span>
                        {platformLabel(chat.platform)} · {chat.kind === "group" ? "群聊" : "单聊"} ·{" "}
                        {chat.projectId ? "已绑定默认项目" : "未绑定默认项目"} · 最近活跃{" "}
                        {formatDate(chat.lastSeenAt)}
                      </span>
                    </div>
                    <div className="row-ctl">
                      <span className={`pill ${chat.allowed ? "ok" : "warn"}`}>
                        {chat.kind === "p2p"
                          ? chat.allowed
                            ? "身份已授权"
                            : "等待身份绑定"
                          : chat.allowed
                            ? "已允许"
                            : "已拒绝"}
                      </span>
                      {chat.kind === "group" && (
                        <button
                          type="button"
                          className="btn secondary sm"
                          onClick={() => void toggleChat(chat)}
                        >
                          {chat.allowed ? "移出白名单" : "加入白名单"}
                        </button>
                      )}
                      <MoreMenu
                        label={`${chat.title || chat.conversationId} 的白名单操作`}
                        items={[
                          {
                            id: "remove-chat",
                            label: "删除白名单",
                            description: "机器人将不再响应这个会话",
                            icon: Trash2,
                            danger: true,
                            onSelect: () => openPending({ kind: "remove-chat", chat }),
                          },
                        ]}
                      />
                    </div>
                  </div>
                ))
              )}

              <div className="sp-form-grid sp-form-block">
                <label className="field">
                  <span>平台</span>
                  <Select
                    value={chatForm.platform}
                    aria-label="白名单平台"
                    onChange={(event) =>
                      setChatForm((current) => ({
                        ...current,
                        platform: event.target.value as BotPlatform,
                      }))
                    }
                  >
                    <option value="feishu">飞书</option>
                    <option value="qq">QQ</option>
                  </Select>
                </label>
                <label className="field">
                  <span>会话 ID</span>
                  <input
                    className="input"
                    value={chatForm.conversationId}
                    onChange={(event) =>
                      setChatForm((current) => ({
                        ...current,
                        conversationId: event.target.value,
                      }))
                    }
                    placeholder="飞书 chat_id / QQ group_openid"
                  />
                </label>
                <label className="field">
                  <span>会话类型</span>
                  <Select
                    value={chatForm.kind}
                    aria-label="白名单会话类型"
                    onChange={(event) =>
                      setChatForm((current) => ({
                        ...current,
                        kind: event.target.value as "p2p" | "group",
                      }))
                    }
                  >
                    <option value="group">群聊</option>
                    <option value="p2p">单聊</option>
                  </Select>
                </label>
                <label className="field">
                  <span>标题（可选）</span>
                  <input
                    className="input"
                    value={chatForm.title}
                    onChange={(event) =>
                      setChatForm((current) => ({ ...current, title: event.target.value }))
                    }
                    placeholder="方便识别的名称"
                  />
                </label>
                <label className="field">
                  <span>默认项目 ID（可选）</span>
                  <input
                    className="input"
                    value={chatForm.projectId}
                    onChange={(event) =>
                      setChatForm((current) => ({ ...current, projectId: event.target.value }))
                    }
                    placeholder="不填则在主会话中处理"
                  />
                </label>
              </div>
              <div className="sp-actions">
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => void saveChat()}
                  disabled={busy}
                >
                  保存白名单
                </button>
              </div>
            </div>
          </section>

          <section className="card" aria-labelledby="bot-capability-title">
            <div className="card-h">
              <ShieldCheck aria-hidden="true" />
              <h2 id="bot-capability-title">平台能力</h2>
            </div>
            <div className="card-b tight">
              {overview.platforms.map((platform) => (
                <div className="row" key={platform.platform}>
                  <div className="row-main">
                    <strong>{platformLabel(platform.platform)}</strong>
                    <span>{platform.notes.join("；")}</span>
                  </div>
                  <div className="row-ctl sp-caps">
                    {CAPABILITIES.map((capability) => {
                      const supported = platform[capability.key];
                      return (
                        <span
                          key={capability.key}
                          className={`sp-cap ${supported ? "ok" : "off"}`}
                          title={`${capability.label}：${supported ? "支持" : "不支持"}`}
                        >
                          {supported ? "支持" : "不支持"}
                          {capability.label}
                        </span>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="card" aria-labelledby="bot-diagnostics-title">
            <div className="card-h">
              <Activity aria-hidden="true" />
              <h2 id="bot-diagnostics-title">最近活动</h2>
            </div>
            <div className="card-b">
              <div className="sp-diag-grid">
                <div>
                  <h3 className="sp-subhead">最近入站事件</h3>
                  {overview.recentEvents.length === 0 ? (
                    <p className="muted small">暂无入站事件。</p>
                  ) : (
                    <div className="sp-event-list">
                      {overview.recentEvents.map((event) => (
                        <div className="sp-event" key={event.dedupKey}>
                          <div>
                            <strong>
                              {platformLabel(event.platform)} · {INGRESS_LABELS[event.state]}
                            </strong>
                            <span className="muted xs">尝试 {event.attempts} 次</span>
                            <p className="muted small">{event.text.slice(0, 120)}</p>
                            {event.lastError && (
                              <span className="error-line small">
                                {event.lastError.slice(0, 200)}
                              </span>
                            )}
                          </div>
                          <span className="muted xs">{formatDate(event.receivedAt)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <h3 className="sp-subhead">最近 Router 回合</h3>
                  {overview.recentTurns.length === 0 ? (
                    <p className="muted small">暂无 Router 回合。</p>
                  ) : (
                    <div className="sp-event-list">
                      {overview.recentTurns.map((turn) => (
                        <div className="sp-event" key={turn.id}>
                          <div>
                            <strong>{TURN_LABELS[turn.status]}</strong>
                            <p className="muted small">{turn.userText.slice(0, 120)}</p>
                            {turn.errorMessage && (
                              <span className="error-line small">
                                {turn.errorMessage.slice(0, 200)}
                              </span>
                            )}
                          </div>
                          <span className="muted xs">{formatDate(turn.createdAt)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>
        </>
      ) : loadError ? null : (
        <section className="card">
          <EmptyState
            icon={<Bot aria-hidden="true" />}
            title="机器人状态不可用"
            description="重新读取后可以继续配置飞书与 QQ 机器人。"
            action={
              <button type="button" className="btn secondary sm" onClick={() => void reload()}>
                重新读取
              </button>
            }
          />
        </section>
      )}

      {pending && (
        <ConfirmDialog
          open
          {...dialogCopy(pending)}
          busy={busy}
          error={dialogError}
          onConfirm={() => void confirmPending()}
          onCancel={() => {
            setPending(null);
            setDialogError(null);
          }}
        >
          {pending.kind === "test-message" && (
            <label className="field">
              <span>测试会话 ID</span>
              <input
                className="input"
                value={testMessages[pending.account.id] ?? ""}
                onChange={(event) => {
                  setDialogError(null);
                  setTestMessages((current) => ({
                    ...current,
                    [pending.account.id]: event.target.value,
                  }));
                }}
                placeholder={
                  pending.account.platform === "qq"
                    ? "c2c:<openid> 或 group:<openid>"
                    : "oc_xxx chat_id"
                }
              />
            </label>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

function platformLabel(platform: BotPlatform): string {
  return platform === "feishu" ? "飞书" : "QQ";
}

function defaultCredentialId(platform: BotPlatform, appId: string): string {
  const suffix = appId
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 24);
  return `bot-${platform}-${suffix}`.slice(0, 40);
}

function stateClass(state: BotRuntimeState): string {
  if (state === "connected") return "ok";
  if (state === "degraded" || state === "connecting") return "warn";
  if (state === "disconnected") return "warn";
  return "";
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) return error.message;
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) return error.message;
  return "操作没有完成，请检查网络连接或控制平面状态后重试";
}
