import { useEffect, useState } from "react";
import { formatDate } from "../format";

/** The remaining approval time refreshes at most once every 10 seconds per card. */
export const APPROVAL_EXPIRY_REFRESH_MS = 10_000;

export const APPROVAL_EXPIRY_CONSEQUENCE =
  "过期后这次操作不会执行，Worker 会收到超时结果并继续当前任务";

export interface ApprovalExpiryState {
  expired: boolean;
  remainingLabel: string | null;
}

/** Formats a positive duration as 「3 分 20 秒」 / 「45 秒」. */
export function formatApprovalRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

/** One interval per approval card ticks the countdown; expired approvals expose no remaining time. */
export function useApprovalExpiry(expiresAt: string): ApprovalExpiryState {
  const target = new Date(expiresAt).getTime();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), APPROVAL_EXPIRY_REFRESH_MS);
    // The countdown text may lag, but the actions must close exactly at the
    // deadline instead of up to one interval later.
    const deadline = window.setTimeout(
      () => setNow(Date.now()),
      // Clamp to the largest timer delay; the 10 s interval covers anything longer.
      Math.min(Math.max(0, target - Date.now()) + 1, 2_147_483_647),
    );
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(deadline);
    };
  }, [expiresAt, target]);
  if (!Number.isFinite(target) || target - now <= 0) {
    return { expired: true, remainingLabel: null };
  }
  return { expired: false, remainingLabel: formatApprovalRemaining(target - now) };
}

/** Absolute expiry, live remaining time and what happens when the approval times out. */
export function ApprovalExpiry({
  expiresAt,
  state,
}: {
  expiresAt: string;
  state: ApprovalExpiryState;
}): React.JSX.Element {
  return (
    <div className="approval-expiry">
      <span className="xs muted">
        有效期至 {formatDate(expiresAt)}
        {state.expired ? " · 已过期" : ` · 还剩 ${state.remainingLabel}`}
      </span>
      <p className="xs muted">{APPROVAL_EXPIRY_CONSEQUENCE}</p>
    </div>
  );
}
