import type { ReactNode } from "react";
import { AlertTriangle, Inbox } from "lucide-react";

interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  /** Heading level for the title so it fits the surrounding outline; defaults to 3. */
  headingLevel?: 2 | 3 | 4;
}

export function EmptyState({
  title,
  description,
  icon,
  action,
  headingLevel = 3,
}: EmptyStateProps): React.JSX.Element {
  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";
  return (
    <div className="empty">
      <span className="e-ic" aria-hidden="true">
        {icon ?? <Inbox />}
      </span>
      <Heading>{title}</Heading>
      {description ? <p>{description}</p> : null}
      {action ? <div className="e-actions">{action}</div> : null}
    </div>
  );
}

interface LoadingStateProps {
  label?: string;
}

export function LoadingState({ label = "正在加载…" }: LoadingStateProps): React.JSX.Element {
  return (
    <div className="state-loading" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry?(): void;
  retryLabel?: string;
}

export function ErrorState({
  title = "这一步没有完成",
  message,
  onRetry,
  retryLabel = "重试",
}: ErrorStateProps): React.JSX.Element {
  return (
    <div className="state-error" role="alert">
      <strong>
        <AlertTriangle
          aria-hidden="true"
          style={{ width: 16, height: 16, verticalAlign: "-2px", marginRight: 6 }}
        />
        {title}
      </strong>
      <span>{message}</span>
      {onRetry ? (
        <button type="button" className="secondary sm" onClick={onRetry}>
          {retryLabel}
        </button>
      ) : null}
    </div>
  );
}
