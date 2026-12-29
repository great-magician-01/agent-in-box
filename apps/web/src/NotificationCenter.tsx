import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DesktopBridge,
  NotificationCenterView,
  NotificationRecord,
} from "@agent-in-box/protocol";
import {
  ArrowUpRight,
  Bell,
  BellOff,
  Bot,
  Check,
  CheckCheck,
  Gauge,
  ListChecks,
  MessageSquare,
  Monitor,
  RefreshCw,
  Route,
  ShieldAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { api, subscribeTaskEvents } from "./api";
import { EmptyState, ErrorState, LoadingState, MoreMenu, Page, PageBody, PageHead } from "./ui";

export interface NotificationCenterState {
  view: NotificationCenterView | null;
  error: string | null;
  reload: () => Promise<void>;
  markRead: (id: string) => Promise<void>;
  dismiss: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  unreadOnly: boolean;
  setUnreadOnly: (value: boolean) => void;
}

const NOTIFIED_STORAGE_KEY = "agent-in-box:notified-notifications";
const NOTIFICATION_RETRY_INITIAL_MS = 2_000;
const NOTIFICATION_RETRY_MAX_MS = 5_000;

function readNotified(): Set<string> {
  try {
    const raw = window.localStorage.getItem(NOTIFIED_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function writeNotified(ids: Set<string>): void {
  try {
    window.localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify([...ids].slice(-400)));
  } catch {
    // Notification de-duplication is best-effort when storage is unavailable.
  }
}

export function useNotificationCenter(
  bridge: DesktopBridge | null,
  onOpen: () => void,
): NotificationCenterState {
  const [view, setView] = useState<NotificationCenterView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const unreadOnlyRef = useRef(false);
  const notifiedRef = useRef<Set<string>>(readNotified());
  const onOpenRef = useRef(onOpen);
  const inFlight = useRef(false);
  const queuedRefresh = useRef(false);
  const initialLoad = useRef(true);
  const mountedRef = useRef(true);
  const retryTimerRef = useRef<number | null>(null);
  const retryDelayRef = useRef(NOTIFICATION_RETRY_INITIAL_MS);
  const reloadRef = useRef<() => Promise<void>>(async () => undefined);

  const clearRetryTimer = useCallback((): void => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const scheduleRetry = useCallback((): void => {
    if (!mountedRef.current || retryTimerRef.current !== null) return;
    const delay = retryDelayRef.current;
    retryDelayRef.current = Math.min(NOTIFICATION_RETRY_MAX_MS, delay * 2);
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      void reloadRef.current();
    }, delay);
  }, []);

  useEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  const reload = useCallback(async (): Promise<void> => {
    if (inFlight.current) {
      // A refresh requested while a request is in flight must run afterwards,
      // otherwise an event that arrives mid-request is never reflected.
      queuedRefresh.current = true;
      return;
    }
    inFlight.current = true;
    try {
      do {
        queuedRefresh.current = false;
        const filter = unreadOnlyRef.current;
        try {
          // Filtering happens on the server so an old unread item outside the
          // latest window is still reachable.
          const next = await api.notifications({ limit: 80, unreadOnly: filter });
          if (unreadOnlyRef.current !== filter) {
            queuedRefresh.current = true;
            continue;
          }
          setView(next);
          setError(null);
          clearRetryTimer();
          retryDelayRef.current = NOTIFICATION_RETRY_INITIAL_MS;
          if (initialLoad.current) {
            // Do not replay historical unread items as native notifications
            // when the UI starts; only events after this first snapshot alert.
            initialLoad.current = false;
            for (const item of next.items) notifiedRef.current.add(item.id);
            writeNotified(notifiedRef.current);
          } else {
            maybeNotify(bridge, next.items, notifiedRef.current);
          }
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
          scheduleRetry();
        }
      } while (queuedRefresh.current);
    } finally {
      inFlight.current = false;
    }
  }, [bridge, clearRetryTimer, scheduleRetry]);

  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  // Notification topics are pushed only to this subscription; other pages keep
  // using their own topic filters and reconnect full-sync keeps this fresh.
  useEffect(
    () => subscribeTaskEvents(() => void reload(), undefined, { topics: ["notification"] }),
    [reload],
  );

  useEffect(() => {
    if (!bridge) return;
    return bridge.notifications.onClick(() => onOpenRef.current());
  }, [bridge]);

  const markRead = useCallback(
    async (id: string): Promise<void> => {
      try {
        await api.markNotificationRead(id);
        await reload();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        scheduleRetry();
      }
    },
    [reload, scheduleRetry],
  );

  const dismiss = useCallback(
    async (id: string): Promise<void> => {
      try {
        await api.dismissNotification(id);
        await reload();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        scheduleRetry();
      }
    },
    [reload, scheduleRetry],
  );

  const markAllRead = useCallback(async (): Promise<void> => {
    try {
      await api.markAllNotificationsRead();
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      scheduleRetry();
    }
  }, [reload, scheduleRetry]);

  useEffect(() => {
    unreadOnlyRef.current = unreadOnly;
    void reload();
  }, [unreadOnly, reload]);

  const changeUnreadOnly = useCallback((value: boolean): void => {
    setUnreadOnly(value);
  }, []);

  return {
    view,
    error,
    reload,
    markRead,
    dismiss,
    markAllRead,
    unreadOnly,
    setUnreadOnly: changeUnreadOnly,
  };
}

function maybeNotify(
  bridge: DesktopBridge | null,
  items: NotificationRecord[],
  notified: Set<string>,
): void {
  if (!bridge) return;
  const unread = items
    .filter((item) => item.readAt === null)
    .slice(0, 3)
    .reverse();
  let changed = false;
  for (const item of unread) {
    if (notified.has(item.id)) continue;
    notified.add(item.id);
    changed = true;
    void bridge.notifications
      .show({ notificationId: item.id, title: item.title, body: item.body })
      .catch(() => undefined);
  }
  if (changed) {
    for (const id of [...notified].slice(0, Math.max(0, notified.size - 400))) {
      notified.delete(id);
    }
    try {
      window.localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify([...notified]));
    } catch {
      // Ignore storage failures.
    }
  }
}

const KIND_LABELS: Record<NotificationRecord["kind"], string> = {
  task: "任务",
  approval: "审批",
  worker: "Worker",
  vm: "虚拟机",
  resource: "资源",
  router: "路由",
  bot: "机器人",
  system: "系统",
};

const KIND_ICONS: Record<NotificationRecord["kind"], LucideIcon> = {
  task: ListChecks,
  approval: ShieldAlert,
  worker: Bot,
  vm: Monitor,
  resource: Gauge,
  router: Route,
  bot: MessageSquare,
  system: Bell,
};

type NotificationFilter = "all" | "unread" | "approval" | "task" | "system";

interface FilterOption {
  id: NotificationFilter;
  label: string;
}

const FILTERS: readonly FilterOption[] = [
  { id: "all", label: "全部" },
  { id: "unread", label: "未读" },
  { id: "approval", label: "审批" },
  { id: "task", label: "任务" },
  { id: "system", label: "系统" },
];

interface NotificationTarget {
  view: string;
  entityId?: string;
  label: string;
}

interface NotificationGroup {
  key: string;
  label: string;
  items: NotificationRecord[];
}

interface NotificationCenterProps {
  state: NotificationCenterState;
  onNavigate(view: string, entityId?: string): void;
}

export function NotificationCenter({
  state,
  onNavigate,
}: NotificationCenterProps): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<NotificationFilter>(() =>
    state.unreadOnly ? "unread" : "all",
  );
  const items = state.view?.items ?? [];
  const unreadCount = state.view?.unreadCount ?? 0;
  const visible = items.filter((item) => matchesFilter(item, filter));
  const groups = groupNotifications(visible);

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    try {
      await action();
    } catch {
      // The hook surfaces the error in state.error.
    } finally {
      setBusy(false);
    }
  }

  function selectFilter(next: NotificationFilter): void {
    setFilter(next);
    state.setUnreadOnly(next === "unread");
  }

  const emptyTitle =
    filter === "unread" ? "没有未读通知" : filter === "all" ? "暂无通知" : "这个分类没有通知";
  const emptyDescription =
    filter === "unread"
      ? "所有通知都已读，新的任务和审批消息会出现在这里。"
      : filter === "all"
        ? "任务、审批、Worker、虚拟机和系统消息都会汇总在这里。"
        : "切换到「全部」查看其他通知。";

  return (
    <section className="notification-center" aria-label="通知">
      <Page className="narrow notifications-page">
        <PageHead
          title="通知"
          sub="任务、审批、Worker、虚拟机和系统消息"
          actions={
            <>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void run(state.reload)}
              >
                <RefreshCw aria-hidden="true" />
                刷新
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || unreadCount === 0}
                onClick={() => void run(state.markAllRead)}
              >
                <CheckCheck aria-hidden="true" />
                {busy ? "处理中…" : "全部标为已读"}
              </button>
            </>
          }
        />

        <div className="chips notif-filters" role="group" aria-label="通知筛选">
          {FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="chip"
              aria-pressed={filter === option.id}
              onClick={() => selectFilter(option.id)}
            >
              {option.label}
              {option.id === "unread" && state.view && (
                <span className="count">{state.view.unreadCount}</span>
              )}
              {option.id === "all" && state.view && !state.unreadOnly && (
                <span className="count">{items.length}</span>
              )}
            </button>
          ))}
        </div>

        <PageBody className="notif-body" aria-live="polite">
          {state.error && (
            <ErrorState
              title="通知没有完成"
              message={state.error}
              onRetry={() => void state.reload()}
            />
          )}

          {state.view === null ? (
            state.error ? null : (
              <LoadingState label="正在加载通知…" />
            )
          ) : visible.length === 0 ? (
            <EmptyState
              icon={<BellOff aria-hidden="true" />}
              title={emptyTitle}
              description={emptyDescription}
              action={
                filter !== "all" ? (
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => selectFilter("all")}
                  >
                    查看全部
                  </button>
                ) : undefined
              }
            />
          ) : (
            groups.map((group) => (
              <section
                key={group.key}
                className="notif-group"
                aria-labelledby={"notif-day-" + group.key}
              >
                <h2 className="section-title" id={"notif-day-" + group.key}>
                  {group.label}
                </h2>
                <ul className="ngroup">
                  {group.items.map((item) => (
                    <NotificationRow
                      key={item.id}
                      item={item}
                      busy={busy}
                      onNavigate={onNavigate}
                      onMarkRead={() => void run(() => state.markRead(item.id))}
                      onDismiss={() => void run(() => state.dismiss(item.id))}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </PageBody>
      </Page>
    </section>
  );
}

interface NotificationRowProps {
  item: NotificationRecord;
  busy: boolean;
  onNavigate(view: string, entityId?: string): void;
  onMarkRead(): void;
  onDismiss(): void;
}

function NotificationRow({
  item,
  busy,
  onNavigate,
  onMarkRead,
  onDismiss,
}: NotificationRowProps): React.JSX.Element {
  const Icon = KIND_ICONS[item.kind];
  const tone = notificationTone(item.severity, item.kind);
  const targets = notificationTargets(item);
  const mainTarget = targets[0] ?? null;
  const extraTargets = targets.slice(1);
  const menuItems = extraTargets.map((target, index) => ({
    id: item.id + "-target-" + index,
    label: target.label,
    icon: ArrowUpRight,
    onSelect: () => onNavigate(target.view, target.entityId),
  }));

  return (
    <li className={cx("nitem", !item.readAt && "unread")}>
      <span className={cx("n-ic", tone)} aria-hidden="true">
        <Icon />
      </span>
      <div className="n-main">
        <h3>
          {!item.readAt && <span className="dot run" role="img" aria-label="未读" />}
          <span>{item.title}</span>
        </h3>
        {item.body && <p>{item.body}</p>}
        <div className="n-time">
          {formatRelativeTime(item.createdAt)} · {KIND_LABELS[item.kind]}
        </div>
      </div>
      <div className="n-act">
        {mainTarget && (
          <button
            type="button"
            className="secondary sm"
            onClick={() => onNavigate(mainTarget.view, mainTarget.entityId)}
          >
            {mainTarget.label}
          </button>
        )}
        {menuItems.length > 0 && <MoreMenu items={menuItems} label="更多跳转" />}
        {!item.readAt && (
          <button
            type="button"
            className="ghost sm"
            disabled={busy}
            aria-label={"将「" + item.title + "」标为已读"}
            onClick={onMarkRead}
          >
            <Check aria-hidden="true" />
            标为已读
          </button>
        )}
        <button
          type="button"
          className="ghost sm"
          disabled={busy}
          aria-label={"忽略「" + item.title + "」"}
          onClick={onDismiss}
        >
          <X aria-hidden="true" />
          忽略
        </button>
      </div>
    </li>
  );
}

function matchesFilter(item: NotificationRecord, filter: NotificationFilter): boolean {
  switch (filter) {
    case "unread":
      return item.readAt === null;
    case "approval":
      return item.kind === "approval";
    case "task":
      return item.kind === "task";
    case "system":
      return (
        item.kind === "system" ||
        item.kind === "vm" ||
        item.kind === "resource" ||
        item.kind === "router" ||
        item.kind === "bot"
      );
    default:
      return true;
  }
}

function notificationTargets(item: NotificationRecord): NotificationTarget[] {
  const targets: NotificationTarget[] = [];
  if (item.taskId) {
    targets.push({ view: "tasks", entityId: item.taskId, label: "查看任务" });
  }
  if (item.workerId) {
    targets.push({ view: "session", entityId: item.workerId, label: "查看 Worker" });
  }
  if (item.vmId) {
    targets.push({ view: "vms", label: "查看虚拟机" });
  }
  if (item.projectId) {
    targets.push({ view: "projects", entityId: item.projectId, label: "查看项目" });
  }
  return targets;
}

function notificationTone(
  severity: NotificationRecord["severity"],
  kind: NotificationRecord["kind"],
): "ok" | "warn" | "bad" | "accent" | null {
  switch (severity) {
    case "success":
      return "ok";
    case "warning":
      return "warn";
    case "danger":
      return "bad";
    default:
      return kind === "vm" || kind === "worker" || kind === "router" || kind === "bot"
        ? "accent"
        : null;
  }
}

function groupNotifications(items: NotificationRecord[]): NotificationGroup[] {
  const today: NotificationRecord[] = [];
  const yesterday: NotificationRecord[] = [];
  const older: NotificationRecord[] = [];
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  for (const item of items) {
    const time = new Date(item.createdAt).getTime();
    if (!Number.isFinite(time) || time < yesterdayStart) {
      older.push(item);
    } else if (time < todayStart) {
      yesterday.push(item);
    } else {
      today.push(item);
    }
  }
  return [
    { key: "today", label: "今天", items: today },
    { key: "yesterday", label: "昨天", items: yesterday },
    { key: "older", label: "更早", items: older },
  ].filter((group) => group.items.length > 0);
}

function formatRelativeTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  if (diff >= 0 && diff < 60_000) return "刚刚";
  if (diff >= 0 && diff < 3_600_000) return Math.floor(diff / 60_000) + " 分钟前";
  if (sameDay(date, now)) {
    return diff >= 0
      ? Math.max(1, Math.floor(diff / 3_600_000)) + " 小时前"
      : "今天 " + clock(date);
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return "昨天 " + clock(date);
  if (date.getFullYear() === now.getFullYear()) {
    return date.getMonth() + 1 + " 月 " + date.getDate() + " 日";
  }
  return date.getFullYear() + " 年 " + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
}

function sameDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function clock(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return hours + ":" + minutes;
}

function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}
