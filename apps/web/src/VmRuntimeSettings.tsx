/* eslint-disable react-hooks/set-state-in-effect -- runtime status loads from the desktop bridge */
import { useCallback, useEffect, useState } from "react";
import type { DesktopBridge, HostInspectionReport, VmRuntimeStatus } from "@agent-in-box/protocol";
import { CheckCircle2, Info, Monitor, RefreshCw, Trash2, Wrench } from "lucide-react";
import { chooseDirectory } from "./desktop";
import { VmSetupGuidance } from "./VmSetupGuidance";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu } from "./ui";

interface VmRuntimeSettingsProps {
  bridge: DesktopBridge | null;
  host: HostInspectionReport | null;
  onRefreshHost?: (() => Promise<void>) | undefined;
}

const STATE_LABELS: Record<VmRuntimeStatus["state"], string> = {
  unavailable: "不可用",
  stopped: "已停止",
  starting: "启动中",
  running: "运行中",
  error: "异常",
};

const QEMU_LABELS: Record<VmRuntimeStatus["qemu"]["state"], string> = {
  missing: "未安装",
  managed: "应用托管",
  custom: "自定义路径",
  system: "系统安装",
  invalid: "路径无效",
};

const STATE_TONES: Record<VmRuntimeStatus["state"], string> = {
  unavailable: "warn",
  stopped: "",
  starting: "warn",
  running: "ok",
  error: "bad",
};

export function VmRuntimeSettings({
  bridge,
  host,
  onRefreshHost,
}: VmRuntimeSettingsProps): React.JSX.Element {
  const [status, setStatus] = useState<VmRuntimeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmClearPath, setConfirmClearPath] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    if (!bridge) {
      setStatus(null);
      setLoading(false);
      return;
    }
    try {
      setStatus(await bridge.vm.status());
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(operation: () => Promise<VmRuntimeStatus>, success: string): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setStatus(await operation());
      setMessage(success);
    } catch (cause) {
      setError(errorMessage(cause));
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function chooseQemu(): Promise<void> {
    if (!bridge) return;
    const directory = await chooseDirectory(bridge, { title: "选择包含 QEMU 的 bin 目录" });
    if (!directory) return;
    await run(() => bridge.vm.setQemuPath(directory), "已切换 QEMU 路径并重启 VM 运行组件");
  }

  if (!bridge) {
    return (
      <div className="stack lg vm-runtime">
        <div className="callout">
          <span className="c-ic" aria-hidden="true">
            <Monitor />
          </span>
          <div>
            <strong>需要在桌面应用中配置运行环境</strong>
            <p>浏览器模式不能管理桌面端 VM 运行组件；请使用 Windows 桌面应用。</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="stack lg vm-runtime">
      {error && (
        <ErrorState
          message={error}
          onRetry={() => {
            setLoading(true);
            void load();
          }}
        />
      )}
      {message && <div className="notice ok">{message}</div>}

      {host?.ready ? (
        <div className="callout ok">
          <span className="c-ic" aria-hidden="true">
            <CheckCircle2 />
          </span>
          <div>
            <strong>电脑运行条件检查通过</strong>
            <p>虚拟化、内存和磁盘检查均满足当前要求。</p>
          </div>
        </div>
      ) : (
        <VmSetupGuidance host={host} />
      )}

      <section className="card" aria-labelledby="vm-runtime-title">
        <div className="card-h">
          <Wrench aria-hidden="true" />
          <h2 id="vm-runtime-title">虚拟化组件</h2>
          <span className="spacer" />
          <span className="muted small">组件不随安装包捆绑，首次准备需要联网。</span>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy}
            onClick={() => void Promise.all([load(), onRefreshHost?.()])}
          >
            <RefreshCw aria-hidden="true" />
            重新检查
          </button>
        </div>
        <div className="card-b tight">
          {loading && !status ? (
            <LoadingState label="正在读取 VM 运行组件状态…" />
          ) : status ? (
            <>
              <div className="row">
                <div className="row-main">
                  <strong>QEMU</strong>
                  <span>
                    {QEMU_LABELS[status.qemu.state]}
                    {status.qemu.version ? ` · 版本 ${status.qemu.version}` : ""}
                    {status.qemu.path ? ` · ${status.qemu.path}` : ""}
                  </span>
                </div>
                <div className="row-ctl">
                  {status.qemu.state === "managed" ? (
                    <button
                      type="button"
                      className="btn secondary sm"
                      disabled={busy}
                      onClick={() =>
                        run(() => bridge.vm.installQemu(), "QEMU 已安装并校验，VM 运行组件已重启")
                      }
                    >
                      重新安装
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn primary sm"
                      disabled={busy}
                      onClick={() =>
                        run(() => bridge.vm.installQemu(), "QEMU 已安装并校验，VM 运行组件已重启")
                      }
                    >
                      {busy ? "处理中…" : "自动下载并安装"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={busy}
                    onClick={() => void chooseQemu()}
                  >
                    选择已有 QEMU…
                  </button>
                  {status.qemu.state === "custom" && (
                    <MoreMenu
                      label="QEMU 路径操作"
                      items={[
                        {
                          id: "clear-qemu-path",
                          label: "清除自定义路径",
                          description: "恢复应用托管或系统安装检测",
                          icon: Trash2,
                          danger: true,
                          onSelect: () => setConfirmClearPath(true),
                        },
                      ]}
                    />
                  )}
                </div>
              </div>

              <div className="row">
                <div className="row-main">
                  <strong>VM Supervisor</strong>
                  <span>负责在本机启动和管理虚拟机进程，异常时可以先重启。</span>
                </div>
                <div className="row-ctl">
                  <span className={`pill ${STATE_TONES[status.state]}`}>
                    {STATE_LABELS[status.state]}
                  </span>
                  <button
                    type="button"
                    className="btn secondary sm"
                    disabled={busy}
                    onClick={() => run(() => bridge.vm.restartSupervisor(), "VM Supervisor 已重启")}
                  >
                    重启
                  </button>
                </div>
              </div>

              <div className="row">
                <div className="row-main">
                  <strong>硬件虚拟化</strong>
                  <span>
                    {host
                      ? host.ready
                        ? "虚拟化与宿主机检查均已通过。"
                        : "宿主机检查尚未通过，按上方步骤处理后重新检查。"
                      : "正在读取宿主机检查结果…"}
                  </span>
                </div>
                <div className="row-ctl">
                  <span className={`pill ${host?.ready ? "ok" : "warn"}`}>
                    {host?.ready ? "就绪" : "待处理"}
                  </span>
                </div>
              </div>

              <div className="row">
                <div className="row-main">
                  <strong>组件路径</strong>
                  <span>
                    {status.qemu.path ? (
                      <code className="inline">{status.qemu.path}</code>
                    ) : (
                      "还没有可用的 QEMU 路径"
                    )}
                  </span>
                </div>
                <div className="row-ctl">
                  <span className="muted small">托管目录 {status.qemu.managedRoot ?? "—"}</span>
                </div>
              </div>
            </>
          ) : (
            <EmptyState
              icon={<Wrench aria-hidden="true" />}
              title="还没有读取到运行组件状态"
              description="重新检查后会显示 QEMU、Supervisor 和宿主机条件。"
              action={
                <button
                  type="button"
                  className="btn secondary sm"
                  onClick={() => void Promise.all([load(), onRefreshHost?.()])}
                >
                  重新检查
                </button>
              }
            />
          )}
        </div>
      </section>

      {status?.message && (
        <div className="sp-info">
          <Info aria-hidden="true" />
          <div>
            <strong>运行组件提示</strong>
            <span>{status.message}</span>
          </div>
        </div>
      )}
      {status?.qemu.message && (
        <div className="sp-info">
          <Info aria-hidden="true" />
          <span>{status.qemu.message}</span>
        </div>
      )}
      {status?.lastError && <ErrorState title="运行组件报告了错误" message={status.lastError} />}

      <ConfirmDialog
        open={confirmClearPath}
        title="清除自定义 QEMU 路径？"
        description="将忘记当前自定义路径，恢复为应用托管或系统安装的 QEMU 检测。已经创建的虚拟机不受影响，但下次启动前可能需要重新准备运行组件。"
        confirmLabel="清除路径"
        danger
        busy={busy}
        onConfirm={() => {
          setConfirmClearPath(false);
          void run(() => bridge.vm.setQemuPath(null), "已恢复为托管/系统 QEMU 检测");
        }}
        onCancel={() => setConfirmClearPath(false)}
      />
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
