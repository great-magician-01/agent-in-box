/* eslint-disable react-hooks/set-state-in-effect -- task trace loads as a server snapshot */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CuaApprovalRecord,
  HumanVerificationRecord,
  TaskBoardSnapshot,
  TaskDecisionRequestRecord,
  TaskDetail,
  TaskEventRecord,
  TaskTraceView,
} from "@agent-in-box/protocol";
import { api, subscribeTaskEvents } from "../api";
import { userFacingError } from "../errorMessage";
import { workerLabelText } from "../workerLabel";
import {
  EVENT_PAGE_SIZE,
  TRACE_PAGE_SIZE,
  type DetailTab,
  mergeRecords,
  mergeTracePages,
} from "./taskBoardModel";

interface UseTaskBoardDataInput {
  board: TaskBoardSnapshot | null;
  detail: TaskDetail | null;
  selectedTaskId: string | null;
  detailTab: DetailTab;
  revision: number;
  setError(message: string | null): void;
}

/** Board lookups plus trace/event paging, page merging and the pending-approval poll. */
export function useTaskBoardData({
  board,
  detail,
  selectedTaskId,
  detailTab,
  revision,
  setError,
}: UseTaskBoardDataInput) {
  const [trace, setTrace] = useState<TaskTraceView | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceLoadingOlder, setTraceLoadingOlder] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<CuaApprovalRecord | null>(null);
  const [pendingVerification, setPendingVerification] = useState<HumanVerificationRecord | null>(
    null,
  );
  const [pendingDecisions, setPendingDecisions] = useState<TaskDecisionRequestRecord[]>([]);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [pendingLoading, setPendingLoading] = useState(true);
  const [pendingReload, setPendingReload] = useState(0);
  const refreshPending = useCallback((): void => {
    setPendingReload((value) => value + 1);
  }, []);
  const [olderEvents, setOlderEvents] = useState<TaskEventRecord[]>([]);
  const [eventsLoadingOlder, setEventsLoadingOlder] = useState(false);
  const [eventPaging, setEventPaging] = useState<{
    nextOffset: number | null;
    truncated: boolean;
  }>({ nextOffset: null, truncated: false });
  const traceRequest = useRef(0);
  const eventsRequest = useRef(0);
  const hasOlderLoadedRef = useRef(false);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // Invalidate any in-flight page request for the previous task and drop
    // every page loaded for the previous task. Same-task refreshes keep them.
    traceRequest.current += 1;
    eventsRequest.current += 1;
    hasOlderLoadedRef.current = false;
    setTrace(null);
    setTraceLoading(false);
    setTraceLoadingOlder(false);
    setOlderEvents([]);
    setEventsLoadingOlder(false);
    setEventPaging({ nextOffset: null, truncated: false });
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setError is the stable useState dispatcher
  }, [selectedTaskId]);

  // The trace read model is expensive; only fetch it for tabs that display it.
  useEffect(() => {
    if (!selectedTaskId) return;
    if (detailTab !== "trace" && detailTab !== "shots") return;
    const request = ++traceRequest.current;
    let active = true;
    setTraceLoading(true);
    setTraceLoadingOlder(false);
    void api
      .taskTrace(selectedTaskId, { limit: TRACE_PAGE_SIZE })
      .then((next) => {
        if (active && request === traceRequest.current) {
          // 同一任务实时刷新时保留已加载的更早页，只把新首页合并去重进去。
          setTrace((current) =>
            current && current.taskId === next.taskId ? mergeTracePages(current, next) : next,
          );
          setTraceLoading(false);
        }
      })
      .catch((cause: unknown) => {
        if (active && request === traceRequest.current) {
          setError(userFacingError(cause, "加载执行轨迹失败，请稍后重试。"));
          setTraceLoading(false);
        }
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setError is the stable useState dispatcher
  }, [selectedTaskId, detailTab, revision]);

  const projects = useMemo(
    () => new Map(board?.projects.map((project) => [project.id, project]) ?? []),
    [board],
  );
  const vms = useMemo(() => new Map(board?.vms.map((vm) => [vm.id, vm]) ?? []), [board]);
  const workerLabels = useMemo(() => {
    const titles = board?.conversationTitles;
    const labels = new Map<string, string>();
    for (const worker of board?.workers ?? []) {
      labels.set(
        worker.id,
        workerLabelText({
          workerId: worker.id,
          conversationTitle: titles?.[worker.conversationId] ?? null,
        }),
      );
    }
    return labels;
  }, [board]);

  const mergedEvents = mergeRecords(olderEvents, detail?.events ?? []);
  const traceHasOlder =
    trace !== null &&
    (trace as Partial<TaskTraceView>).truncated === true &&
    typeof trace.nextOffset === "number";

  // 同一个任务实时刷新时保留已加载的更早事件；只有还没翻过页时才跟随新首页更新游标。
  useEffect(() => {
    setEventPaging((current) => {
      if (hasOlderLoadedRef.current) return current;
      return {
        nextOffset:
          detail && typeof detail.eventsNextOffset === "number" ? detail.eventsNextOffset : null,
        truncated: detail?.eventsTruncated === true,
      };
    });
  }, [detail]);

  useEffect(() => {
    const status = detail?.task.status;
    const needApprovals = status === "waiting_approval" || status === "waiting_human";
    if (!selectedTaskId || (!needApprovals && detailTab !== "overview")) {
      setPendingApproval(null);
      setPendingVerification(null);
      setPendingDecisions([]);
      setPendingError(null);
      setPendingLoading(false);
      return;
    }
    let active = true;
    setPendingLoading(true);
    setPendingError(null);
    void Promise.all([
      needApprovals && typeof api.approvals === "function"
        ? api.approvals(selectedTaskId)
        : Promise.resolve([] as CuaApprovalRecord[]),
      needApprovals && typeof api.humanVerifications === "function"
        ? api.humanVerifications(selectedTaskId)
        : Promise.resolve([] as HumanVerificationRecord[]),
      // Decision requests pause an offline Worker without moving the task out
      // of `running`, so they must be fetched on Overview regardless of status.
      typeof api.taskDecisions === "function"
        ? api.taskDecisions(selectedTaskId).catch(() => [] as TaskDecisionRequestRecord[])
        : Promise.resolve([] as TaskDecisionRequestRecord[]),
    ])
      .then(([approvals, verifications, decisions]) => {
        if (!active) return;
        setPendingApproval(approvals.find((item) => item.status === "pending") ?? null);
        setPendingVerification(verifications.find((item) => item.status === "pending") ?? null);
        setPendingDecisions(decisions.filter((item) => item.status === "pending"));
        setPendingLoading(false);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setPendingError(userFacingError(cause, "加载审批请求失败，请稍后重试。"));
        setPendingLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedTaskId, detail?.task.status, detailTab, revision, pendingReload]);

  // Live approval/decision invalidations (CUA approvals, human verification and
  // Worker decision requests emit task.* or worker.* topics).
  useEffect(() => {
    if (!selectedTaskId) return;
    return subscribeTaskEvents(() => refreshPending(), undefined, {
      topics: ["task", "worker"],
    });
  }, [selectedTaskId, refreshPending]);

  function scrollDetailToTop(): void {
    requestAnimationFrame(() => {
      if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
    });
  }

  async function loadOlderTrace(): Promise<void> {
    if (!selectedTaskId || !trace || traceLoadingOlder) return;
    const offset = trace.nextOffset;
    if (typeof offset !== "number") return;
    const taskId = selectedTaskId;
    const request = ++traceRequest.current;
    setTraceLoadingOlder(true);
    try {
      const older = await api.taskTrace(taskId, { limit: TRACE_PAGE_SIZE, offset });
      if (request !== traceRequest.current) return;
      setTrace((current) => (current ? mergeTracePages(older, current) : older));
      scrollDetailToTop();
    } catch (cause) {
      if (request === traceRequest.current) {
        setError(userFacingError(cause, "加载更早的轨迹失败，请稍后重试。"));
      }
    } finally {
      if (request === traceRequest.current) setTraceLoadingOlder(false);
    }
  }

  async function loadOlderEvents(): Promise<void> {
    if (!detail || eventsLoadingOlder || !eventPaging.truncated) return;
    const offset = eventPaging.nextOffset;
    if (offset === null) return;
    const request = ++eventsRequest.current;
    setEventsLoadingOlder(true);
    try {
      const page = await api.taskDetail(detail.task.id, {
        eventLimit: EVENT_PAGE_SIZE,
        eventOffset: offset,
      });
      if (request !== eventsRequest.current) return;
      hasOlderLoadedRef.current = true;
      setOlderEvents((current) => mergeRecords(page.events, current));
      setEventPaging({
        nextOffset: typeof page.eventsNextOffset === "number" ? page.eventsNextOffset : null,
        truncated: page.eventsTruncated === true,
      });
      scrollDetailToTop();
    } catch (cause) {
      if (request === eventsRequest.current) {
        setError(userFacingError(cause, "加载更早的事件失败，请稍后重试。"));
      }
    } finally {
      if (request === eventsRequest.current) setEventsLoadingOlder(false);
    }
  }

  return {
    trace,
    traceLoading,
    traceLoadingOlder,
    pendingApproval,
    pendingVerification,
    pendingDecisions,
    pendingError,
    pendingLoading,
    refreshPending,
    eventsLoadingOlder,
    eventPaging,
    mergedEvents,
    traceHasOlder,
    loadOlderTrace,
    loadOlderEvents,
    detailScrollRef,
    projects,
    vms,
    workerLabels,
  };
}
