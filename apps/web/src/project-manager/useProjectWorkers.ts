/* eslint-disable react-hooks/set-state-in-effect -- selected project changes reset session state */
import { useCallback, useEffect, useState } from "react";
import type { ConversationRecord, ProjectDetail, WorkerView } from "@agent-in-box/protocol";
import { api } from "../api";
import type { ToastApi } from "../ui";
import { useModalFocus } from "../useModalFocus";
import { errorMessage } from "../errorMessage";
import { primaryBindingOf, type ProjectTab } from "./projectManagerModel";

interface UseProjectWorkersInput {
  detail: ProjectDetail | null;
  selectedTab: ProjectTab;
  revision: number;
  busy: boolean;
  focusConversationId: string | null | undefined;
  onSelectTab(tab: ProjectTab): void;
  onConversationFocusApplied: (() => void) | undefined;
  onChanged(): Promise<void>;
  toast: ToastApi;
}

/** Owns the shared Worker roster, conversation focus requests and the new-conversation dialog. */
export function useProjectWorkers({
  detail,
  selectedTab,
  revision,
  busy,
  focusConversationId,
  onSelectTab,
  onConversationFocusApplied,
  onChanged,
  toast,
}: UseProjectWorkersInput) {
  const [conversationDialogOpen, setConversationDialogOpen] = useState(false);
  const [newConversationTitle, setNewConversationTitle] = useState("");
  const [newConversationVmId, setNewConversationVmId] = useState("");
  const [conversationDialogError, setConversationDialogError] = useState<string | null>(null);
  const [conversationBusy, setConversationBusy] = useState(false);
  const [sessionActionError, setSessionActionError] = useState<string | null>(null);
  const [startingConversationId, setStartingConversationId] = useState<string | null>(null);
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [workersProjectId, setWorkersProjectId] = useState<string | null>(null);
  const [loadingWorkers, setLoadingWorkers] = useState(true);
  const [workersError, setWorkersError] = useState<string | null>(null);
  const [workersToken, setWorkersToken] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{
    conversationId: string;
    focusComposer: boolean;
  } | null>(null);
  const [scrollConversationId, setScrollConversationId] = useState<string | null>(null);
  const conversationDialogRef = useModalFocus<HTMLFormElement>(
    conversationDialogOpen,
    closeConversationDialog,
  );
  const detailProjectId = detail?.project.id ?? null;
  const archived = detail?.project.archivedAt != null;

  useEffect(() => {
    if (!scrollConversationId || selectedTab !== "sessions") return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById("conversation-" + scrollConversationId);
      if (!element) return;
      element.scrollIntoView({ behavior: "smooth", block: "center" });
      setScrollConversationId(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollConversationId, selectedTab, detail?.conversations.length]);

  useEffect(() => {
    setWorkers([]);
    setWorkersProjectId(null);
    setLoadingWorkers(true);
    setWorkersError(null);
    setSessionActionError(null);
    setFocusRequest(null);
    setStartingConversationId(null);
    setConversationDialogOpen(false);
    setConversationDialogError(null);
  }, [detailProjectId]);

  // Single owner of the project's Worker roster: WorkerPanel shares this list
  // instead of issuing its own request on every refresh.
  useEffect(() => {
    if (!detailProjectId || selectedTab !== "sessions") return;
    let active = true;
    setLoadingWorkers(true);
    void api
      .workers(detailProjectId)
      .then((items) => {
        if (!active) return;
        setWorkers(items);
        setWorkersProjectId(detailProjectId);
        setWorkersError(null);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setWorkersProjectId(detailProjectId);
        setWorkersError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoadingWorkers(false);
      });
    return () => {
      active = false;
    };
  }, [detailProjectId, selectedTab, revision, workersToken]);

  const reloadWorkers = useCallback(() => {
    setWorkersToken((value) => value + 1);
  }, []);

  const handleFocusConversationApplied = useCallback(() => {
    setFocusRequest(null);
  }, []);

  // Requests from outside ProjectManager (e.g. TaskBoard) open the conversation
  // directly in the Worker chat below instead of stopping on its list row.
  useEffect(() => {
    if (!focusConversationId || !detail) return;
    if (detail.project.archivedAt == null) {
      onSelectTab("sessions");
      setFocusRequest({ conversationId: focusConversationId, focusComposer: false });
    }
    onConversationFocusApplied?.();
  }, [focusConversationId, detail, onSelectTab, onConversationFocusApplied]);

  function openConversationDialog(): void {
    if (archived || !detail) return;
    const binding = primaryBindingOf(detail);
    setNewConversationTitle("");
    setNewConversationVmId(binding?.vm.id ?? "");
    setConversationDialogError(null);
    setConversationDialogOpen(true);
  }

  function closeConversationDialog(): void {
    if (conversationBusy) return;
    setConversationDialogOpen(false);
    setConversationDialogError(null);
  }

  async function createConversation(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || conversationBusy) return;
    const projectId = detail.project.id;
    const title = newConversationTitle.trim() || "新会话";
    const binding =
      detail.bindings.find((item) => item.vm.id === newConversationVmId) ??
      primaryBindingOf(detail);
    setConversationBusy(true);
    setConversationDialogError(null);
    setSessionActionError(null);
    let created: ConversationRecord;
    try {
      created = await api.createProjectConversation(projectId, title);
    } catch (cause) {
      setConversationDialogError(errorMessage(cause));
      setConversationBusy(false);
      return;
    }
    setConversationDialogOpen(false);
    onSelectTab("sessions");
    try {
      if (binding && (binding.vm.powerState === "running" || binding.vm.targetKind === "ssh")) {
        try {
          const worker = await api.createWorker({
            projectId,
            vmId: binding.vm.id,
            conversationId: created.id,
          });
          setWorkers((current) => [
            ...current.filter((item) => item.worker.id !== worker.worker.id),
            worker,
          ]);
          setFocusRequest({ conversationId: created.id, focusComposer: true });
          toast.success("会话已创建，Worker 已启动", { description: "可以在下方直接输入任务。" });
        } catch (cause) {
          const reason = errorMessage(cause);
          toast.error("会话已创建；Worker 启动失败", {
            description: reason + "。可在会话里重新启动 Worker。",
          });
          setScrollConversationId(created.id);
        }
      } else if (binding) {
        toast.info("会话已创建；启动虚拟机后可在会话里启动 Worker", {
          description: "虚拟机「" + binding.vm.name + "」当前未运行。",
        });
        setScrollConversationId(created.id);
      } else {
        toast.info("会话已创建", {
          description: "项目还没有绑定虚拟机，请先在「设置」标签绑定虚拟机后再启动 Worker。",
        });
        setScrollConversationId(created.id);
      }
      await onChanged();
    } catch (cause) {
      setSessionActionError(errorMessage(cause));
    } finally {
      setConversationBusy(false);
    }
  }

  function conversationHasWorker(conversationId: string): boolean {
    return workers.some((item) => item.worker.conversationId === conversationId);
  }

  async function startConversationWorker(
    conversation: ConversationRecord,
    vmId?: string,
  ): Promise<void> {
    if (!detail || busy || startingConversationId || conversationBusy) return;
    const binding =
      (vmId ? detail.bindings.find((item) => item.vm.id === vmId) : undefined) ??
      primaryBindingOf(detail);
    // SSH targets auto-connect when the Worker starts; local VMs still require running.
    if (!binding || (binding.vm.targetKind !== "ssh" && binding.vm.powerState !== "running")) {
      return;
    }
    setStartingConversationId(conversation.id);
    setSessionActionError(null);
    try {
      const created = await api.createWorker({
        projectId: detail.project.id,
        vmId: binding.vm.id,
        conversationId: conversation.id,
      });
      setWorkers((current) => [
        ...current.filter((item) => item.worker.id !== created.worker.id),
        created,
      ]);
      setFocusRequest({ conversationId: conversation.id, focusComposer: false });
      toast.success("已为会话「" + conversation.title + "」启动 Worker", {
        description: `执行目标：${binding.vm.name}${binding.vm.targetKind === "ssh" ? "（SSH 远程主机）" : ""}`,
      });
      await onChanged();
    } catch (cause) {
      setSessionActionError(errorMessage(cause));
    } finally {
      setStartingConversationId(null);
    }
  }

  function openConversation(conversationId: string): void {
    if (!detail) return;
    // "打开" only navigates. Starting a Worker stays an explicit action on the
    // conversation row or in the Worker panel's callout.
    onSelectTab("sessions");
    setFocusRequest({ conversationId, focusComposer: false });
  }

  return {
    workers,
    setWorkers,
    workersProjectId,
    loadingWorkers,
    workersError,
    reloadWorkers,
    focusRequest,
    sessionActionError,
    startingConversationId,
    handleFocusConversationApplied,
    conversationDialogRef,
    conversationDialogOpen,
    newConversationTitle,
    setNewConversationTitle,
    newConversationVmId,
    setNewConversationVmId,
    conversationDialogError,
    conversationBusy,
    openConversationDialog,
    closeConversationDialog,
    createConversation,
    conversationHasWorker,
    startConversationWorker,
    openConversation,
  };
}
