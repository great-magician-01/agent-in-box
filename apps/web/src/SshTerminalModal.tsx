/* eslint-disable react-hooks/set-state-in-effect -- terminal sessions follow target/reconnect requests */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PlugZap, RefreshCw, Square, X } from "lucide-react";
import type { SshTerminalSession } from "@agent-in-box/protocol";
import { api } from "./api";
import { useSshHostKeyTrust } from "./SshTofuDialog";
import type { SshTerminalStatus } from "./SshTerminal";

const SshTerminal = lazy(() =>
  import("./SshTerminal").then((module) => ({ default: module.SshTerminal })),
);

export interface SshTerminalModalProps {
  targetId: string;
  title: string;
  subtitle?: string;
  onClose(): void;
}

const STATUS_LABELS: Record<SshTerminalStatus, string> = {
  connecting: "连接中",
  live: "实时连接",
  closed: "已断开",
  error: "连接异常",
};

/**
 * Accessible terminal modal that opens an SSH PTY session on mount (only
 * rendered after an explicit user click) and on 重新连接.
 *
 * Lease ownership (single owner): THIS component owns releasing session.lease
 * via releaseActiveSession on close, disconnect, reconnect replacement and
 * unmount (mirroring ObserverSidebar). SshTerminal only manages WS + xterm.
 *
 * Escape is deliberately NOT bound while mounted so vim/less receive Esc, and
 * backdrop clicks never dismiss the modal. Use the explicit close buttons.
 */
export function SshTerminalModal({
  targetId,
  title,
  subtitle,
  onClose,
}: SshTerminalModalProps): React.JSX.Element {
  const [session, setSession] = useState<SshTerminalSession | null>(null);
  const [status, setStatus] = useState<SshTerminalStatus>("connecting");
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [connectNonce, setConnectNonce] = useState(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const activeSessionRef = useRef<SshTerminalSession | null>(null);
  const trust = useSshHostKeyTrust();
  const { runProtected } = trust;

  const releaseActiveSession = useCallback((): void => {
    const active = activeSessionRef.current;
    activeSessionRef.current = null;
    if (active?.lease && typeof api.releaseVmLease === "function") {
      void api.releaseVmLease(active.vmId, active.lease.id).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    releaseActiveSession();
    setSession(null);
    setStatus("connecting");
    setStatusNote(null);
    setErrorText(null);

    void runProtected(() => api.openSshTerminal(targetId, { cols: 100, rows: 30 }), {
      onSuccess: (next) => {
        if (cancelled) {
          if (next.lease && typeof api.releaseVmLease === "function") {
            void api.releaseVmLease(next.vmId, next.lease.id).catch(() => undefined);
          }
          return;
        }
        activeSessionRef.current = next;
        setSession(next);
      },
      onError: (message) => {
        if (cancelled) return;
        setStatus("error");
        setErrorText(message);
        setStatusNote("无法取得远程终端会话");
      },
    });

    return () => {
      cancelled = true;
      releaseActiveSession();
    };
  }, [targetId, connectNonce, releaseActiveSession, runProtected]);

  // Focus on open and restore trigger focus on close; intentionally no Escape
  // listener so Esc keystrokes always go to the PTY.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => {
      previous?.focus();
    };
  }, []);

  function disconnectAndRelease(): void {
    releaseActiveSession();
    setSession(null);
    setStatus("closed");
    setStatusNote("已断开并释放人工控制租约");
    setErrorText(null);
  }

  function reconnect(): void {
    setConnectNonce((value) => value + 1);
  }

  const tone =
    status === "live" ? "ok" : status === "error" ? "bad" : status === "connecting" ? "warn" : "";

  return createPortal(
    <>
      <div className="dlg-backdrop ssh-terminal-backdrop">
        <div
          ref={panelRef}
          className="dlg ssh-terminal-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ssh-terminal-modal-title"
          tabIndex={-1}
        >
          <div className="dlg-head ssh-terminal-modal-head">
            <div>
              <h2 id="ssh-terminal-modal-title">{title}</h2>
              {subtitle ? <p>{subtitle}</p> : null}
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭远程终端"
              title="关闭远程终端并释放控制权"
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </button>
          </div>
          <div className="ssh-terminal-toolbar" role="toolbar" aria-label="远程终端工具栏">
            <span className={`pill ${tone}`} data-status={status} role="status">
              {STATUS_LABELS[status]}
            </span>
            {statusNote ? <span className="muted small truncate">{statusNote}</span> : null}
            <span className="spacer" />
            <button
              type="button"
              className="secondary sm"
              onClick={disconnectAndRelease}
              disabled={!session}
            >
              <Square aria-hidden="true" />
              断开并释放
            </button>
            {status === "closed" || status === "error" || !session ? (
              <button type="button" className="primary sm" onClick={reconnect}>
                <RefreshCw aria-hidden="true" />
                重新连接
              </button>
            ) : null}
            <span className="muted xs">Esc 传给远端程序；请用关闭按钮退出终端</span>
          </div>
          {errorText ? (
            <div className="notice ssh-terminal-error" role="alert">
              <PlugZap aria-hidden="true" /> {errorText}
            </div>
          ) : null}
          <div className="ssh-terminal-modal-body">
            {session ? (
              <Suspense
                fallback={
                  <div className="ssh-terminal-loading" role="status">
                    正在加载终端组件…
                  </div>
                }
              >
                <SshTerminal
                  key={session.webSocketUrl}
                  session={session}
                  onStatusChange={(next, note) => {
                    setStatus(next);
                    setStatusNote(note);
                  }}
                  onClosed={(info) => {
                    setStatusNote(info.reason);
                  }}
                  onError={(message) => {
                    setErrorText(message);
                  }}
                />
              </Suspense>
            ) : (
              <div className="ssh-terminal-disconnected">
                {status === "connecting" ? (
                  <p>正在申请远程终端会话与一次性票据…</p>
                ) : (
                  <>
                    <p>终端已断开，人工控制租约已释放。</p>
                    <p className="muted small">点击上方「重新连接」获取新的会话票据并进入终端。</p>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="dlg-foot ssh-terminal-modal-foot">
            <span className="muted xs">
              关闭此窗口或点击「断开并释放」会立即释放人工控制租约，AI 可恢复使用。
            </span>
            <span className="spacer" />
            <button type="button" className="secondary" onClick={onClose}>
              关闭窗口
            </button>
          </div>
        </div>
      </div>
      {trust.dialogs}
    </>,
    document.body,
  );
}
