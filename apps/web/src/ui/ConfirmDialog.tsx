import type { ReactNode } from "react";
import { useModalFocus } from "../useModalFocus";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm(): void;
  onCancel(): void;
  children?: ReactNode;
}

/**
 * The single confirmation language for destructive actions. Focus starts on
 * Cancel, Escape and the backdrop cancel, and focus returns to the trigger.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps): React.JSX.Element | null {
  const panelRef = useModalFocus<HTMLDivElement>(open, onCancel);
  if (!open) return null;

  return (
    <div
      className="dlg-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        className="dlg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        tabIndex={-1}
        ref={panelRef}
      >
        <div className="dlg-head">
          <h2 id="confirm-dialog-title">{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {children ? <div className="dlg-body">{children}</div> : null}
        <div className="dlg-foot">
          <button type="button" className="secondary" onClick={onCancel} data-dialog-close>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={danger ? "danger-solid" : "primary"}
            onClick={onConfirm}
            disabled={busy}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
