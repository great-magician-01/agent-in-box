import { lazy, Suspense, useState } from "react";
import { PlugZap, RefreshCw, Terminal as TerminalIcon } from "lucide-react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { effectivePower, powerLabelFor } from "../vm-manager.policy";
import { EmptyState, LoadingState } from "../ui";
import { useSshTerminalSession } from "../useSshTerminalSession";
import type { SshTerminalStatus } from "../SshTerminal";

const SshTerminal = lazy(() =>
  import("../SshTerminal").then((module) => ({ default: module.SshTerminal })),
);

const STATUS_LABELS: Record<SshTerminalStatus, string> = {
  connecting: "连接中",
  live: "实时连接",
  closed: "已断开",
  error: "连接异常",
};

/**
 * Explicit interactive terminal for SSH execution targets. Never opens a PTY
 * or VNC console by merely selecting a row; the user must click
 * 「连接并接管终端」. Lease release is owned by useSshTerminalSession.
 */
export function SshVmConsole({
  view,
  supervisorAvailable,
  onConnectRuntime,
}: {
  view: VmInstanceView;
  supervisorAvailable: boolean;
  onConnectRuntime?: () => void;
}): React.JSX.Element {
  const { session, openSession, closeSession, trustDialogs } = useSshTerminalSession();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<SshTerminalStatus>("connecting");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const power = effectivePower(view);

  async function open(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    await openSession(view.vm.id, {
      onSuccess: () => {
        setStatus("connecting");
        setNote(null);
      },
      onError: (message) => {
        setError(message);
        setStatus("error");
      },
    });
    setBusy(false);
  }

  const tone =
    status === "live" ? "ok" : status === "error" ? "bad" : status === "connecting" ? "warn" : "";

  return (
    <div className="vm-stack ssh-vm-console" data-testid="ssh-vm-console">
      <section className="vm-section">
        <div className="flex wrap" style={{ alignItems: "center", gap: 8 }}>
          <span className="pill accent">SSH 交互终端</span>
          <span className="muted small">
            {view.ssh ? `${view.ssh.username}@${view.ssh.host}:${view.ssh.port}` : view.vm.name}
          </span>
          <span className="spacer" />
          <span className="muted small">连接状态：{powerLabelFor(view, supervisorAvailable)}</span>
        </div>
        {view.ssh?.progressMessage ? (
          <p className="muted small" role="status">
            {view.ssh.progressMessage}
          </p>
        ) : null}
        {view.ssh?.lastError ? (
          <div className="notice" role="alert">
            {view.ssh.lastError}
          </div>
        ) : null}
        {error ? (
          <div className="notice" role="alert">
            {error}
          </div>
        ) : null}
      </section>

      {!session ? (
        <EmptyState
          icon={<TerminalIcon />}
          title="远程终端未接管"
          description="打开交互终端将取得该远程主机的人工独占控制，正在执行的 AI 任务会暂停/阻塞"
          action={
            <div className="flex wrap" style={{ justifyContent: "center" }}>
              <button
                type="button"
                className="primary sm"
                disabled={busy}
                onClick={() => void open()}
              >
                <TerminalIcon aria-hidden="true" />
                {busy ? "正在取得控制权…" : "连接并接管终端"}
              </button>
              {power !== "running" && onConnectRuntime ? (
                <button
                  type="button"
                  className="secondary sm"
                  disabled={busy}
                  onClick={onConnectRuntime}
                >
                  <PlugZap aria-hidden="true" />
                  连接远程主机（含 Worker 运行时）
                </button>
              ) : null}
            </div>
          }
        />
      ) : (
        <div className="ssh-inline-terminal-card">
          <div className="ssh-terminal-toolbar" role="toolbar" aria-label="SSH 终端工具栏">
            <span className={`pill ${tone}`} data-status={status} role="status">
              {STATUS_LABELS[status]}
            </span>
            {note ? <span className="muted small truncate">{note}</span> : null}
            <span className="spacer" />
            {status === "closed" || status === "error" ? (
              <button
                type="button"
                className="secondary sm"
                disabled={busy}
                onClick={() => void open()}
              >
                <RefreshCw aria-hidden="true" />
                重新连接
              </button>
            ) : null}
            <button
              type="button"
              className="secondary sm"
              onClick={() => {
                closeSession();
                setStatus("closed");
                setNote("已释放人工控制租约");
              }}
            >
              释放终端
            </button>
          </div>
          <div className="ssh-inline-terminal-body">
            <Suspense fallback={<LoadingState label="正在加载终端组件…" />}>
              <SshTerminal
                key={session.webSocketUrl}
                session={session}
                onStatusChange={(next, detail) => {
                  setStatus(next);
                  setNote(detail);
                }}
                onError={(message) => setError(message)}
              />
            </Suspense>
          </div>
        </div>
      )}
      {trustDialogs}
    </div>
  );
}
