import type {
  DesktopBridge,
  DesktopUpdateStatus,
  HealthResponse,
  RuntimeInfo,
} from "@agent-in-box/protocol";
import { Activity, Info } from "lucide-react";
import { DATA_ROOT_SOURCE_LABELS, formatDate } from "../format";
import { architectureLabel, platformLabel } from "./dashboard-utils";

interface DashboardDiagnosticsSettingsProps {
  bridge: DesktopBridge | null;
  health: HealthResponse;
  runtime: RuntimeInfo;
  updateStatus: DesktopUpdateStatus | null;
  diagnosticsBusy: boolean;
  diagnosticsMessage: string | null;
  exportDiagnostics(): Promise<void>;
}

export function DashboardDiagnosticsSettings({
  bridge,
  health,
  runtime,
  updateStatus,
  diagnosticsBusy,
  diagnosticsMessage,
  exportDiagnostics,
}: DashboardDiagnosticsSettingsProps): React.JSX.Element {
  return (
    <div className="set-panel">
      <h2>诊断</h2>

      <section className="card" aria-labelledby="diagnostics-report-title">
        <div className="card-h">
          <Activity aria-hidden="true" />
          <h2 id="diagnostics-report-title">诊断报告</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>导出本机诊断报告</strong>
              <span>包含版本、迁移、数据库计数与最近日志；不会自动上传，分享前请检查</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                className="secondary sm"
                disabled={diagnosticsBusy}
                onClick={() => void exportDiagnostics()}
              >
                {diagnosticsBusy ? "生成中…" : "导出 JSON"}
              </button>
              {bridge && (
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => void bridge.app.openLogs()}
                >
                  打开日志目录
                </button>
              )}
            </div>
          </div>
          {diagnosticsMessage && (
            <p className="muted small" role="status">
              {diagnosticsMessage}
            </p>
          )}
        </div>
      </section>

      <section className="card" aria-labelledby="diagnostics-runtime-title">
        <div className="card-h">
          <Info aria-hidden="true" />
          <h2 id="diagnostics-runtime-title">运行信息</h2>
          <span className="spacer" />
          <span className="muted small">本机诊断</span>
        </div>
        <div className="card-b">
          <dl className="kv set-kv">
            <dt>应用版本</dt>
            <dd>{updateStatus?.currentVersion ?? "—"}</dd>
            <dt>协议版本</dt>
            <dd>{health.protocolVersion}</dd>
            <dt>控制平面启动</dt>
            <dd>{formatDate(health.startedAt)}</dd>
            <dt>平台</dt>
            <dd>
              {platformLabel(runtime.platform)} · {architectureLabel(runtime.architecture)}
            </dd>
            <dt>数据根目录</dt>
            <dd>
              <code className="inline">{runtime.dataRoot}</code>
              <span className="set-kv-note">{DATA_ROOT_SOURCE_LABELS[runtime.dataRootSource]}</span>
            </dd>
            <dt>数据库</dt>
            <dd>
              <code className="inline">{runtime.databasePath}</code>
            </dd>
            <dt>配置文件</dt>
            <dd>
              <code className="inline">{runtime.configPath}</code>
            </dd>
            <dt>镜像 / 下载</dt>
            <dd>
              <code className="inline">{runtime.storage.images}</code>
              <code className="inline">{runtime.storage.downloads}</code>
            </dd>
            <dt>虚拟机 / 快照</dt>
            <dd>
              <code className="inline">{runtime.storage.vms}</code>
              <code className="inline">{runtime.storage.snapshots}</code>
            </dd>
          </dl>
        </div>
      </section>
    </div>
  );
}
