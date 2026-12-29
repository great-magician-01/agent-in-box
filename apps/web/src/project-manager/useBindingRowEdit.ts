import { useState } from "react";
import type { ProjectBindingView } from "@agent-in-box/protocol";
import { errorMessage } from "../errorMessage";

interface UseBindingRowEditInput {
  item: ProjectBindingView;
  currentProjectId: string;
  onChanged(): Promise<void>;
  onError(message: string | null): void;
}

/** Owns one binding row's workspace draft and its in-flight guard. */
export function useBindingRowEdit({
  item,
  currentProjectId,
  onChanged,
  onError,
}: UseBindingRowEditInput) {
  const [workspace, setWorkspace] = useState(item.binding.guestWorkspacePath);
  const [rowBusy, setRowBusy] = useState(false);
  const others = item.sharedProjects.filter((project) => project.id !== currentProjectId);

  async function update(action: () => Promise<unknown>): Promise<void> {
    if (rowBusy) return;
    setRowBusy(true);
    onError(null);
    try {
      await action();
      await onChanged();
    } catch (cause) {
      onError(errorMessage(cause));
    } finally {
      setRowBusy(false);
    }
  }

  return { workspace, setWorkspace, rowBusy, others, update };
}
