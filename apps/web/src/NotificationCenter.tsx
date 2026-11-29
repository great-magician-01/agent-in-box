import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DesktopBridge,
  NotificationCenterView,
  NotificationRecord,
} from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "./api";
import { formatDate } from "./format";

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

  useEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);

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
        }
      } while (queuedRefresh.current);
    } finally {
      inFlight.current = false;
    }
  }, [bridge]);

  useEffect(() => subscribeTaskEvents(() => void reload()), [reload]);

  useEffect(() => {
    const timer = window.setInterval(() => void reload(), 15_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  useEffect(() => {
    if (!bridge) return;
    return bridge.notifications.onClick(() => onOpenRef.current());
  }, [bridge]);

  const markRead = useCallback(
    async (id: string): Promise<void> => {
      await api.markNotificationRead(id);
      await reload();
    },
    [reload],
  );

  const dismiss = useCallback(
    async (id: string): Promise<void> => {
      await api.dismissNotification(id);
      await reload();
    },
    [reload],
  );

  const markAllRead = useCallback(async (): Promise<void> => {
    await api.markAllNotificationsRead();
    await reload();
  }, [reload]);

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
  router: "Router",
  bot: "机器人",
  system: "系统",
};

interface NotificationCenterProps {
  state: NotificationCenterState;
  onNavigate(view: string, entityId?: string): void;
}

export function NotificationCenter({
  state,
  onNavigate,
}: NotificationCenterProps): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const items = state.view?.items ?? [];
  const visible = items;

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

  return (
    <section className="panel notifications-panel" aria-labelledby="notifications-title">
      <div className="panel-heading">
        <div>
          <h2 id="notifications-title">通知列表</h2>
        </div>
        <div className="action-row">
          <label className="toggle">
            <input
              type="checkbox"
              checked={state.unreadOnly}
              onChange={(event) => state.setUnreadOnly(event.target.checked)}
            />
            <span>只看未读</span>
          </label>
          <button
            type="button"
            className="secondary"
            disabled={busy || (state.view?.unreadCount ?? 0) === 0}
            onClick={() => void run(state.markAllRead)}
          >
            全部标为已读
          </button>
        </div>
      </div>
      <p className="muted small">任务、审批、Worker、VM 和系统消息统一汇总在这里。</p>
      {state.error && <div className="notice">{state.error}</div>}
      {visible.length === 0 ? (
        <p className="muted">暂无通知。</p>
      ) : (
        <ul className="notification-list" aria-live="polite">
          {visible.map((item) => (
            <li
              key={item.id}
              className={`notification-item ${item.severity} ${item.readAt ? "read" : ""}`}
            >
              <div className="notification-title">
                <span className={`pill ${severityTone(item.severity)}`}>
                  {KIND_LABELS[item.kind]}
                </span>
                <strong>{item.title}</strong>
                {!item.readAt && <span className="dot live" aria-label="未读" />}
              </div>
              <p>{item.body}</p>
              <div className="notification-meta">
                <span className="muted small">{formatDate(item.createdAt)}</span>
                <div className="action-row">
                  {item.taskId && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onNavigate("tasks", item.taskId ?? undefined)}
                    >
                      查看任务
                    </button>
                  )}
                  {item.projectId && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onNavigate("projects", item.projectId ?? undefined)}
                    >
                      查看项目
                    </button>
                  )}
                  {item.vmId && (
                    <button type="button" className="link-button" onClick={() => onNavigate("vms")}>
                      查看 VM
                    </button>
                  )}
                  {item.workerId && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onNavigate("session", item.workerId ?? undefined)}
                    >
                      查看 Worker
                    </button>
                  )}
                  {!item.readAt && (
                    <button
                      type="button"
                      className="link-button"
                      disabled={busy}
                      onClick={() => void run(() => state.markRead(item.id))}
                    >
                      标为已读
                    </button>
                  )}
                  <button
                    type="button"
                    className="link-button"
                    disabled={busy}
                    onClick={() => void run(() => state.dismiss(item.id))}
                  >
                    移除
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function severityTone(severity: NotificationRecord["severity"]): "ok" | "warn" | "bad" | "live" {
  switch (severity) {
    case "success":
      return "ok";
    case "danger":
      return "bad";
    case "warning":
      return "warn";
    default:
      return "live";
  }
}
