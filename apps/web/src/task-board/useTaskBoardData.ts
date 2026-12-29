/* eslint-disable react-hooks/set-state-in-effect -- task trace loads as a server snapshot */
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CuaApprovalRecord,
  HumanVerificationRecord,
  TaskBoardSnapshot,
  TaskDetail,
  TaskEventRecord,
  TaskTraceView,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { userFacingError } from "../errorMessage";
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
    const sorted = [...(board?.workers ?? [])].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
    const labels = new Map<string, string>();
    sorted.forEach((worker, index) => {
      labels.set(worker.id, "Worker-" + String(index + 1).padStart(2, "0"));
    });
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
    if (!selectedTaskId || (status !== "waiting_approval" && status !== "waiting_human")) {
      setPendingApproval(null);
      setPendingVerification(null);
      return;
    }
    let active = true;
    void Promise.all([api.approvals(selectedTaskId), api.humanVerifications(selectedTaskId)])
      .then(([approvals, verifications]) => {
        if (!active) return;
        setPendingApproval(approvals.find((item) => item.status === "pending") ?? null);
        setPendingVerification(verifications.find((item) => item.status === "pending") ?? null);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selectedTaskId, detail?.task.status, revision]);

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
