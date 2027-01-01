/* eslint-disable react-hooks/set-state-in-effect -- selected project changes reset session state */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationRecord, ProjectDetail, WorkerView } from "@agent-in-box/protocol";
import { api, isApiTimeoutError } from "../api";
import type { ToastApi } from "../ui";
import { useModalFocus } from "../useModalFocus";
import { apiErrorMessage, errorMessage } from "../errorMessage";
import { vmWorkerStartGate } from "../vm-provisioning-gate";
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

function isActiveWorkerFor(worker: WorkerView, conversationId: string, vmId?: string): boolean {
  return (
    worker.worker.conversationId === conversationId &&
    worker.worker.archivedAt == null &&
    (vmId === undefined || worker.worker.vmId === vmId)
  );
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
  const [retryingProvisioningVmId, setRetryingProvisioningVmId] = useState<string | null>(null);
  const [startingProgressMessage, setStartingProgressMessage] = useState<string | null>(null);
  const startingIdsRef = useRef<Set<string>>(new Set());
  const createConversationBusyRef = useRef(false);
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
    setRetryingProvisioningVmId(null);
    setStartingProgressMessage(null);
    startingIdsRef.current.clear();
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
    if (!detail || conversationBusy || createConversationBusyRef.current) return;
    const projectId = detail.project.id;
    const title = newConversationTitle.trim() || "新会话";
    const binding =
      detail.bindings.find((item) => item.vm.id === newConversationVmId) ??
      primaryBindingOf(detail);
    createConversationBusyRef.current = true;
    setConversationBusy(true);
    setConversationDialogError(null);
    setSessionActionError(null);
    let created: ConversationRecord;
    try {
      created = await api.createProjectConversation(projectId, title);
    } catch (cause) {
      setConversationDialogError(errorMessage(cause));
      setConversationBusy(false);
      createConversationBusyRef.current = false;
      return;
    }
    setConversationDialogOpen(false);
    onSelectTab("sessions");
    const localGate =
      binding && binding.vm.targetKind !== "ssh" ? vmWorkerStartGate(binding.vm) : null;
    const provisioningBlocked =
      localGate?.kind === "provisioning_in_progress" || localGate?.kind === "provisioning_failed";
    try {
      if (
        binding &&
        !provisioningBlocked &&
        (binding.vm.powerState === "running" || binding.vm.targetKind === "ssh")
      ) {
        const outcome = await startWorkerForBinding(projectId, binding, created, workers);
        if (outcome.ok && outcome.worker) {
          setFocusRequest({ conversationId: created.id, focusComposer: true });
          toast.success("会话已创建，Worker 已启动", { description: "可以在下方直接输入任务。" });
        } else if (outcome.ok) {
          toast.info("会话已创建，该会话已有 Worker 正在运行", {
            description: "已为你打开现有 Worker 对话，避免重复创建。",
          });
        } else {
          toast.error("会话已创建；Worker 启动失败", {
            description:
              (outcome.error ?? "请稍后在会话里重新启动 Worker") + "。可在会话里重新启动 Worker。",
          });
          setScrollConversationId(created.id);
        }
      } else if (binding && provisioningBlocked && localGate?.reason) {
        // Conversation itself is useful now: create it, skip Worker auto-start
        // and tell the user plainly how to finish/recover system setup first.
        toast.info(
          localGate.kind === "provisioning_failed"
            ? "会话已创建；请先恢复系统初始化再启动 Worker"
            : "会话已创建；系统初始化完成后再启动 Worker",
          { description: localGate.reason },
        );
        setSessionActionError(localGate.reason);
        setScrollConversationId(created.id);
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
      setSessionActionError(apiErrorMessage(cause));
    } finally {
      setConversationBusy(false);
      createConversationBusyRef.current = false;
    }
  }

  function conversationHasWorker(conversationId: string): boolean {
    return workers.some((item) => item.worker.conversationId === conversationId);
  }

  /**
   * Shared safe start path:
   *  - blocks cross-host conflict for SSH before any remote deployment happens;
   *  - ensures SSH workspace exists & is writable (auto-connects target idempotently);
   *  - polls live deployment progress into startingProgressMessage;
   *  - reconciles existing workers on timeout/retry so duplicates are never created.
   */
  async function startWorkerForBinding(
    projectId: string,
    binding: ProjectDetail["bindings"][number],
    conversation: ConversationRecord,
    currentWorkers: WorkerView[],
  ): Promise<{ ok: boolean; worker?: WorkerView; reused?: boolean; error?: string }> {
    const vmId = binding.vm.id;
    const isSsh = binding.vm.targetKind === "ssh";
    if (!isSsh) {
      const gate = vmWorkerStartGate(binding.vm);
      if (gate.blocked) {
        const msg = gate.reason ?? "虚拟机尚未就绪，暂时不能启动 Worker";
        setSessionActionError(msg);
        setStartingProgressMessage(null);
        return { ok: false, error: msg };
      }
    }
    setStartingProgressMessage(isSsh ? "正在检查远程主机连接与工作目录…" : "正在启动 Worker…");
    let stopPolling: (() => void) | null = null;
    try {
      const latest = await api.workers(projectId).catch(() => currentWorkers);
      const sameTarget = latest.find((w) => isActiveWorkerFor(w, conversation.id, vmId));
      if (sameTarget) {
        // A previous slow/timed-out request may already have created this worker.
        setFocusRequest({ conversationId: conversation.id, focusComposer: false });
        return { ok: true, worker: sameTarget, reused: true };
      }
      if (isSsh) {
        const otherHost = latest.find(
          (w) => isActiveWorkerFor(w, conversation.id) && w.worker.vmId !== vmId,
        );
        if (otherHost) {
          const name =
            detail?.bindings.find((b) => b.vm.id === otherHost.worker.vmId)?.vm.name ??
            otherHost.worker.vmId;
          const msg = `会话已在执行目标「${name}」上绑定 Worker（单会话单主机）。请使用原目标启动或打开对话，或为「${binding.vm.name}」新建会话。`;
          setSessionActionError(msg);
          return { ok: false, error: msg };
        }
      }

      if (isSsh && typeof api.checkSshTargetWorkspace === "function") {
        if (typeof api.getSshTarget === "function") {
          const timer = window.setInterval(() => {
            void api
              .getSshTarget(vmId)
              .then((info) => {
                if (info.connectionPhase === "connecting" && info.progressMessage) {
                  setStartingProgressMessage(info.progressMessage);
                }
              })
              .catch(() => undefined);
          }, 2_500);
          stopPolling = () => window.clearInterval(timer);
        }
        try {
          await api.checkSshTargetWorkspace(vmId, {
            path: binding.binding.guestWorkspacePath,
            create: true,
          });
        } catch (cause) {
          const msg = isApiTimeoutError(cause)
            ? "远程主机首次连接部署等待超时：后台可能仍在安装运行时，请稍后直接点击「重试连接并启动 Worker」（会复用已上传进度，不会重复部署）。"
            : `远端工作目录预检未通过：${apiErrorMessage(cause)}。请检查目录权限（或先到「设置」修改绑定目录）后重试。`;
          setSessionActionError(msg);
          return { ok: false, error: msg };
        } finally {
          stopPolling?.();
          stopPolling = null;
        }
        setStartingProgressMessage("工作目录已就绪，正在启动 Worker 会话…");
      }

      try {
        const created = await api.createWorker({
          projectId,
          vmId,
          conversationId: conversation.id,
        });
        setWorkers((current) => [
          ...current.filter((item) => item.worker.id !== created.worker.id),
          created,
        ]);
        setFocusRequest({ conversationId: conversation.id, focusComposer: false });
        return { ok: true, worker: created };
      } catch (cause) {
        if (isApiTimeoutError(cause)) {
          // Server does not cancel createWorker on client timeout: look for the
          // worker it may already have finished creating instead of blind retry.
          const after = await api.workers(projectId).catch(() => null);
          const found = after?.find((w) => isActiveWorkerFor(w, conversation.id, vmId)) ?? null;
          if (found) {
            setWorkers(after!);
            setFocusRequest({ conversationId: conversation.id, focusComposer: false });
            toast.info("Worker 已在后台启动完成", {
              description: "刚才的请求响应超时，但已检测到该会话的 Worker 已就绪，已直接打开。",
            });
            return { ok: true, worker: found };
          }
          reloadWorkers();
        }
        const msg = apiErrorMessage(
          cause,
          isSsh
            ? "连接或启动 Worker 失败：请查看目标连接状态后重试，重试会复用已部署的环境"
            : "启动 Worker 失败，请检查虚拟机与模型配置后重试",
        );
        setSessionActionError(msg);
        return { ok: false, error: msg };
      }
    } finally {
      stopPolling?.();
      setStartingProgressMessage(null);
    }
  }

  async function startConversationWorker(
    conversation: ConversationRecord,
    vmId?: string,
  ): Promise<void> {
    if (!detail || busy || conversationBusy) return;
    if (startingIdsRef.current.has(conversation.id)) return;
    const binding =
      (vmId ? detail.bindings.find((item) => item.vm.id === vmId) : undefined) ??
      primaryBindingOf(detail);
    if (!binding) return;
    if (binding.vm.targetKind !== "ssh") {
      const gate = vmWorkerStartGate(binding.vm);
      if (gate.blocked) {
        setSessionActionError(gate.reason);
        return;
      }
    }
    if (binding.vm.targetKind !== "ssh" && binding.vm.powerState !== "running") {
      return;
    }
    startingIdsRef.current.add(conversation.id);
    setStartingConversationId(conversation.id);
    setSessionActionError(null);
    try {
      const outcome = await startWorkerForBinding(
        detail.project.id,
        binding,
        conversation,
        workers,
      );
      if (outcome.ok && outcome.worker) {
        toast.success(
          outcome.reused
            ? "该会话在此目标上已有 Worker，已为你打开"
            : "已为会话「" + conversation.title + "」启动 Worker",
          {
            description: `执行目标：${binding.vm.name}${binding.vm.targetKind === "ssh" ? "（SSH 远程主机）" : ""}`,
          },
        );
        await onChanged();
      }
    } catch (cause) {
      setSessionActionError(apiErrorMessage(cause));
    } finally {
      startingIdsRef.current.delete(conversation.id);
      setStartingConversationId(null);
      setStartingProgressMessage(null);
    }
  }

  function openConversation(conversationId: string): void {
    if (!detail) return;
    // "打开" only navigates. Starting a Worker stays an explicit action on the
    // conversation row or in the Worker panel's callout.
    onSelectTab("sessions");
    setFocusRequest({ conversationId, focusComposer: false });
  }

  /** Retries failed local guest provisioning on the same VM via backend startVm recovery. */
  async function retryVmProvisioning(vmId: string): Promise<boolean> {
    if (!vmId || retryingProvisioningVmId) return false;
    setRetryingProvisioningVmId(vmId);
    setSessionActionError(null);
    try {
      await api.startVm(vmId, { timeoutMs: 60_000 });
      await onChanged();
      toast.info("已重新开始系统初始化", {
        description:
          "正在现有虚拟机上重新安装系统与 Agent（不会新建虚拟机），就绪后即可启动 Worker。",
      });
      return true;
    } catch (cause) {
      setSessionActionError(`重试初始化未能开始：${errorMessage(cause)}`);
      return false;
    } finally {
      setRetryingProvisioningVmId(null);
    }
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
    startingProgressMessage,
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
    retryVmProvisioning,
    retryingProvisioningVmId,
    openConversation,
  };
}
