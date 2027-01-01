/* eslint-disable react-hooks/set-state-in-effect -- runtime status loads from the desktop bridge */
import { useCallback, useEffect, useState } from "react";
import type { DesktopBridge, HostInspectionReport, VmRuntimeStatus } from "@agent-in-box/protocol";
import { CheckCircle2, Info, Monitor, RefreshCw, Trash2, Wrench, X } from "lucide-react";
import { chooseDirectory } from "./desktop";
import { VmSetupGuidance } from "./VmSetupGuidance";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu, useToast } from "./ui";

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

type RuntimeOperation = "install" | "choose-qemu" | "clear-qemu" | "restart-supervisor";

export function VmRuntimeSettings({
  bridge,
  host,
  onRefreshHost,
}: VmRuntimeSettingsProps): React.JSX.Element {
  const toast = useToast();
  const [status, setStatus] = useState<VmRuntimeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [opError, setOpError] = useState<{ key: RuntimeOperation; message: string } | null>(null);
  const [confirmClearPath, setConfirmClearPath] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    if (!bridge) {
      setStatus(null);
      setLoading(false);
      return;
    }
    try {
      setStatus(await bridge.vm.status());
      setLoadError(null);
    } catch (cause) {
      setLoadError(runtimeErrorDetail(cause));
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(
    key: RuntimeOperation,
    operation: () => Promise<VmRuntimeStatus>,
    success: string,
  ): Promise<boolean> {
    setBusy(true);
    setOpError(null);
    try {
      const next = await operation();
      setStatus(next);
      // bridge.vm.* resolves with VmRuntimeStatus even when QEMU is missing or
      // the supervisor failed to start. Never show a success toast in that case.
      if (next.state !== "running") {
        const detail =
          next.lastError && next.lastError !== "stop timeout"
            ? `${next.message}（${next.lastError}）`
            : next.message;
        const message =
          next.qemu.state === "missing" || next.qemu.state === "invalid"
            ? "QEMU 尚未安装或路径无效，运行组件无法启动。请先安装 QEMU 或选择已有 QEMU 的 bin 目录。"
            : `运行组件未进入运行状态：${detail || "状态未知"}。请查看下方详情或日志后重试。`;
        setOpError({ key, message });
        toast.error("运行组件尚未就绪", {
          description: detail || "请检查运行组件状态",
        });
        await load();
        return false;
      }
      toast.success(success);
      return true;
    } catch (cause) {
      setOpError({ key, message: `操作失败：${runtimeErrorDetail(cause)}` });
      // Refresh the component status, but keep the operation error in place
      // until the next operation or a manual dismissal.
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function chooseQemu(): Promise<void> {
    if (!bridge) return;
    let directory: string | null = null;
    try {
      directory = await chooseDirectory(bridge, { title: "选择包含 QEMU 的 bin 目录" });
    } catch (cause) {
      setOpError({ key: "choose-qemu", message: `操作失败：${runtimeErrorDetail(cause)}` });
      return;
    }
    if (!directory) return;
    await run(
      "choose-qemu",
      () => bridge.vm.setQemuPath(directory),
      "已切换 QEMU 路径并重启 VM 运行组件",
    );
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
            <p>
              浏览器模式不能管理本机虚拟机运行组件；请使用桌面应用（Windows 或
              Linux）完成自动安装与选择。
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="stack lg vm-runtime">
      {loadError && (
        <ErrorState
          title="暂时无法读取运行组件状态"
          message={loadError}
          onRetry={() => {
            setLoading(true);
            void load();
          }}
        />
      )}

      {host?.ready ? (
        <div className="callout ok">
          <span className="c-ic" aria-hidden="true">
            <CheckCircle2 />
          </span>
          <div>
            <strong>电脑基础运行条件检查通过</strong>
            <p>
              CPU
              虚拟化、内存和磁盘基础检查通过；首次准备时还会核验系统虚拟机加速（WHPX/KVM）与运行组件实际可用性。
            </p>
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
          <span className="muted small">
            {bridge.platform === "linux"
              ? "Linux 可通过系统包管理器安装 QEMU（如 /usr/bin），或尝试自动下载。"
              : "组件不随安装包捆绑，首次准备需要联网。"}
          </span>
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
                        void run(
                          "install",
                          () => bridge.vm.installQemu(),
                          "QEMU 已安装并校验，VM 运行组件已重启",
                        )
                      }
                    >
                      重新安装
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn primary sm"
                      disabled={busy}
                      title={
                        bridge.platform === "linux"
                          ? "发布清单可能未提供 Linux 托管包；若不支持，请用系统包管理器安装后点击「选择已有 QEMU…」选择 /usr/bin"
                          : undefined
                      }
                      onClick={() =>
                        void run(
                          "install",
                          () => bridge.vm.installQemu(),
                          "QEMU 已安装并校验，VM 运行组件已重启",
                        )
                      }
                    >
                      {busy
                        ? "处理中…"
                        : bridge.platform === "linux"
                          ? "尝试自动下载并安装"
                          : "自动下载并安装"}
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
                {opError &&
                  (opError.key === "install" ||
                    opError.key === "choose-qemu" ||
                    opError.key === "clear-qemu") && (
                    <div className="vm-op-error" role="alert">
                      <span className="error-line small">{opError.message}</span>
                      <button
                        type="button"
                        className="btn ghost sm"
                        aria-label="关闭错误提示"
                        onClick={() => setOpError(null)}
                      >
                        <X aria-hidden="true" />
                      </button>
                    </div>
                  )}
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
                    onClick={() =>
                      void run(
                        "restart-supervisor",
                        () => bridge.vm.restartSupervisor(),
                        "VM Supervisor 已重启",
                      )
                    }
                  >
                    重启
                  </button>
                </div>
                {opError?.key === "restart-supervisor" && (
                  <div className="vm-op-error" role="alert">
                    <span className="error-line small">{opError.message}</span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label="关闭错误提示"
                      onClick={() => setOpError(null)}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </div>
                )}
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
        busyLabel="正在清除路径…"
        error={opError?.key === "clear-qemu" ? opError.message : null}
        onConfirm={() => {
          void run(
            "clear-qemu",
            () => bridge.vm.setQemuPath(null),
            "已恢复为托管/系统 QEMU 检测",
          ).then((ok) => {
            if (ok) setConfirmClearPath(false);
          });
        }}
        onCancel={() => {
          if (busy) return;
          setConfirmClearPath(false);
        }}
      />
    </div>
  );
}

function runtimeErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const detail = raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
  if (/No handler registered|IPC channel closed/i.test(detail))
    return "无法连接桌面服务，请重启应用后重试。";
  return /[\u3400-\u9fff]/.test(detail)
    ? detail
    : "运行组件操作未完成，请在「诊断」中查看桌面日志。";
}
