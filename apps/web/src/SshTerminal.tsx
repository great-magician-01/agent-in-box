import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { SshTerminalSession } from "@agent-in-box/protocol";
import { api } from "./api";

export type SshTerminalStatus = "connecting" | "live" | "closed" | "error";

export interface SshTerminalProps {
  session: SshTerminalSession;
  onClosed?: (info: { reason: string }) => void;
  onError?: (message: string) => void;
  onStatusChange?: (status: SshTerminalStatus, message: string | null) => void;
}

const MAX_INPUT_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const OPEN_STATE = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;

/** Lease objects are released by the parent owner via api.releaseVmLease; server also releases on WS close. */

const STATUS_TEXT: Record<SshTerminalStatus, string> = {
  connecting: "正在连接远程终端…",
  live: "远程终端已就绪",
  closed: "远程终端已断开",
  error: "远程终端连接异常",
};

/**
 * Interactive xterm.js view over an SSH PTY WebSocket.
 *
 * Ownership rule (single owner): the parent that called api.openSshTerminal
 * (SshTerminalModal / SshVmConsole / ObserverSidebar) owns releasing
 * `session.lease` via api.releaseVmLease on close, replacement and unmount.
 * SshTerminal owns ONLY the WebSocket + xterm lifecycle (closing WS code 1000
 * also releases the lease on the server, and the parent release is idempotent).
 *
 * StrictMode safety mirrors VmConsole: socket creation is deferred one task so
 * the immediate first setup/cleanup pass never consumes the one-time ticket.
 */
export function SshTerminal({
  session,
  onClosed,
  onError,
  onStatusChange,
}: SshTerminalProps): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const callbacksRef = useRef({ onClosed, onError, onStatusChange });
  const [status, setStatus] = useState<SshTerminalStatus>("connecting");
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    callbacksRef.current = { onClosed, onError, onStatusChange };
  }, [onClosed, onError, onStatusChange]);

  useEffect(() => {
    const lease = session.lease; // used only to keep the human lease alive via heartbeat
    let disposed = false;
    let ready = false;
    let socket: WebSocket | null = null;
    let terminal: Terminal | null = null;
    let fitAddon: FitAddon | null = null;
    let inputSubscription: { dispose(): void } | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let heartbeatTimer: number | undefined;
    let closeNotified = false;
    let failed = false;
    let lastCols = -1;
    let lastRows = -1;

    const reportStatus = (next: SshTerminalStatus, message: string | null): void => {
      if (disposed) return;
      setStatus(next);
      setDetail(message);
      callbacksRef.current.onStatusChange?.(next, message);
    };

    const sendResize = (): void => {
      const ws = socket;
      const term = terminal;
      const fit = fitAddon;
      if (disposed || !ws || !term || !fit || ws.readyState !== OPEN_STATE) return;
      try {
        fit.fit();
      } catch {
        // Container may have zero size before layout settles; last known dims apply.
      }
      const rawCols = typeof term.cols === "number" && term.cols > 0 ? term.cols : 80;
      const rawRows = typeof term.rows === "number" && term.rows > 0 ? term.rows : 24;
      const cols = Math.min(300, Math.max(20, Math.round(rawCols)));
      const rows = Math.min(120, Math.max(5, Math.round(rawRows)));
      if (cols === lastCols && rows === lastRows) return;
      lastCols = cols;
      lastRows = rows;
      ws.send(JSON.stringify({ type: "resize", cols, rows }));
    };

    const connectTimer = window.setTimeout(() => {
      if (disposed || !hostRef.current) return;

      const term = new Terminal({
        cols: 80,
        rows: 24,
        cursorBlink: true,
        disableStdin: true,
        fontFamily: '"Cascadia Mono", "JetBrains Mono", Consolas, monospace',
        fontSize: 14,
        scrollback: 5000,
      });
      terminal = term;
      const fit = new FitAddon();
      fitAddon = fit;
      term.loadAddon(fit);
      term.open(hostRef.current);
      try {
        fit.fit();
      } catch {
        // Ignore pre-layout measurement errors (also seen under jsdom).
      }

      inputSubscription = term.onData((data: string) => {
        const ws = socket;
        if (disposed || !ready || !ws || ws.readyState !== OPEN_STATE) return;
        if (ws.bufferedAmount >= MAX_BUFFERED_BYTES) return;
        const bytes = new TextEncoder().encode(data);
        for (let offset = 0; offset < bytes.length; offset += MAX_INPUT_BYTES) {
          if (ws.readyState !== OPEN_STATE || ws.bufferedAmount >= MAX_BUFFERED_BYTES) break;
          const slice = bytes.subarray(offset, Math.min(offset + MAX_INPUT_BYTES, bytes.length));
          ws.send(slice);
        }
      });

      const wsUrl =
        session.webSocketUrl.startsWith("ws://") || session.webSocketUrl.startsWith("wss://")
          ? session.webSocketUrl
          : (window.location.protocol === "https:" ? "wss://" : "ws://") +
            window.location.host +
            session.webSocketUrl;
      const ws = new WebSocket(wsUrl);
      socket = ws;
      ws.binaryType = "arraybuffer";

      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        sendResize();
        reportStatus("connecting", "已连接传输通道，正在启动远端 Shell…");
      };

      ws.onmessage = (event: MessageEvent) => {
        if (disposed || socket !== ws) return;
        const data: unknown = event.data;
        if (typeof data === "string") {
          let frame: { type?: unknown; message?: unknown } | null = null;
          try {
            frame = JSON.parse(data) as { type?: unknown; message?: unknown };
          } catch {
            return;
          }
          if (frame?.type === "ready") {
            ready = true;
            term.options.disableStdin = false;
            reportStatus("live", null);
            try {
              term.focus();
            } catch {
              // Focus can fail if the modal is being dismissed concurrently.
            }
          } else if (frame?.type === "error") {
            const message =
              typeof frame.message === "string" && frame.message.trim()
                ? frame.message
                : "远端终端返回错误";
            ready = false;
            failed = true;
            term.options.disableStdin = true;
            reportStatus("error", message);
            if (!closeNotified) {
              closeNotified = true;
              callbacksRef.current.onError?.(message);
            }
            try {
              ws.close(1000, "terminal error");
            } catch {
              // Socket may already be closing.
            }
          }
          return;
        }
        if (data instanceof ArrayBuffer) {
          term.write(new Uint8Array(data));
        } else if (ArrayBuffer.isView(data)) {
          term.write(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } else if (typeof Blob !== "undefined" && data instanceof Blob) {
          void data
            .arrayBuffer()
            .then((buffer) => {
              if (!disposed) term.write(new Uint8Array(buffer));
            })
            .catch(() => undefined);
        }
      };

      ws.onclose = (event: CloseEvent) => {
        if (disposed || socket !== ws) return;
        ready = false;
        term.options.disableStdin = true;
        const reason =
          event.reason || (event.code === 1000 ? "远端会话已关闭" : `连接已关闭（${event.code}）`);
        if (!failed) {
          reportStatus("closed", reason);
          if (!closeNotified) {
            closeNotified = true;
            callbacksRef.current.onClosed?.({ reason });
          }
        }
      };

      if (lease) {
        heartbeatTimer = window.setInterval(() => {
          if (disposed || socket !== ws || ws.readyState !== OPEN_STATE) return;
          if (typeof api.heartbeatVmLease === "function") {
            void api.heartbeatVmLease(session.vmId, lease.id).catch(() => undefined);
          }
        }, 5_000);
      }

      if (typeof ResizeObserver !== "undefined" && hostRef.current) {
        resizeObserver = new ResizeObserver(() => sendResize());
        resizeObserver.observe(hostRef.current);
      }
      window.addEventListener("resize", sendResize);
    }, 0);

    return () => {
      disposed = true;
      window.clearTimeout(connectTimer);
      if (heartbeatTimer !== undefined) window.clearInterval(heartbeatTimer);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", sendResize);
      inputSubscription?.dispose();
      const ws = socket;
      socket = null;
      if (ws && ws.readyState !== 2 && ws.readyState !== 3) {
        try {
          ws.close(1000, "client closing");
        } catch {
          // Closing a failed socket is best effort.
        }
      }
      if (terminal) {
        try {
          terminal.dispose();
        } catch {
          // Disposal is idempotent for cleanup purposes.
        }
        terminal = null;
      }
    };
  }, [session]);

  return (
    <div className="ssh-terminal" data-status={status}>
      <div className="ssh-terminal-statusline" role="status">
        <span
          className={`dot ${status === "live" ? "ok" : status === "error" ? "bad" : ""}`}
          aria-hidden="true"
        />
        <span>{STATUS_TEXT[status]}</span>
        {detail && status !== "connecting" ? <span className="muted xs"> · {detail}</span> : null}
      </div>
      {status === "error" && detail ? (
        <div className="notice" role="alert">
          {detail}
        </div>
      ) : null}
      <div className="ssh-terminal-host" ref={hostRef} aria-label="SSH 远程终端画面" />
    </div>
  );
}
