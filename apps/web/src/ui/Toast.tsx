import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";

export type ToastKind = "success" | "error" | "info";

export interface ToastOptions {
  kind?: ToastKind;
  title?: string;
  description?: string;
  /** Milliseconds before the toast closes itself; 0 keeps it until dismissed. */
  durationMs?: number;
  action?: { label: string; onSelect(): void };
}

interface ToastItem extends ToastOptions {
  id: string;
  kind: ToastKind;
}

export interface ToastApi {
  show(options: ToastOptions): string;
  success(message: string, options?: Omit<ToastOptions, "kind" | "title">): string;
  error(message: string, options?: Omit<ToastOptions, "kind" | "title">): string;
  info(message: string, options?: Omit<ToastOptions, "kind" | "title">): string;
  dismiss(id: string): void;
}

const MAX_VISIBLE = 4;
const DEFAULT_DURATION: Record<ToastKind, number> = { success: 4000, info: 6000, error: 10000 };

// Outside a provider (a component rendered alone in a test) every call is a
// no-op, so screens never need to guard their feedback.
const NOOP: ToastApi = {
  show: () => "",
  success: () => "",
  error: () => "",
  info: () => "",
  dismiss: () => undefined,
};

const ToastContext = createContext<ToastApi>(NOOP);

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

/**
 * Short-lived feedback for results that have no natural place next to the
 * control that caused them. Validation and field errors stay inline; this is
 * for "it worked" and for background operations the user cannot see.
 */
export function ToastProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [items, setItems] = useState<ToastItem[]>([]);
  const sequence = useRef(0);

  const dismiss = useCallback((id: string): void => {
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);

  const show = useCallback((options: ToastOptions): string => {
    const id = `toast-${++sequence.current}`;
    const kind = options.kind ?? "info";
    setItems((current) => [...current.slice(-(MAX_VISIBLE - 1)), { ...options, id, kind }]);
    return id;
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      show,
      dismiss,
      success: (message, options) => show({ ...options, kind: "success", title: message }),
      error: (message, options) => show({ ...options, kind: "error", title: message }),
      info: (message, options) => show({ ...options, kind: "info", title: message }),
    }),
    [show, dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(<ToastRegion items={items} onDismiss={dismiss} />, document.body)}
    </ToastContext.Provider>
  );
}

function ToastRegion({
  items,
  onDismiss,
}: {
  items: readonly ToastItem[];
  onDismiss(id: string): void;
}): React.JSX.Element {
  return (
    <div className="toast-region" aria-label="操作提示">
      {items.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function ToastCard({
  item,
  onDismiss,
}: {
  item: ToastItem;
  onDismiss(id: string): void;
}): React.JSX.Element {
  // A toast with an action waits for the user; it must not disappear while
  // they decide. Auto-dismissing toasts pause while hovered or focused.
  const duration = item.action ? 0 : (item.durationMs ?? DEFAULT_DURATION[item.kind]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const remaining = useRef(duration);

  useEffect(() => {
    remaining.current = duration;
  }, [duration, item.id]);

  useEffect(() => {
    if (duration <= 0 || paused) return;
    const startedAt = Date.now();
    const timer = window.setTimeout(() => onDismiss(item.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt));
    };
  }, [item.id, duration, paused, onDismiss]);

  const Icon =
    item.kind === "success" ? CheckCircle2 : item.kind === "error" ? AlertTriangle : Info;
  return (
    <div
      className={`toast ${item.kind}`}
      role={item.kind === "error" ? "alert" : "status"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocused(false);
        }
      }}
    >
      <Icon aria-hidden="true" />
      <div className="toast-text">
        {item.title ? <strong>{item.title}</strong> : null}
        {item.description ? <span>{item.description}</span> : null}
      </div>
      {item.action ? (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            onDismiss(item.id);
            item.action?.onSelect();
          }}
        >
          {item.action.label}
        </button>
      ) : null}
      <button
        type="button"
        className="toast-close"
        aria-label="关闭提示"
        onClick={() => onDismiss(item.id)}
      >
        <X aria-hidden="true" />
      </button>
    </div>
  );
}
