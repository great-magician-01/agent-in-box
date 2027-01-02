import { useCallback, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../useModalFocus";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** True while the confirmed operation is running. */
  busy?: boolean;
  busyLabel?: string;
  /** Reported inside the dialog so a failure never hides behind the backdrop. */
  error?: string | null;
  onConfirm(): void;
  onCancel(): void;
  children?: ReactNode;
}

/**
 * The single confirmation language for destructive actions. Focus starts on
 * Cancel, Escape and the backdrop cancel, and focus returns to the trigger.
 * While the operation runs the dialog says so and cannot be dismissed, and a
 * failure stays in place so the caller can keep it open for a retry.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  busy = false,
  busyLabel = "处理中…",
  error = null,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps): React.JSX.Element | null {
  // Escape and the backdrop share the cancel path, so one guard covers both.
  // Read `busy` from render (not a passive-effect ref) so Cancel becomes effective
  // in the exact commit that enables the button, never one effect flush later.
  const requestCancel = useCallback((): void => {
    if (!busy) onCancel();
  }, [busy, onCancel]);
  const panelRef = useModalFocus<HTMLDivElement>(open, requestCancel);
  if (!open) return null;

  // Render at document.body so ancestor overflow / mask-image / transform on
  // scroll containers cannot clip the fixed backdrop or leak clicks through.
  return createPortal(
    <div
      className="dlg-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestCancel();
      }}
    >
      <div
        className="dlg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-busy={busy || undefined}
        tabIndex={-1}
        ref={panelRef}
      >
        <div className="dlg-head">
          <h2 id="confirm-dialog-title">{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {children || error ? (
          <div className="dlg-body">
            {children}
            {error ? (
              <p className="error-line small" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="dlg-foot">
          <button
            type="button"
            className="secondary"
            onClick={requestCancel}
            disabled={busy}
            data-dialog-close
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={danger ? "danger-solid" : "primary"}
            onClick={onConfirm}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? busyLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
