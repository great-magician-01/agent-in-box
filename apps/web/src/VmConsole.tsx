import { useEffect, useRef, useState } from "react";
import RFB from "@novnc/novnc/lib/rfb.js";
import type { VmConsoleSession } from "@agent-in-box/protocol";
import { Keyboard, Monitor, RefreshCw, X } from "lucide-react";
import { api, ApiRequestError } from "./api";

interface VmConsoleProps {
  session: VmConsoleSession;
  vmName: string;
  onClose: () => void;
  onReconnect: () => void;
}

export function VmConsole({ session, vmName, onClose, onReconnect }: VmConsoleProps) {
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const releasedRef = useRef(false);
  const generationRef = useRef(0);
  const viewOnly = session.viewOnly;
  const lease = session.lease;
  const [state, setState] = useState<"connecting" | "connected" | "disconnected" | "error">(
    "connecting",
  );
  const [message, setMessage] = useState(
    viewOnly ? "正在连接只读观察画面…" : "正在建立受保护的本机控制台连接…",
  );
  const [desktopName, setDesktopName] = useState("");

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    let disposed = false;
    let heartbeat: number | undefined;
    const releaseLease = (): void => {
      if (viewOnly || !lease || releasedRef.current) return;
      releasedRef.current = true;
      void api.releaseVmLease(session.vmId, lease.id).catch(() => undefined);
    };
    // StrictMode performs a setup/cleanup/setup pass. Deferring construction lets
    // the first pass cancel before consuming the one-time WebSocket ticket.
    const connectTimer = window.setTimeout(() => {
      if (disposed || !screenRef.current) return;
      const url = new URL(session.webSocketUrl, window.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const rfb = new RFB(screenRef.current, url.toString(), { shared: true });
      rfbRef.current = rfb;
      rfb.scaleViewport = true;
      rfb.viewOnly = viewOnly;
      rfb.resizeSession = false;
      rfb.showDotCursor = !viewOnly;
      rfb.focusOnClick = !viewOnly;
      rfb.addEventListener("connect", () => {
        if (disposed) return;
        setState("connected");
        setMessage(
          viewOnly
            ? "只读观察中。此连接不获取 Execution Lease，也不会向虚拟机发送输入。"
            : "已连接。鼠标、键盘和剪贴板输入均受当前人工 Lease 保护。",
        );
        if (viewOnly || !lease) return;
        heartbeat = window.setInterval(() => {
          void api.heartbeatVmLease(session.vmId, lease.id).catch((error: unknown) => {
            if (releasedRef.current || disposed) return;
            setState("error");
            setMessage(`人工 Lease 已失效，输入已停止：${consoleError(error)}`);
            rfb.disconnect();
          });
        }, 5_000);
      });
      rfb.addEventListener("desktopname", (event) => setDesktopName(event.detail.name));
      rfb.addEventListener("disconnect", (event) => {
        if (heartbeat !== undefined) window.clearInterval(heartbeat);
        releaseLease();
        if (disposed) return;
        setState(event.detail.clean ? "disconnected" : "error");
        setMessage(
          viewOnly
            ? event.detail.clean
              ? "观察画面已断开。"
              : "观察画面异常断开，请重新连接。"
            : event.detail.clean
              ? "控制台已断开。请重新连接以获取新的 Lease 和一次性票据。"
              : "控制台异常断开或 Lease 已失效。旧连接不能继续输入，请重新连接。",
        );
      });
    }, 0);

    return () => {
      disposed = true;
      window.clearTimeout(connectTimer);
      if (heartbeat !== undefined) window.clearInterval(heartbeat);
      if (rfbRef.current) {
        rfbRef.current.disconnect();
        rfbRef.current = null;
        releaseLease();
        return;
      }
      // The RFB object was never created. A real unmount must still release the
      // Lease, but StrictMode's immediate setup/cleanup/setup pass must not:
      // defer one task and release only when no new setup claimed the session.
      window.setTimeout(() => {
        if (generationRef.current === generation) releaseLease();
      }, 0);
    };
  }, [session, viewOnly, lease]);

  async function close(): Promise<void> {
    if (!releasedRef.current) {
      releasedRef.current = true;
      rfbRef.current?.disconnect();
      rfbRef.current = null;
      if (!viewOnly && lease) {
        try {
          await api.releaseVmLease(session.vmId, lease.id);
        } catch {
          // A lost Lease is already safe; its short TTL is the final cleanup.
        }
      }
    }
    onClose();
  }

  const stateLabel =
    state === "connected"
      ? viewOnly
        ? "只读观察中"
        : "人工控制中"
      : state === "connecting"
        ? "连接中"
        : state === "error"
          ? "连接已保护性断开"
          : "已断开";
  const stateTone =
    state === "connected"
      ? "ok"
      : state === "error"
        ? "bad"
        : state === "disconnected"
          ? ""
          : "warn";
  const stateDot =
    state === "connected"
      ? "ok"
      : state === "error"
        ? "bad"
        : state === "disconnected"
          ? ""
          : "warn";

  return (
    <div className="novnc-console vm-console" aria-label={`${vmName} 实时控制台`}>
      <div className="console-toolbar vm-console-toolbar">
        <div className="vm-console-title">
          <span className="vm-console-ic" aria-hidden="true">
            <Monitor />
          </span>
          <div>
            <strong>{desktopName || `${vmName} · noVNC`}</strong>
            <span
              className={
                stateTone ? `pill ${stateTone} vm-console-status` : "pill vm-console-status"
              }
              role="status"
            >
              <span className={stateDot ? `dot ${stateDot}` : "dot"} aria-hidden="true" />
              {stateLabel}
            </span>
          </div>
        </div>
        <div className="action-row vm-console-actions">
          {!viewOnly && (
            <button
              type="button"
              className="secondary sm"
              onClick={() => rfbRef.current?.sendCtrlAltDel()}
              disabled={state !== "connected"}
            >
              <Keyboard aria-hidden="true" />
              Ctrl+Alt+Del
            </button>
          )}
          {state !== "connected" && state !== "connecting" && (
            <button type="button" className="secondary sm" onClick={onReconnect}>
              <RefreshCw aria-hidden="true" />
              重新连接
            </button>
          )}
          <button type="button" className="secondary sm" onClick={() => void close()}>
            <X aria-hidden="true" />
            {viewOnly ? "关闭观察" : "关闭并释放 Lease"}
          </button>
        </div>
      </div>
      <p className="muted small console-message vm-console-message">{message}</p>
      <div className="novnc-screen vm-console-screen" ref={screenRef} tabIndex={-1} />
    </div>
  );
}

function consoleError(error: unknown): string {
  return error instanceof ApiRequestError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error);
}
