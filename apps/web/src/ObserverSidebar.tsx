/* eslint-disable react-hooks/set-state-in-effect -- VM/worker snapshots refresh from server events */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { PlugZap, Terminal as TerminalIcon, X } from "lucide-react";
import type {
  RouterToolCallRecord,
  RouterToolDefinition,
  RouterView,
  VmConsoleSession,
  VmInstanceView,
  WorkerView,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { errorMessage } from "./errorMessage";
import { executionTargetStatusLabel } from "./format";
import { Select } from "./Select";
import { ConfirmDialog, ScrollArea } from "./ui";
import { useModalFocus } from "./useModalFocus";
import { useSshTerminalSession } from "./useSshTerminalSession";
import type { SshTerminalStatus } from "./SshTerminal";

const VmConsole = lazy(() =>
  import("./VmConsole").then((module) => ({ default: module.VmConsole })),
);
const SshTerminal = lazy(() =>
  import("./SshTerminal").then((module) => ({ default: module.SshTerminal })),
);

export type ObserverTab = "vm" | "activity";

interface ObserverSidebarProps {
  open: boolean;
  tab: ObserverTab;
  workerId: string | null;
  preferredVmId: string | null;
  revision: number;
  modal: boolean;
  onTabChange(tab: ObserverTab): void;
  onClose(): void;
  onChanged?(): void;
}

export function ObserverSidebar({
  open,
  tab,
  workerId,
  preferredVmId,
  revision,
  modal,
  onTabChange,
  onClose,
}: ObserverSidebarProps): React.JSX.Element | null {
  const [vms, setVms] = useState<VmInstanceView[]>([]);
  const [selectedVmId, setSelectedVmId] = useState("");
  const [session, setSession] = useState<VmConsoleSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectNonce, setConnectNonce] = useState(0);
  const [takeoverMode, setTakeoverMode] = useState(false);
  const [takeoverConfirm, setTakeoverConfirm] = useState(false);
  // The SSH takeover confirmation is bound to the target it was requested for.
  // Visibility is derived from the current selection, so switching targets
  // hides it without an effect that could undo a later click.
  const [sshConfirmVmId, setSshConfirmVmId] = useState<string | null>(null);
  const [sshBusy, setSshBusy] = useState(false);
  const [sshError, setSshError] = useState<string | null>(null);
  const [sshNotice, setSshNotice] = useState<string | null>(null);
  const [sshStatus, setSshStatus] = useState<SshTerminalStatus>("connecting");
  const [sshRuntimeBusy, setSshRuntimeBusy] = useState(false);
  const [router, setRouter] = useState<RouterView | null>(null);
  const [worker, setWorker] = useState<WorkerView | null>(null);
  const [tools, setTools] = useState<RouterToolDefinition[]>([]);
  const [toolCalls, setToolCalls] = useState<RouterToolCallRecord[]>([]);
  const sidebarRef = useModalFocus<HTMLElement>(open && modal, onClose);
  const activeSessionRef = useRef<VmConsoleSession | null>(null);
  const takeoverModeRef = useRef(false);
  const {
    session: sshSession,
    openSession: openSshSession,
    closeSession: closeSshSession,
    trustDialogs: sshTrustDialogs,
  } = useSshTerminalSession();

  function onTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = tab === "activity" ? "vm" : "activity";
    onTabChange(next);
    requestAnimationFrame(() => document.getElementById(`observer-tab-${next}`)?.focus());
  }

  const loadVms = useCallback(async (): Promise<void> => {
    try {
      const response = await api.vms();
      setVms(response.items);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, []);

  const loadActivity = useCallback(async (): Promise<void> => {
    try {
      const [nextRouter, nextTools, nextCalls, nextWorker] = await Promise.all([
        api.router(),
        api.routerTools(),
        api.routerToolCalls(50),
        workerId ? api.worker(workerId) : Promise.resolve(null),
      ]);
      setRouter(nextRouter);
      setTools(nextTools);
      setToolCalls(nextCalls);
      setWorker(nextWorker);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [workerId]);

  useEffect(() => {
    if (!open || tab !== "vm") return;
    void loadVms();
  }, [open, tab, revision, loadVms]);

  useEffect(() => {
    if (!open || tab !== "activity") return;
    void loadActivity();
  }, [open, tab, revision, loadActivity]);

  useEffect(() => {
    if (!open || tab !== "vm") return;
    setSelectedVmId((current) => {
      if (preferredVmId && vms.some((item) => item.vm.id === preferredVmId)) {
        return preferredVmId;
      }
      if (current && vms.some((item) => item.vm.id === current)) return current;
      return vms.find((item) => item.vm.powerState === "running")?.vm.id ?? vms[0]?.vm.id ?? "";
    });
  }, [open, tab, preferredVmId, vms]);

  useEffect(() => {
    takeoverModeRef.current = false;
    setTakeoverMode(false);
  }, [open, tab, selectedVmId]);

  const releaseActiveSession = useCallback((): void => {
    const active = activeSessionRef.current;
    activeSessionRef.current = null;
    if (active?.lease) {
      void api.releaseVmLease(active.vmId, active.lease.id).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    closeSshSession();
    setSshError(null);
    setSshNotice(null);
  }, [open, tab, selectedVmId, closeSshSession]);

  const selectedVmKind = vms.find((item) => item.vm.id === selectedVmId)?.vm.targetKind ?? null;

  useEffect(() => {
    // SSH targets never auto-open noVNC or preempt an AI lease on selection.
    if (!open || tab !== "vm" || !selectedVmId || selectedVmKind === "ssh") {
      releaseActiveSession();
      setSession(null);
      if (selectedVmKind === "ssh" || !selectedVmId) setConnecting(false);
      return;
    }
    let cancelled = false;
    // Replacing a console session must release the previous human Lease
    // immediately; dropping the object alone would leave it until the TTL.
    releaseActiveSession();
    setConnecting(true);
    setError(null);
    setSession(null);
    void api
      .openVmConsole(selectedVmId, { viewOnly: !takeoverModeRef.current })
      .then((next) => {
        if (cancelled) {
          // The effect was replaced or the sidebar closed while the request was
          // in flight. The one-time ticket is ours, so its Lease is too.
          if (next.lease) {
            void api.releaseVmLease(next.vmId, next.lease.id).catch(() => undefined);
          }
          return;
        }
        activeSessionRef.current = next;
        setSession(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (!cancelled) setConnecting(false);
      });
    return () => {
      cancelled = true;
      // Unmounting while a session is active must not leave its Lease to the
      // TTL; releasing is idempotent, so the console's own cleanup may repeat it.
      releaseActiveSession();
    };
  }, [open, tab, selectedVmId, selectedVmKind, connectNonce, releaseActiveSession]);

  function takeover(): void {
    if (!selectedVmId) return;
    setTakeoverConfirm(true);
  }

  function confirmTakeover(): void {
    if (!selectedVmId) return;
    setTakeoverConfirm(false);
    setConnecting(true);
    setError(null);
    takeoverModeRef.current = true;
    setTakeoverMode(true);
    setConnectNonce((value) => value + 1);
  }

  function handBackControl(): void {
    if (!selectedVmId) return;
    releaseActiveSession();
    setSession(null);
    setError(null);
    setConnecting(true);
    takeoverModeRef.current = false;
    setTakeoverMode(false);
    setConnectNonce((value) => value + 1);
  }

  function closeConsole(): void {
    setSession(null);
    takeoverModeRef.current = false;
    setTakeoverMode(false);
  }

  async function confirmSshTakeover(): Promise<void> {
    if (!selectedVmId || sshBusy) return;
    setSshConfirmVmId(null);
    setSshBusy(true);
    setSshError(null);
    await openSshSession(selectedVmId, {
      onSuccess: () => {
        setSshStatus("connecting");
        setSshNotice(null);
      },
      onError: (message) => {
        setSshError(message);
      },
    });
    setSshBusy(false);
  }

  async function connectSshRuntime(): Promise<void> {
    if (!selectedVmId || sshRuntimeBusy) return;
    setSshRuntimeBusy(true);
    setSshError(null);
    try {
      await api.startVm(selectedVmId, { timeoutMs: 240_000 });
      setSshNotice("远程主机连接指令已完成");
      await loadVms();
    } catch (cause) {
      setSshError(errorMessage(cause));
    } finally {
      setSshRuntimeBusy(false);
    }
  }

  if (!open) return null;

  const selected = vms.find((item) => item.vm.id === selectedVmId) ?? null;
  const status = worker?.worker.status ?? router?.status;
  // Worker follows Router when it has no explicit model of its own.
  const modelSelection = worker
    ? {
        providerId: worker.worker.providerId?.trim() || router?.providerId?.trim() || null,
        modelId: worker.worker.modelId?.trim() || router?.modelId?.trim() || null,
      }
    : router
      ? { providerId: router.providerId?.trim() || null, modelId: router.modelId?.trim() || null }
      : null;
  const modelSummary =
    modelSelection === null
      ? null
      : modelSelection.providerId && modelSelection.modelId
        ? `模型：${modelSelection.providerId} / ${modelSelection.modelId}`
        : "模型：未选择模型";

  return (
    <aside
      className="observer-sidebar"
      aria-label="执行观察栏"
      id="observer-sidebar"
      ref={sidebarRef}
      role={modal ? "dialog" : undefined}
      aria-modal={modal || undefined}
      tabIndex={modal ? -1 : undefined}
    >
      <div className="observer-header">
        <h2>执行详情</h2>
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          aria-label="收起观察栏"
          data-dialog-close
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <div className="tabs" role="tablist" aria-label="观察内容">
        <button
          type="button"
          role="tab"
          id="observer-tab-activity"
          aria-controls="observer-panel-activity"
          aria-selected={tab === "activity"}
          tabIndex={tab === "activity" ? 0 : -1}
          onKeyDown={onTabKeyDown}
          className="tab"
          onClick={() => onTabChange("activity")}
        >
          执行记录
        </button>
        <button
          type="button"
          role="tab"
          id="observer-tab-vm"
          aria-controls="observer-panel-vm"
          aria-selected={tab === "vm"}
          tabIndex={tab === "vm" ? 0 : -1}
          onKeyDown={onTabKeyDown}
          className="tab"
          onClick={() => onTabChange("vm")}
        >
          VM 画面
        </button>
      </div>

      {tab === "activity" ? (
        <ScrollArea
          className="observer-body"
          role="tabpanel"
          id="observer-panel-activity"
          aria-labelledby="observer-tab-activity"
        >
          {error && (
            <div className="notice" role="alert">
              {error}
            </div>
          )}
          <div className="activity-summary">
            <strong>
              {status === "running" ? "正在执行" : status === "failed" ? "执行失败" : "当前空闲"}
            </strong>
            {modelSummary ? <span className="muted small">{modelSummary}</span> : null}
          </div>
          <h3>最近工具调用</h3>
          {toolCalls.length === 0 ? (
            <p className="muted small">暂无执行记录</p>
          ) : (
            <ul className="activity-list">
              {toolCalls
                .slice()
                .reverse()
                .map((call) => (
                  <li key={call.id}>
                    <div>
                      <strong>{call.toolName}</strong>
                      <span className="muted small">
                        {new Date(call.createdAt).toLocaleTimeString("zh-CN")}
                      </span>
                    </div>
                    <span className={call.status === "error" ? "error-line" : "muted small"}>
                      {call.status === "error" ? "失败" : "完成"}
                    </span>
                    {call.errorMessage && <p className="error-line">{call.errorMessage}</p>}
                  </li>
                ))}
            </ul>
          )}
          <details className="advanced-details">
            <summary>技术详情</summary>
            {worker && (
              <dl className="runtime-list">
                <div>
                  <dt>RPC</dt>
                  <dd>{worker.runtime.connected ? "已连接" : "未连接"}</dd>
                </div>
                <div>
                  <dt>会话恢复</dt>
                  <dd>{worker.runtime.restoreMode ?? "—"}</dd>
                </div>
              </dl>
            )}
            <h4>可用工具（{tools.length}）</h4>
            <ul className="activity-list">
              {tools.map((tool) => (
                <li key={tool.name}>
                  <div>
                    <strong>{tool.name}</strong>
                    <span className="muted small">{tool.description}</span>
                  </div>
                </li>
              ))}
            </ul>
          </details>
        </ScrollArea>
      ) : (
        <ScrollArea
          className="observer-body"
          role="tabpanel"
          id="observer-panel-vm"
          aria-labelledby="observer-tab-vm"
        >
          {error && (
            <div className="notice" role="alert">
              {error}
            </div>
          )}
          <label className="field">
            <span>执行目标</span>
            <Select
              value={selectedVmId}
              onChange={(event) => {
                setSelectedVmId(event.target.value);
                setSshConfirmVmId(null);
              }}
            >
              <option value="">未选择</option>
              {vms.map((item) => (
                <option key={item.vm.id} value={item.vm.id}>
                  {item.vm.targetKind === "ssh" ? `SSH · ${item.vm.name}` : item.vm.name} ·{" "}
                  {executionTargetStatusLabel(item.vm)}
                </option>
              ))}
            </Select>
          </label>
          {selected?.vm.targetKind === "ssh" ? (
            <div className="observer-ssh-panel stack" data-testid="observer-ssh-panel">
              <div className="ssh-profile-card">
                <div className="flex wrap" style={{ alignItems: "center", gap: 6 }}>
                  <span className="pill accent">SSH 远程主机</span>
                  <strong className="truncate">{selected.vm.name}</strong>
                  <span className="pill">{executionTargetStatusLabel(selected.vm)}</span>
                </div>
                <p className="muted small mono" style={{ margin: "6px 0 0" }}>
                  {selected.ssh
                    ? `${selected.ssh.username}@${selected.ssh.host}:${selected.ssh.port}`
                    : selected.vm.name}
                </p>
                {selected.ssh?.defaultWorkspacePath ? (
                  <p className="muted small" style={{ margin: "4px 0 0" }}>
                    工作目录：<code>{selected.ssh.defaultWorkspacePath}</code>
                  </p>
                ) : null}
              </div>
              {selected.ssh?.progressMessage ? (
                <p className="muted small" role="status">
                  {selected.ssh.progressMessage}
                </p>
              ) : null}
              {selected.ssh?.lastError ? (
                <div className="notice" role="status">
                  {selected.ssh.lastError}
                </div>
              ) : null}
              {sshNotice ? (
                <p className="muted small" role="status">
                  {sshNotice}
                </p>
              ) : null}
              {sshError ? (
                <div className="notice" role="alert">
                  {sshError}
                </div>
              ) : null}
              {sshBusy ? (
                <p className="muted small" role="status">
                  正在申请远程终端会话与人工控制租约…
                </p>
              ) : null}
              {sshSession ? (
                <div className="ssh-inline-terminal-card">
                  <div className="ssh-terminal-toolbar">
                    <span className="muted xs">独占控制中</span>
                    <span className="spacer" />
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => {
                        closeSshSession();
                        setSshNotice("已释放终端与人工控制租约");
                        void loadVms();
                      }}
                    >
                      释放终端
                    </button>
                  </div>
                  <div className="ssh-inline-terminal-body" style={{ height: 420 }}>
                    <Suspense fallback={<p className="muted small">正在加载终端组件…</p>}>
                      <SshTerminal
                        key={sshSession.webSocketUrl}
                        session={sshSession}
                        onStatusChange={(next) => setSshStatus(next)}
                        onError={(message) => setSshError(message)}
                      />
                    </Suspense>
                  </div>
                  <p className="sr-only" aria-live="polite">
                    {sshStatus}
                  </p>
                </div>
              ) : (
                <div className="stack">
                  <button
                    type="button"
                    className="primary"
                    disabled={sshBusy}
                    onClick={() => setSshConfirmVmId(selected?.vm.id ?? null)}
                  >
                    <TerminalIcon aria-hidden="true" />
                    接管远程终端
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={sshRuntimeBusy || sshBusy}
                    onClick={() => void connectSshRuntime()}
                  >
                    <PlugZap aria-hidden="true" />
                    {sshRuntimeBusy ? "正在连接…" : "连接远程主机"}
                  </button>
                  <p className="muted xs">
                    终端通过 SSH 直连，无需本地 QEMU 服务；连接远程主机会同时部署/唤醒 Worker
                    运行时。
                  </p>
                </div>
              )}
            </div>
          ) : (
            <>
              {connecting && (
                <p className="muted small">
                  {takeoverMode ? "正在连接交互控制台…" : "正在连接只读画面…"}
                </p>
              )}
              {session && selected && (
                <>
                  <Suspense fallback={<p className="muted small">正在加载控制台组件…</p>}>
                    <VmConsole
                      key={`${selected.vm.id}-${session.viewOnly ? "view" : "takeover"}`}
                      session={session}
                      vmName={selected.vm.name}
                      onClose={closeConsole}
                      onReconnect={() => setConnectNonce((value) => value + 1)}
                    />
                  </Suspense>
                  {session.viewOnly && (
                    <button type="button" className="secondary" onClick={takeover}>
                      人工接管
                    </button>
                  )}
                  {!session.viewOnly && (
                    <button type="button" className="secondary" onClick={handBackControl}>
                      交还控制权
                    </button>
                  )}
                </>
              )}
              {!connecting && !session && selected && (
                <button
                  type="button"
                  className="primary"
                  onClick={() => setConnectNonce((value) => value + 1)}
                >
                  重新连接
                </button>
              )}
              {!selected && !connecting && <p className="muted small">暂无可用执行环境。</p>}
            </>
          )}
        </ScrollArea>
      )}
      <ConfirmDialog
        open={takeoverConfirm}
        title="人工接管这台虚拟机？"
        description="接管会立即撤销 AI 当前的控制租约（Lease），之后 AI 的桌面动作会被拒绝，直到你交还控制权。"
        confirmLabel="进入交互控制台"
        danger
        onConfirm={confirmTakeover}
        onCancel={() => setTakeoverConfirm(false)}
      />
      <ConfirmDialog
        open={sshConfirmVmId !== null && sshConfirmVmId === selectedVmId && tab === "vm"}
        title="接管远程终端？"
        description={`接管「${selected?.vm.name ?? ""}」将取得该远程主机的人工独占控制租约，正在此目标上执行的 AI 任务会暂停/阻塞，直到你点击「释放终端」。`}
        confirmLabel="确认接管并打开终端"
        danger
        onConfirm={() => void confirmSshTakeover()}
        onCancel={() => setSshConfirmVmId(null)}
      />
      {sshTrustDialogs}
    </aside>
  );
}
