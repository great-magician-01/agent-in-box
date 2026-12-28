import type { VmSnapshotImpact } from "@agent-in-box/protocol";
import { VM_POWER_STATE_LABELS } from "./format";
import { ConfirmDialog } from "./ui";

interface SnapshotRestoreDialogProps {
  impact: VmSnapshotImpact | null;
  acknowledged: boolean;
  busy: boolean;
  error: string | null;
  onAcknowledged(value: boolean): void;
  onCancel(): void;
  onConfirm(): void;
}

export function SnapshotRestoreDialog(props: SnapshotRestoreDialogProps): React.JSX.Element {
  const { impact, acknowledged, busy, error, onAcknowledged, onCancel, onConfirm } = props;
  return (
    <ConfirmDialog
      open={impact !== null}
      title={impact ? `恢复整机快照「${impact.snapshot.label}」？` : "恢复整机快照？"}
      description={impact ? impact.warning : ""}
      confirmLabel="恢复整机快照"
      danger
      busy={Boolean(impact && (impact.blocked || busy))}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      {impact && (
        <>
          <p className="muted small">
            快照时间：{new Date(impact.snapshot.createdAt).toLocaleString("zh-CN")} ·
            虚拟机当前状态：{VM_POWER_STATE_LABELS[impact.vmPowerState]} · 快照时绑定项目：
            {impact.snapshot.affectedProjects.map((project) => project.name).join("、") || "无"}
          </p>
          {impact.bindingSetChanged && (
            <p className="warning-line small">
              快照创建后项目绑定发生了变化；恢复会影响当前全部绑定项目。
            </p>
          )}
          <ul className="vm-restore-projects">
            {impact.affectedProjects.map((project) => (
              <li key={project.id}>
                <strong>{project.name}</strong>
                <span className="muted small">
                  {project.archivedAt ? "已归档 · " : ""}活动任务 {project.activeTaskCount} ·
                  最近活动{" "}
                  {project.lastActivityAt
                    ? new Date(project.lastActivityAt).toLocaleString("zh-CN")
                    : "无记录"}
                </span>
              </li>
            ))}
          </ul>
          {impact.blocked && (
            <div className="notice" role="alert">
              {impact.conflicts.map((conflict) => (
                <p key={conflict.reason}>{conflict.message}</p>
              ))}
            </div>
          )}
          {impact.requiresConfirmation && !impact.blocked && (
            <label className="toggle">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => onAcknowledged(event.target.checked)}
              />
              <span>
                我确认恢复整机快照会影响上述全部 {impact.affectedProjects.length} 个项目。
              </span>
            </label>
          )}
          {error && (
            <p className="error-line small" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </ConfirmDialog>
  );
}
