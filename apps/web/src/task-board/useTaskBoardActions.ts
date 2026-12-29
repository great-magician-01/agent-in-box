import { useEffect, useState } from "react";
import type { InboxFileRecord, ProjectDetail, TaskBoardItem } from "@agent-in-box/protocol";
import { api } from "../api";
import type { ToastApi } from "../ui";
import { useModalFocus } from "../useModalFocus";
import { apiErrorMessage, userFacingError } from "../errorMessage";

interface UseTaskBoardActionsInput {
  selectedProject: ProjectDetail | null;
  onSelectTask(taskId: string | null): void;
  onSelectProject(projectId: string): void;
  onChanged(): Promise<void>;
  toast: ToastApi;
}

/** Owns the create-task form, mutation runner and cancel/reject confirmation targets. */
export function useTaskBoardActions({
  selectedProject,
  onSelectTask,
  onSelectProject,
  onChanged,
  toast,
}: UseTaskBoardActionsInput) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [objective, setObjective] = useState("");
  const [vmId, setVmId] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [priority, setPriority] = useState(0);
  const [dependencyId, setDependencyId] = useState("");
  const [inboxFiles, setInboxFiles] = useState<InboxFileRecord[]>([]);
  const [attachmentIds, setAttachmentIds] = useState<string[]>([]);
  const [cancelTarget, setCancelTarget] = useState<TaskBoardItem | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{ id: string; summary: string } | null>(null);
  const createPanelRef = useModalFocus<HTMLFormElement>(createOpen, closeCreate);

  useEffect(() => {
    const projectId = selectedProject?.project.id;
    if (!createOpen || !projectId) return;
    let active = true;
    void api
      .inbox(projectId)
      .then((result) => {
        if (active) setInboxFiles(result.items);
      })
      .catch((cause: unknown) => {
        if (active) setError(apiErrorMessage(cause, "加载可附加文件失败"));
      });
    return () => {
      active = false;
    };
  }, [createOpen, selectedProject?.project.id]);

  const primaryBinding =
    selectedProject?.bindings.find((item) => item.binding.isPrimary) ??
    selectedProject?.bindings[0];
  const selectedVmId = selectedProject?.bindings.some((item) => item.vm.id === vmId)
    ? vmId
    : (primaryBinding?.vm.id ?? "");
  const selectedConversationId = selectedProject?.conversations.some(
    (item) => item.id === conversationId,
  )
    ? conversationId
    : (selectedProject?.conversations[0]?.id ?? "");
  const canCreate = Boolean(selectedProject && selectedProject.project.archivedAt === null);

  async function run<T>(action: () => Promise<T>, successMessage?: string): Promise<T | null> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      await onChanged();
      if (successMessage) toast.success(successMessage);
      return result;
    } catch (cause) {
      setError(userFacingError(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createTask(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!selectedProject || !selectedVmId || !objective.trim()) return;
    const result = await run(() =>
      api.createTask(
        {
          projectId: selectedProject.project.id,
          vmId: selectedVmId,
          ...(selectedConversationId ? { originConversationId: selectedConversationId } : {}),
          objective,
          priority,
          ...(dependencyId ? { dependsOn: [dependencyId] } : {}),
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        },
        crypto.randomUUID(),
      ),
    );
    if (result) {
      setObjective("");
      setDependencyId("");
      setAttachmentIds([]);
      setCreateOpen(false);
      toast.success("任务已创建并入队");
      onSelectTask(result.task.id);
    }
  }

  async function uploadTaskAttachments(event: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (!selectedProject || files.length === 0) return;
    if (files.length + attachmentIds.length > 8) {
      setError("每个任务最多附加 8 个文件");
      return;
    }
    const uploaded = await run(async () => {
      const result: InboxFileRecord[] = [];
      for (const file of files) {
        result.push(await api.uploadInboxFile(file, selectedProject.project.id));
      }
      return result;
    }, "文件已上传并附加到任务");
    if (uploaded) {
      setInboxFiles((current) => [...uploaded, ...current]);
      setAttachmentIds((current) => [...current, ...uploaded.map((file) => file.id)]);
    }
  }

  async function confirmCancel(): Promise<void> {
    if (!cancelTarget) return;
    const result = await run(() => api.cancelTask(cancelTarget.id, "用户从看板取消"), "任务已取消");
    if (result) setCancelTarget(null);
  }

  async function confirmReject(): Promise<void> {
    if (!rejectTarget) return;
    const result = await run(
      () => api.rejectApproval(rejectTarget.id, "界面拒绝"),
      "已拒绝这次操作",
    );
    if (result) setRejectTarget(null);
  }

  function closeCreate(): void {
    setCreateOpen(false);
    setAttachmentIds([]);
    setError(null);
  }

  function openCreateTask(): void {
    if (!canCreate) return;
    setError(null);
    setCreateOpen(true);
  }

  function changeCreateProject(projectId: string): void {
    if (!projectId || projectId === selectedProject?.project.id) return;
    setVmId("");
    setConversationId("");
    setDependencyId("");
    setAttachmentIds([]);
    onSelectProject(projectId);
  }

  return {
    busy,
    error,
    setError,
    createOpen,
    objective,
    setObjective,
    vmId,
    setVmId,
    conversationId,
    setConversationId,
    priority,
    setPriority,
    dependencyId,
    setDependencyId,
    inboxFiles,
    attachmentIds,
    setAttachmentIds,
    uploadTaskAttachments,
    cancelTarget,
    setCancelTarget,
    rejectTarget,
    setRejectTarget,
    createPanelRef,
    selectedVmId,
    selectedConversationId,
    canCreate,
    run,
    createTask,
    confirmCancel,
    confirmReject,
    closeCreate,
    openCreateTask,
    changeCreateProject,
  };
}
