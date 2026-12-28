/* eslint-disable react-hooks/set-state-in-effect -- backup snapshots reload from the server */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ProjectBackupImpact,
  ProjectBackupRecord,
  ProjectDetail,
} from "@agent-in-box/protocol";
import { AlertTriangle, Database, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "./api";
import { formatBytes, formatDate } from "./format";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu, useToast } from "./ui";

interface ProjectBackupPanelProps {
  project: ProjectDetail;
  revision: number;
  onChanged(): void;
}

export function ProjectBackupPanel({
  project,
  revision,
  onChanged,
}: ProjectBackupPanelProps): React.JSX.Element {
  const [backups, setBackups] = useState<ProjectBackupRecord[]>([]);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [impact, setImpact] = useState<ProjectBackupImpact | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ProjectBackupRecord | null>(null);
  const [pendingRestore, setPendingRestore] = useState<ProjectBackupRecord | null>(null);
  const impactGeneration = useRef(0);
  const toast = useToast();

  const projectId = project.project.id;

  useEffect(() => {
    setBackups([]);
    setImpact(null);
    setLoadError(null);
    setActionError(null);
    setConfirmError(null);
    setPendingDelete(null);
    setPendingRestore(null);
    setLoading(true);
  }, [projectId]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await api.projectBackups(projectId);
      setBackups(next);
      setLoadError(null);
    } catch (cause) {
      setLoadError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  async function run<T>(
    operation: () => Promise<T>,
    reportError: (message: string | null) => void = setActionError,
  ): Promise<T | null> {
    if (busy) return null;
    setBusy(true);
    reportError(null);
    try {
      const result = await operation();
      await load();
      onChanged();
      return result;
    } catch (cause) {
      reportError(errorMessage(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createBackup(): Promise<void> {
    const trimmedLabel = label.trim();
    const created = await run(() =>
      api.createProjectBackup(projectId, trimmedLabel ? { label: trimmedLabel } : {}),
    );
    if (created) {
      setLabel("");
      toast.success("已备份 " + created.bindings.length + " 个项目工作目录", {
        description: created.artifactSnapshot.length + " 个产物引用。",
      });
    }
  }

  async function inspect(backup: ProjectBackupRecord): Promise<void> {
    setActionError(null);
    const generation = ++impactGeneration.current;
    try {
      const next = await api.projectBackupImpact(projectId, backup.id);
      if (generation !== impactGeneration.current || next.backup.id !== backup.id) {
        return;
      }
      setImpact(next);
    } catch (cause) {
      if (generation !== impactGeneration.current) return;
      setActionError(errorMessage(cause));
    }
  }

  async function restore(backup: ProjectBackupRecord): Promise<void> {
    if (!impact || impact.backup.id !== backup.id) {
      setPendingRestore(null);
      return;
    }
    const target = impact;
    const restored = await run(
      () => api.restoreProjectBackup(projectId, backup.id, { confirm: true }),
      setConfirmError,
    );
    if (restored) {
      setPendingRestore(null);
      setConfirmError(null);
      setImpact((current) => (current === target ? null : current));
      toast.success("项目工作目录已恢复", {
        description: "共享虚拟机的其他项目目录和系统状态未回滚。",
      });
    }
  }

  async function verify(backup: ProjectBackupRecord): Promise<void> {
    const result = await run(() => api.verifyProjectBackup(projectId, backup.id));
    if (result) {
      if (result.ok) {
        toast.success("备份校验通过", {
          description:
            result.bindings.length +
            " 个工作目录和 " +
            result.artifacts.length +
            " 个产物引用哈希一致。",
        });
      } else {
        setActionError("备份校验失败：存在缺失或哈希不一致的文件。");
      }
    }
  }

  async function remove(backup: ProjectBackupRecord): Promise<void> {
    const removed = await run(() => api.deleteProjectBackup(projectId, backup.id), setConfirmError);
    if (removed) {
      setPendingDelete(null);
      setConfirmError(null);
      toast.success("项目备份已删除");
    }
  }

  return (
    <section className="card backup-panel" aria-labelledby="project-backup-title">
      <div className="card-h">
        <Database aria-hidden="true" />
        <h2 id="project-backup-title">项目备份</h2>
        <span className="spacer" />
        <span className="muted small">{backups.length} 份备份</span>
      </div>
      <div className="card-b stack">
        <p className="muted small">
          备份项目绑定的 Guest 工作目录和产物引用；恢复只覆盖本项目目录，不使用整机快照回滚。
        </p>

        {loadError ? (
          <ErrorState message={loadError} onRetry={() => void load()} />
        ) : (
          <>
            {actionError ? <ErrorState message={actionError} /> : null}
            <div className="backup-create">
              <input
                value={label}
                maxLength={80}
                placeholder="备份标签（可选）"
                aria-label="备份标签（可选）"
                onChange={(event) => setLabel(event.target.value)}
              />
              <button
                type="button"
                className="secondary sm"
                disabled={busy}
                onClick={() => void createBackup()}
              >
                {busy ? "处理中…" : "立即备份"}
              </button>
              <span className="muted xs">
                需要虚拟机运行且项目没有活动任务或活动 Worker；共享目录冲突会阻止恢复。
              </span>
            </div>

            {loading && backups.length === 0 ? (
              <LoadingState label="正在读取项目备份…" />
            ) : backups.length === 0 ? (
              <EmptyState
                icon={<Database aria-hidden="true" />}
                title="还没有项目备份"
                description="创建备份后，可以在这里校验或恢复项目工作目录。"
              />
            ) : (
              <ul className="mini-list">
                {backups.map((backup) => (
                  <li key={backup.id}>
                    <Database className="mini-ic" aria-hidden="true" />
                    <div className="m-main">
                      <strong className="truncate">{backup.label || "未命名备份"}</strong>
                      <span>
                        {formatDate(backup.createdAt)} · {BACKUP_STATUS_LABELS[backup.status]} ·{" "}
                        {backup.bindings.length} 个目录 · {backup.artifactSnapshot.length}{" "}
                        个产物引用
                      </span>
                      <div className="backup-binding-list">
                        {backup.bindings.map((binding) => (
                          <span key={binding.id} className="xs muted">
                            {binding.vmName} ·{" "}
                            <code className="inline">{binding.guestWorkspacePath}</code> ·{" "}
                            {binding.sizeBytes !== null ? formatBytes(binding.sizeBytes) : "—"} ·{" "}
                            {binding.fileCount ?? "—"} 个文件
                            {binding.status === "failed" && binding.errorMessage
                              ? " · 失败：" + binding.errorMessage
                              : ""}
                          </span>
                        ))}
                      </div>
                      {backup.errorMessage ? (
                        <span className="error-line xs">{backup.errorMessage}</span>
                      ) : null}
                    </div>
                    <MoreMenu
                      label={(backup.label || "未命名备份") + " 的操作"}
                      items={[
                        {
                          id: "restore",
                          label: "恢复…",
                          description: "先检查影响，再确认覆盖",
                          icon: RotateCcw,
                          danger: true,
                          disabled: busy,
                          onSelect: () => void inspect(backup),
                        },
                        {
                          id: "verify",
                          label: "校验备份",
                          description: "核对文件哈希",
                          icon: ShieldCheck,
                          disabled: busy,
                          onSelect: () => void verify(backup),
                        },
                        {
                          id: "delete",
                          label: "删除备份…",
                          description: "移除备份文件，不可撤销",
                          icon: Trash2,
                          danger: true,
                          disabled: busy,
                          onSelect: () => {
                            setConfirmError(null);
                            setPendingDelete(backup);
                          },
                        },
                      ]}
                    />
                  </li>
                ))}
              </ul>
            )}

            {impact ? (
              <div className="callout warn">
                <span className="c-ic" aria-hidden="true">
                  <AlertTriangle />
                </span>
                <div>
                  <strong>恢复影响：{impact.backup.label}</strong>
                  <p>{impact.warning}</p>
                  {impact.otherProjects.length > 0 ? (
                    <p className="muted small">
                      共享虚拟机上的其他项目不会被恢复：
                      {impact.otherProjects.map((other) => other.name).join("、")}
                    </p>
                  ) : null}
                  {impact.conflicts.length > 0 ? (
                    <ul className="conflict-list">
                      {impact.conflicts.map((conflict) => (
                        <li key={conflict.bindingId + "-" + conflict.reason}>
                          <span className="error-line small">{conflict.message}</span>
                          {conflict.affectedProjects.length > 0 ? (
                            <span className="muted small">
                              {" "}
                              涉及项目：
                              {conflict.affectedProjects.map((other) => other.name).join("、")}
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <div className="flex wrap">
                  <button type="button" className="secondary sm" onClick={() => setImpact(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="danger sm"
                    disabled={busy || impact.blocked}
                    onClick={() => {
                      setConfirmError(null);
                      setPendingRestore(impact.backup);
                    }}
                  >
                    继续恢复
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <ConfirmDialog
        open={pendingRestore !== null}
        title="恢复这个备份？"
        description={
          pendingRestore
            ? "会用「" +
              (pendingRestore.label || "未命名备份") +
              "」覆盖本项目当前工作目录；共享虚拟机上其他项目的目录不会回滚。"
            : ""
        }
        confirmLabel="确认恢复"
        danger
        busy={busy}
        busyLabel="正在恢复…"
        error={confirmError}
        onConfirm={() => {
          if (pendingRestore) void restore(pendingRestore);
        }}
        onCancel={() => {
          setPendingRestore(null);
          setConfirmError(null);
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除这个备份？"
        description={
          pendingDelete
            ? "会移除备份「" + (pendingDelete.label || "未命名备份") + "」的文件，此操作不可撤销。"
            : ""
        }
        confirmLabel="删除备份"
        danger
        busy={busy}
        busyLabel="正在删除…"
        error={confirmError}
        onConfirm={() => {
          if (pendingDelete) void remove(pendingDelete);
        }}
        onCancel={() => {
          setPendingDelete(null);
          setConfirmError(null);
        }}
      />
    </section>
  );
}

const BACKUP_STATUS_LABELS: Record<ProjectBackupRecord["status"], string> = {
  creating: "创建中",
  available: "可用",
  failed: "失败",
  restoring: "恢复中",
  restored: "已恢复",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
