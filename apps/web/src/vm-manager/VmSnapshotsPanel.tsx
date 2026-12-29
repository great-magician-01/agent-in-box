import type { VmInstanceView } from "@agent-in-box/protocol";
import { Camera } from "lucide-react";
import { formatBytes } from "../format";
import {
  SNAPSHOT_STATUS_LABELS,
  effectivePower,
  snapshotPillClass,
  withoutKey,
} from "../vm-manager.policy";
import { EmptyState, ErrorState, LoadingState } from "../ui";
import type { UseVmManagerSnapshotsResult } from "./useVmManagerSnapshots";

export function VmSnapshotsPanel({
  view,
  supervisorAvailable,
  snapshotsState,
}: {
  view: VmInstanceView;
  supervisorAvailable: boolean;
  snapshotsState: UseVmManagerSnapshotsResult;
}): React.JSX.Element {
  const {
    snapshots,
    snapshotLoading,
    snapshotError,
    setSnapshotError,
    impactLoading,
    impactError,
    snapshotLabel,
    setSnapshotLabel,
    snapshotBusy,
    loadSnapshots,
    createSnapshot,
    inspectSnapshotRestore,
  } = snapshotsState;
  const power = effectivePower(view);
  const vmId = view.vm.id;
  const snapshotsLoaded = snapshots[vmId] !== undefined;
  const snapshotsForVm = snapshots[vmId] ?? [];
  const snapshotLoadingForVm = snapshotLoading[vmId] === true;
  const snapshotErrorForVm = snapshotError[vmId] ?? null;
  const impactErrorForVm = impactError?.vmId === vmId ? impactError : null;
  const impactLoadingForVm = impactLoading?.vmId === vmId ? impactLoading : null;
  return (
    <div className="vm-stack">
      <section
        className="vm-section"
        aria-labelledby="vm-snapshot-title"
        aria-busy={snapshotLoadingForVm || undefined}
      >
        <div className="vm-section-head">
          <div>
            <h3 className="vm-section-title" id="vm-snapshot-title">
              整机快照
            </h3>
            <p className="muted small">仅停止状态可创建与恢复；整机快照会影响全部绑定项目。</p>
          </div>
          {snapshotsLoaded && !snapshotErrorForVm && (
            <span className="pill">{snapshotsForVm.length} 份</span>
          )}
        </div>
        {impactErrorForVm && (
          <div className="vm-snap-error">
            <ErrorState
              title="读取恢复影响失败"
              message={impactErrorForVm.message}
              onRetry={() => void inspectSnapshotRestore(view, impactErrorForVm.snapshot)}
            />
          </div>
        )}
        {snapshotErrorForVm ? (
          <div className="vm-snap-error">
            <ErrorState
              title="暂时无法读取整机快照"
              message="请确认本地服务正在运行，然后重试。"
              onRetry={() => {
                setSnapshotError((current) => withoutKey(current, vmId));
                void loadSnapshots(vmId, true);
              }}
            />
            <details className="vm-tech">
              <summary>技术详情</summary>
              <code>{snapshotErrorForVm}</code>
            </details>
          </div>
        ) : snapshotLoadingForVm || !snapshotsLoaded ? (
          <LoadingState label="正在读取整机快照…" />
        ) : snapshotsForVm.length > 0 ? (
          <ul className="vm-snap-list">
            {snapshotsForVm.map((snapshot) => {
              const loadingImpact = impactLoadingForVm?.snapshotId === snapshot.id;
              return (
                <li key={snapshot.id}>
                  <span className="vm-snap-ic" aria-hidden="true">
                    <Camera />
                  </span>
                  <div className="vm-snap-main">
                    <div className="vm-snap-title">
                      <strong>{snapshot.label}</strong>
                      <span className={`pill ${snapshotPillClass(snapshot.status)}`}>
                        {SNAPSHOT_STATUS_LABELS[snapshot.status]}
                      </span>
                    </div>
                    <p className="muted small">
                      {new Date(snapshot.createdAt).toLocaleString("zh-CN")} ·{" "}
                      {snapshot.sizeBytes !== null ? formatBytes(snapshot.sizeBytes) : "大小未知"}
                      {snapshot.restoredAt
                        ? ` · 最近恢复 ${new Date(snapshot.restoredAt).toLocaleString("zh-CN")}`
                        : ""}
                    </p>
                    <p className="muted small">
                      影响项目：
                      {snapshot.affectedProjects.map((project) => project.name).join("、") || "无"}
                    </p>
                    {snapshot.errorMessage && (
                      <p className="error-line small">{snapshot.errorMessage}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={
                      !supervisorAvailable ||
                      power !== "stopped" ||
                      snapshot.status !== "available" ||
                      Boolean(snapshotBusy[vmId]) ||
                      Boolean(impactLoadingForVm)
                    }
                    aria-busy={loadingImpact}
                    title={
                      !supervisorAvailable
                        ? "虚拟机服务未连接"
                        : power === "stopped"
                          ? undefined
                          : "停止虚拟机后才能恢复整机快照"
                    }
                    onClick={() => void inspectSnapshotRestore(view, snapshot)}
                  >
                    {loadingImpact ? "正在读取恢复影响…" : "恢复…"}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            title="还没有整机快照"
            description="停止虚拟机后，可以创建第一份整机快照。"
            icon={<Camera />}
          />
        )}
        <div className="vm-snap-create">
          <input
            value={snapshotLabel[view.vm.id] ?? ""}
            maxLength={80}
            placeholder="快照标签（可选）"
            aria-label="快照标签"
            onChange={(event) =>
              setSnapshotLabel((current) => ({
                ...current,
                [view.vm.id]: event.target.value,
              }))
            }
          />
          <button
            type="button"
            className="secondary sm"
            disabled={
              !supervisorAvailable || power !== "stopped" || Boolean(snapshotBusy[view.vm.id])
            }
            onClick={() => void createSnapshot(view)}
          >
            {snapshotBusy[view.vm.id] ? "处理中…" : "创建整机快照"}
          </button>
        </div>
        <p className="muted small">
          整机快照影响全部绑定项目；项目级备份请在项目页单独创建与恢复。
        </p>
      </section>
    </div>
  );
}
