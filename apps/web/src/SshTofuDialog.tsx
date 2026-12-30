import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ShieldAlert } from "lucide-react";
import type { SshHostKeyChallengeDetails, SshHostKeyMismatchDetails } from "@agent-in-box/protocol";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { useModalFocus } from "./useModalFocus";

/**
 * Extracts host-key challenge / mismatch details from an ApiRequestError.
 * Duck-typing on `.details` keeps this working in tests that mock `./api` with
 * their own Error subclass instead of importing the real ApiRequestError.
 */
export function extractSshHostKeyDetails(
  error: unknown,
): SshHostKeyChallengeDetails | SshHostKeyMismatchDetails | null {
  if (error === null || typeof error !== "object") return null;
  const details = (error as { details?: unknown }).details;
  if (details === null || typeof details !== "object") return null;
  const candidate = details as Record<string, unknown>;
  if (
    candidate.reason === "ssh_host_key_untrusted" &&
    typeof candidate.challengeId === "string" &&
    typeof candidate.host === "string" &&
    typeof candidate.port === "number" &&
    typeof candidate.keyType === "string" &&
    typeof candidate.fingerprint === "string"
  ) {
    return details as SshHostKeyChallengeDetails;
  }
  if (
    candidate.reason === "ssh_host_key_mismatch" &&
    typeof candidate.host === "string" &&
    typeof candidate.port === "number" &&
    typeof candidate.keyType === "string" &&
    typeof candidate.fingerprint === "string" &&
    typeof candidate.expectedFingerprint === "string"
  ) {
    return details as SshHostKeyMismatchDetails;
  }
  return null;
}

export function SshTofuDialog({
  challenge,
  busy = false,
  error = null,
  onConfirm,
  onCancel,
}: {
  challenge: SshHostKeyChallengeDetails | null;
  busy?: boolean;
  error?: string | null;
  onConfirm(): void;
  onCancel(): void;
}): React.JSX.Element | null {
  const open = challenge !== null;
  const requestCancel = useCallback((): void => {
    if (!busy) onCancel();
  }, [busy, onCancel]);
  const panelRef = useModalFocus<HTMLDivElement>(open, requestCancel);
  if (!challenge) return null;

  return (
    <div
      className="dlg-backdrop ssh-tofu-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={panelRef}
        className="dlg ssh-tofu-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ssh-tofu-title"
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <div className="dlg-head">
          <h2 id="ssh-tofu-title">确认 SSH 主机指纹</h2>
          <p>首次连接此主机，尚未在受信任记录中找到它的主机密钥。</p>
        </div>
        <div className="dlg-body stack">
          <div className="callout warn" role="status">
            <span className="c-ic" aria-hidden="true">
              <ShieldAlert />
            </span>
            <div>
              <strong>首次信任（TOFU）存在中间人风险</strong>
              <p>
                确认后，控制平面会固定此指纹并自动重试刚才的连接。请先通过可信渠道（如云服务控制台、带外管理或运维同事）核对指纹；若指纹不符，绝不信任，可能是中间人攻击。
              </p>
            </div>
          </div>
          <dl className="kv">
            <dt>主机地址</dt>
            <dd>
              <code>{`${challenge.host}:${challenge.port}`}</code>
            </dd>
            <dt>密钥类型</dt>
            <dd>
              <code>{challenge.keyType}</code>
            </dd>
          </dl>
          <div className="field">
            <span className="field-label">服务端主机指纹（SHA256）</span>
            <code className="ssh-fingerprint" data-testid="ssh-tofu-fingerprint">
              {challenge.fingerprint}
            </code>
          </div>
          {error ? (
            <div className="notice" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="dlg-foot">
          <button
            type="button"
            className="secondary"
            data-dialog-close
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button type="button" className="primary" disabled={busy} onClick={onConfirm}>
            {busy ? "正在确认并重试…" : "确认并信任此指纹"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SshHostKeyMismatchDialog({
  mismatch,
  onClose,
}: {
  mismatch: SshHostKeyMismatchDetails | null;
  onClose(): void;
}): React.JSX.Element | null {
  const open = mismatch !== null;
  const panelRef = useModalFocus<HTMLDivElement>(open, onClose);
  if (!mismatch) return null;

  return (
    <div
      className="dlg-backdrop ssh-tofu-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="dlg ssh-tofu-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ssh-mismatch-title"
        tabIndex={-1}
      >
        <div className="dlg-head">
          <h2 id="ssh-mismatch-title">主机指纹不匹配，已拒绝连接</h2>
          <p>当前主机密钥与已固定的指纹不一致，连接已被安全策略拦截。</p>
        </div>
        <div className="dlg-body stack">
          <div className="callout bad" role="alert">
            <span className="c-ic" aria-hidden="true">
              <AlertTriangle />
            </span>
            <div>
              <strong>可能存在中间人攻击（MITM），不要直接覆盖信任</strong>
              <p>
                只有在主机重装、密钥轮换或更换服务器后，且已通过带外渠道核实新密钥，才可以继续。指纹变化绝不提供一键信任。
              </p>
            </div>
          </div>
          <p>
            目标主机：<code>{`${mismatch.host}:${mismatch.port}`}</code> · 密钥类型：
            <code>{mismatch.keyType}</code>
          </p>
          <div className="field">
            <span className="field-label">原已固定指纹（预期）</span>
            <code className="ssh-fingerprint">{mismatch.expectedFingerprint}</code>
          </div>
          <div className="field">
            <span className="field-label">当前服务端指纹（实际返回）</span>
            <code className="ssh-fingerprint">{mismatch.fingerprint}</code>
          </div>
          <p className="muted small">
            处理方式：先带外核实主机身份与密钥变更；确认无误后，前往「设置 → SSH 远程主机 →
            已信任主机指纹」删除该主机的旧记录，再重新发起连接以重新确认指纹。
          </p>
        </div>
        <div className="dlg-foot">
          <button type="button" className="primary" data-dialog-close onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

interface ProtectedHandlers<T> {
  onSuccess?: (value: T) => void | Promise<void>;
  onError?: (message: string, cause: unknown) => void;
}

interface ProtectedCallbacks {
  onUntrusted(details: SshHostKeyChallengeDetails, retry: () => Promise<void>): void;
  onMismatch(details: SshHostKeyMismatchDetails): void;
}

async function executeProtected<T>(
  action: () => Promise<T>,
  handlers: ProtectedHandlers<T>,
  callbacks: ProtectedCallbacks,
): Promise<T | undefined> {
  try {
    const value = await action();
    await handlers.onSuccess?.(value);
    return value;
  } catch (cause) {
    const details = extractSshHostKeyDetails(cause);
    if (details?.reason === "ssh_host_key_untrusted") {
      callbacks.onUntrusted(details, () =>
        executeProtected(action, handlers, callbacks).then(() => undefined),
      );
      return undefined;
    }
    if (details?.reason === "ssh_host_key_mismatch") {
      callbacks.onMismatch(details);
      return undefined;
    }
    handlers.onError?.(apiErrorMessage(cause), cause);
    return undefined;
  }
}

/**
 * Shared TOFU flow for test, connect and terminal-open actions:
 *  - ssh_host_key_untrusted opens SshTofuDialog; confirming pins the key via
 *    api.confirmSshHostKey, refreshes host state, then retries the exact action.
 *  - ssh_host_key_mismatch opens a warning-only dialog with no trust button.
 */
export function useSshHostKeyTrust(options?: {
  onRefresh?: () => void | Promise<void>;
  onDismiss?: () => void;
}): {
  runProtected: <T>(
    action: () => Promise<T>,
    handlers?: ProtectedHandlers<T>,
  ) => Promise<T | undefined>;
  clear: () => void;
  challenge: SshHostKeyChallengeDetails | null;
  mismatch: SshHostKeyMismatchDetails | null;
  dialogs: React.JSX.Element;
} {
  const [challenge, setChallenge] = useState<SshHostKeyChallengeDetails | null>(null);
  const [mismatch, setMismatch] = useState<SshHostKeyMismatchDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const optionsRef = useRef(options);
  const retryRef = useRef<(() => Promise<void>) | null>(null);
  const [callbacks] = useState<ProtectedCallbacks>(() => ({
    onUntrusted: (details, retry) => {
      retryRef.current = retry;
      setConfirmError(null);
      setChallenge(details);
    },
    onMismatch: (details) => {
      retryRef.current = null;
      setMismatch(details);
    },
  }));

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const runProtected = useCallback(
    async <T,>(
      action: () => Promise<T>,
      handlers: ProtectedHandlers<T> = {},
    ): Promise<T | undefined> => executeProtected(action, handlers, callbacks),
    [callbacks],
  );

  const cancelChallenge = useCallback((): void => {
    setChallenge(null);
    setConfirmError(null);
    retryRef.current = null;
    optionsRef.current?.onDismiss?.();
  }, []);

  const closeMismatch = useCallback((): void => {
    setMismatch(null);
    optionsRef.current?.onDismiss?.();
  }, []);

  const confirmTrust = useCallback(async (): Promise<void> => {
    const current = challenge;
    if (!current || busy) return;
    setBusy(true);
    setConfirmError(null);
    try {
      await api.confirmSshHostKey(current.challengeId);
    } catch (cause) {
      setConfirmError(apiErrorMessage(cause, "确认指纹失败，请检查网络后重试"));
      setBusy(false);
      return;
    }
    const retry = retryRef.current;
    retryRef.current = null;
    setChallenge(null);
    setConfirmError(null);
    setBusy(false);
    try {
      await optionsRef.current?.onRefresh?.();
    } catch {
      // A refresh failure should not block retrying the confirmed action.
    }
    if (retry) await retry();
  }, [busy, challenge]);

  const clear = useCallback((): void => {
    retryRef.current = null;
    setChallenge(null);
    setMismatch(null);
    setConfirmError(null);
  }, []);

  return {
    runProtected,
    clear,
    challenge,
    mismatch,
    dialogs: (
      <>
        <SshTofuDialog
          challenge={challenge}
          busy={busy}
          error={confirmError}
          onConfirm={() => void confirmTrust()}
          onCancel={cancelChallenge}
        />
        <SshHostKeyMismatchDialog mismatch={mismatch} onClose={closeMismatch} />
      </>
    ),
  };
}
