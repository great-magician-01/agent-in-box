import { lazy, Suspense } from "react";
import type {
  AutoStartPolicy,
  DesktopBridge,
  HostInspectionReport,
  SettingsView,
} from "@agent-in-box/protocol";
import { Cpu } from "lucide-react";
import { Select } from "../Select";
import { formatBytes } from "../format";
import { LoadingState } from "../ui";

const VmRuntimeSettings = lazy(() =>
  import("../VmRuntimeSettings").then((module) => ({ default: module.VmRuntimeSettings })),
);

interface DashboardRuntimeSettingsProps {
  bridge: DesktopBridge | null;
  host: HostInspectionReport | null;
  settings: SettingsView | null;
  loadError: string | null;
  onRefreshHost(): Promise<void>;
  busy: boolean;
  reserveGb: string;
  setReserveGb(value: string): void;
  autoStart: AutoStartPolicy;
  setAutoStart(value: AutoStartPolicy): void;
  softBudgetGb: string;
  setSoftBudgetGb(value: string): void;
  idleSuspend: boolean;
  setIdleSuspend(value: boolean): void;
  idleSuspendMinutes: string;
  setIdleSuspendMinutes(value: string): void;
  autoArchive: boolean;
  setAutoArchive(value: boolean): void;
  idleMinutes: string;
  setIdleMinutes(value: string): void;
  policyMessage: string | null;
  savePolicy(): Promise<void>;
}

export function DashboardRuntimeSettings({
  bridge,
  host,
  settings,
  loadError,
  onRefreshHost,
  busy,
  reserveGb,
  setReserveGb,
  autoStart,
  setAutoStart,
  softBudgetGb,
  setSoftBudgetGb,
  idleSuspend,
  setIdleSuspend,
  idleSuspendMinutes,
  setIdleSuspendMinutes,
  autoArchive,
  setAutoArchive,
  idleMinutes,
  setIdleMinutes,
  policyMessage,
  savePolicy,
}: DashboardRuntimeSettingsProps): React.JSX.Element {
  return (
    <div className="set-panel">
      <Suspense fallback={<LoadingState label="正在加载运行环境…" />}>
        <VmRuntimeSettings bridge={bridge} host={host} onRefreshHost={onRefreshHost} />
      </Suspense>

      {settings ? (
        <section className="card" aria-labelledby="resource-title">
          <div className="card-h">
            <Cpu aria-hidden="true" />
            <h2 id="resource-title">资源策略</h2>
            <span className="spacer" />
            <span className="muted small">
              宿主机内存 {host ? formatBytes(host.totalMemoryBytes) : "未知"}
            </span>
          </div>
          <div className="card-b tight">
            <div className="row">
              <div className="row-main">
                <strong>宿主保留内存</strong>
                <span>始终留给操作系统，不分配给虚拟机</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="0"
                  step="0.5"
                  value={reserveGb}
                  aria-label="宿主保留内存（GiB）"
                  onChange={(event) => setReserveGb(event.target.value)}
                />
                <span className="muted small">GiB</span>
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>Worker 内存预算</strong>
                <span>超过预算的虚拟机将排队等待资源；0 表示自动</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="0"
                  step="0.5"
                  value={softBudgetGb}
                  aria-label="Worker 内存预算（GiB）"
                  onChange={(event) => setSoftBudgetGb(event.target.value)}
                />
                <span className="muted small">GiB</span>
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>自动启动</strong>
                <span>有任务时按需启动虚拟机，或只允许手动启动</span>
              </div>
              <div className="row-ctl">
                <Select
                  value={autoStart}
                  aria-label="虚拟机自动启动策略"
                  onChange={(event) => setAutoStart(event.target.value as AutoStartPolicy)}
                >
                  <option value="manual">仅手动启动</option>
                  <option value="when_needed">有任务时自动启动</option>
                </Select>
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>VM 空闲后自动休眠</strong>
                <span>无任务、无 Worker、无人工接管时暂停虚拟机</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="5"
                  max="1440"
                  step="1"
                  value={idleSuspendMinutes}
                  disabled={!idleSuspend}
                  aria-label="VM 空闲休眠时间（分钟）"
                  onChange={(event) => setIdleSuspendMinutes(event.target.value)}
                />
                <span className="muted small">分钟</span>
                <button
                  type="button"
                  role="switch"
                  className="switch"
                  aria-checked={idleSuspend}
                  aria-label="VM 空闲后自动休眠"
                  onClick={() => setIdleSuspend(!idleSuspend)}
                />
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>Worker 空闲后自动归档</strong>
                <span>只停止 Worker 会话，不停止虚拟机</span>
              </div>
              <div className="row-ctl">
                <input
                  className="input set-num"
                  type="number"
                  min="1"
                  max="1440"
                  step="1"
                  value={idleMinutes}
                  disabled={!autoArchive}
                  aria-label="Worker 空闲归档时间（分钟）"
                  onChange={(event) => setIdleMinutes(event.target.value)}
                />
                <span className="muted small">分钟</span>
                <button
                  type="button"
                  role="switch"
                  className="switch"
                  aria-checked={autoArchive}
                  aria-label="Worker 空闲后自动归档"
                  onClick={() => setAutoArchive(!autoArchive)}
                />
              </div>
            </div>
            <p className="muted small set-note">
              有运行任务、待审批、排队消息或执行租约的 Worker 不会被归档；归档只停止 Worker
              会话，不停止虚拟机。
            </p>
            <div className="set-actions">
              <button
                type="button"
                className="primary sm"
                disabled={busy}
                onClick={() => void savePolicy()}
              >
                {busy ? "保存中…" : "保存设置"}
              </button>
              {policyMessage && (
                <span className="muted small" role="status">
                  {policyMessage}
                </span>
              )}
            </div>
          </div>
        </section>
      ) : loadError ? null : (
        <section className="card">
          <div className="card-b">
            <LoadingState label="正在读取资源策略…" />
          </div>
        </section>
      )}
    </div>
  );
}
