import { useState } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";
import { useMountedRef } from "../useMountedRef";

/**
 * Recoverable retry for a failed guest provisioning on the SAME VM. Calls the
 * existing startVm endpoint, which backend routes through retryProvisioning
 * (new NoCloud instance-id + reboot), so no new VM or duplicate download.
 */
export function VmProvisioningRetry({
  view,
  supervisorAvailable,
  onUpdated,
}: {
  view: VmInstanceView;
  supervisorAvailable: boolean;
  onUpdated?: ((next: VmInstanceView) => void) | undefined;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useMountedRef();

  async function retry(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const next = await api.startVm(view.vm.id, { timeoutMs: 60_000 });
      if (mountedRef.current) onUpdated?.(next);
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <div className="notice warn" role="alert">
      <p style={{ margin: 0 }}>
        <strong>自动初始化未完成：</strong>
        {view.vm.provisioning.message || "初始化过程中断，未返回具体原因。"}
      </p>
      <p className="muted small" style={{ marginTop: 6, marginBottom: 8 }}>
        可直接在现有虚拟机上重新初始化并启动，不会重复新建虚拟机；已下载的系统镜像与磁盘会保留。
      </p>
      {error && (
        <p className="error-line small" role="alert">
          重试未能启动：{error}
        </p>
      )}
      <div className="row-actions">
        <button
          type="button"
          className="btn secondary sm"
          disabled={busy || !supervisorAvailable}
          onClick={() => void retry()}
        >
          {busy ? "正在重新初始化…" : "重试初始化并启动"}
        </button>
        <a className="btn ghost sm" href="#/settings/runtime" style={{ marginLeft: 8 }}>
          检查运行组件
        </a>
      </div>
    </div>
  );
}
