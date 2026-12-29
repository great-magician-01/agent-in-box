/* eslint-disable react-hooks/set-state-in-effect -- selected server records initialize edit forms */
import { useEffect, useRef, useState } from "react";
import type { ProjectDetail } from "@agent-in-box/protocol";
import { api } from "../api";
import type { ToastApi } from "../ui";
import { useModalFocus } from "../useModalFocus";
import { errorMessage as formatErrorMessage } from "../errorMessage";
import { DEFAULT_LINUX_WORKSPACE, type ProjectTab } from "./projectManagerModel";

interface UseProjectManagerStateInput {
  detail: ProjectDetail | null;
  onSelect(projectId: string): void;
  onSelectTab(tab: ProjectTab): void;
  onChanged(): Promise<void>;
  toast: ToastApi;
}

/** Owns busy state, the mutation runner and the create/edit/archive/delete dialogs. */
export function useProjectManagerState({
  detail,
  onSelect,
  onSelectTab,
  onChanged,
  toast,
}: UseProjectManagerStateInput) {
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [workspace, setWorkspace] = useState(DEFAULT_LINUX_WORKSPACE);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editWorkspace, setEditWorkspace] = useState("");
  const [editMcpEnabled, setEditMcpEnabled] = useState(false);
  const [projectConfirm, setProjectConfirm] = useState<"archive" | "delete" | null>(null);
  const loadedProjectId = useRef<string | null>(null);
  const createDialogRef = useModalFocus<HTMLFormElement>(createOpen, closeCreateDialog);
  const editDialogRef = useModalFocus<HTMLFormElement>(editOpen, closeEditDialog);

  useEffect(() => {
    if (!detail) {
      loadedProjectId.current = null;
      return;
    }
    // Background task invalidations reload detail; never overwrite a form
    // the operator is currently editing just because the object identity changed.
    if (loadedProjectId.current === detail.project.id) return;
    loadedProjectId.current = detail.project.id;
    setEditName(detail.project.name);
    setEditDescription(detail.project.description);
    setEditWorkspace(detail.project.workspaceConfig.defaultGuestWorkspacePath);
    setEditMcpEnabled(detail.project.agentConfig.mcpEnabled);
  }, [detail]);

  useEffect(() => {
    setErrorMessage(null);
  }, [detail?.project.id]);

  async function run<T>(
    action: () => Promise<T>,
    reportError: (message: string | null) => void = setErrorMessage,
  ): Promise<T | null> {
    if (busy) return null;
    setBusy(true);
    reportError(null);
    try {
      const result = await action();
      await onChanged();
      return result;
    } catch (cause) {
      reportError(formatErrorMessage(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createProject(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const created = await run(
      () =>
        api.createProject({
          name,
          description,
          workspaceConfig: { defaultGuestWorkspacePath: workspace },
        }),
      setCreateError,
    );
    if (created) {
      setName("");
      setDescription("");
      setWorkspace(DEFAULT_LINUX_WORKSPACE);
      setCreateOpen(false);
      setCreateError(null);
      onSelectTab("overview");
      onSelect(created.project.id);
      toast.success("项目已创建");
    }
  }

  async function saveProject(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail) return;
    const updated = await run(
      () =>
        api.updateProject(detail.project.id, {
          name: editName,
          description: editDescription,
          workspaceConfig: { defaultGuestWorkspacePath: editWorkspace },
          agentConfig: { mcpEnabled: editMcpEnabled },
        }),
      setEditError,
    );
    if (updated) {
      setEditOpen(false);
      setEditError(null);
      toast.success("项目已保存");
    }
  }

  async function archiveProject(): Promise<void> {
    if (!detail) return;
    const archived = await run(() => api.archiveProject(detail.project.id), setConfirmError);
    if (archived) {
      setProjectConfirm(null);
      setConfirmError(null);
      toast.success("项目已归档");
    }
  }

  async function deleteProject(): Promise<void> {
    if (!detail) return;
    const deleted = await run(() => api.deleteProject(detail.project.id), setConfirmError);
    if (deleted) {
      setProjectConfirm(null);
      setConfirmError(null);
      toast.success("项目已删除");
    }
  }

  async function restoreProject(): Promise<void> {
    if (!detail) return;
    const restored = await run(() => api.restoreProject(detail.project.id));
    if (restored) toast.success("项目已恢复");
  }

  function closeCreateDialog(): void {
    setCreateOpen(false);
    setCreateError(null);
  }

  function closeEditDialog(): void {
    setEditOpen(false);
    setEditError(null);
  }

  function openCreate(): void {
    setCreateError(null);
    setCreateOpen(true);
  }

  function openEdit(): void {
    if (!detail) return;
    setEditName(detail.project.name);
    setEditDescription(detail.project.description);
    setEditWorkspace(detail.project.workspaceConfig.defaultGuestWorkspacePath);
    setEditMcpEnabled(detail.project.agentConfig.mcpEnabled);
    setEditError(null);
    setEditOpen(true);
  }

  function requestProjectConfirm(kind: "archive" | "delete"): void {
    setConfirmError(null);
    setProjectConfirm(kind);
  }

  return {
    busy,
    createOpen,
    editOpen,
    errorMessage,
    setErrorMessage,
    createError,
    editError,
    confirmError,
    setConfirmError,
    name,
    setName,
    description,
    setDescription,
    workspace,
    setWorkspace,
    editName,
    setEditName,
    editDescription,
    setEditDescription,
    editWorkspace,
    setEditWorkspace,
    editMcpEnabled,
    setEditMcpEnabled,
    projectConfirm,
    setProjectConfirm,
    createDialogRef,
    editDialogRef,
    run,
    createProject,
    saveProject,
    archiveProject,
    deleteProject,
    restoreProject,
    openCreate,
    closeCreateDialog,
    openEdit,
    closeEditDialog,
    requestProjectConfirm,
  };
}
