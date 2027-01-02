import { useState } from "react";
import { FolderDown } from "lucide-react";
import type { SaveProjectDeliverablesResult } from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";
import { ConfirmDialog, useToast } from "../ui";

export interface DeliverableRef {
  taskId: string;
  artifactId: string;
}

type ConflictItem = SaveProjectDeliverablesResult["conflicts"][number];

/**
 * Saves verified task artifacts into the project's persisted local directory.
 * Existing files are never replaced until the user explicitly confirms.
 */
export function DeliverableSaveControl({
  projectId,
  items,
  label = "保存到本机目录",
  disabled = false,
}: {
  projectId: string;
  items: DeliverableRef[];
  label?: string;
  disabled?: boolean;
}): React.JSX.Element {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<ConflictItem[] | null>(null);
  const [overwriteError, setOverwriteError] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  async function save(targetItems: DeliverableRef[], overwrite: boolean): Promise<void> {
    if (busy || targetItems.length === 0) return;
    setBusy(true);
    setInlineError(null);
    if (overwrite) setOverwriteError(null);
    try {
      const res = await api.saveProjectDeliverables(projectId, targetItems, overwrite);
      if (res.saved.length > 0) {
        toast.success(
          res.saved.some((item) => item.overwritten)
            ? `已保存 ${res.saved.length} 个交付文件到本机目录（同名文件已覆盖）`
            : `已保存 ${res.saved.length} 个交付文件到本机目录`,
        );
      }
      if (res.conflicts.length > 0) {
        setConflicts(res.conflicts);
      } else if (overwrite && res.failures.length > 0) {
        // Overwrite failures can arrive with HTTP 200 and empty conflicts (e.g. locked
        // files). Keep only those failed items in the open dialog so the error is
        // visible via `error` and the user can retry the failed subset.
        setConflicts((current) => {
          if (!current) return current;
          const failedKeys = new Set(
            res.failures.map((item) => `${item.taskId}:${item.artifactId}`),
          );
          const remaining = current.filter((item) =>
            failedKeys.has(`${item.taskId}:${item.artifactId}`),
          );
          return remaining.length > 0 ? remaining : current;
        });
      } else {
        setConflicts(null);
      }
      if (res.failures.length > 0) {
        const text = res.failures.map((item) => item.message).join("；");
        if (overwrite) setOverwriteError(text);
        else setInlineError(text);
      }
    } catch (cause) {
      const message = errorMessage(cause);
      if (overwrite) setOverwriteError(message);
      else setInlineError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="deliverable-save-control">
      <button
        type="button"
        className="secondary sm"
        disabled={disabled || busy || items.length === 0}
        onClick={() => {
          setConflicts(null);
          setOverwriteError(null);
          void save(items, false);
        }}
      >
        <FolderDown aria-hidden="true" />
        {busy ? "正在保存…" : label}
      </button>
      {inlineError && !conflicts ? (
        <p className="error-line xs deliverable-error" role="alert">
          {inlineError}
        </p>
      ) : null}
      <ConfirmDialog
        open={conflicts !== null}
        title={
          conflicts && conflicts.length > 1
            ? `${conflicts.length} 个同名文件已存在，是否覆盖？`
            : "同名文件已存在，是否覆盖？"
        }
        description="本机目录里已有同名文件。只有确认后才会覆盖这些文件；选择「保留原文件」则不会改动它们。"
        confirmLabel="覆盖保存"
        cancelLabel="保留原文件"
        danger
        busy={busy}
        busyLabel="正在覆盖保存…"
        error={overwriteError}
        onCancel={() => {
          if (busy) return;
          setConflicts(null);
          setOverwriteError(null);
        }}
        onConfirm={() => {
          if (!conflicts) return;
          void save(
            conflicts.map((item) => ({ taskId: item.taskId, artifactId: item.artifactId })),
            true,
          );
        }}
      >
        {conflicts ? (
          <ul className="workspace-conflict-list">
            {conflicts.map((item) => (
              <li key={`${item.taskId}:${item.artifactId}`}>
                <strong>{item.fileName}</strong>
                <code className="workspace-path-code">{item.path}</code>
              </li>
            ))}
          </ul>
        ) : null}
        {overwriteError ? null : inlineError && conflicts ? (
          <p className="muted small">{inlineError}</p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
