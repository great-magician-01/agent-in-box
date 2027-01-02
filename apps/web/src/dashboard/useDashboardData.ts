import { useCallback, useEffect, useRef, useState } from "react";
import type {
  HostInspectionReport,
  SettingsView,
  StorageReport,
  TaskBoardSnapshot,
  VmListResponse,
} from "@agent-in-box/protocol";
import type { AppView } from "../routes";
import { api, subscribeTaskEvents } from "../api";
import { errorMessage } from "../errorMessage";
import { useMountedRef } from "../useMountedRef";

export interface UseDashboardDataInput {
  view: Exclude<AppView, "notifications">;
  dataRoot: string;
  onSettingsLoaded(settings: SettingsView): void;
}

// Task and VM aggregates retry with bounded backoff while the overview stays
// open, so a transient failure never latches into a permanent-looking error.
const AGGREGATE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000] as const;

export function useDashboardData({ view, dataRoot, onSettingsLoaded }: UseDashboardDataInput) {
  const [host, setHost] = useState<HostInspectionReport | null>(null);
  const [storage, setStorage] = useState<StorageReport | null>(null);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [tasks, setTasks] = useState<TaskBoardSnapshot | null>(null);
  const [vms, setVms] = useState<VmListResponse | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [vmsError, setVmsError] = useState<string | null>(null);
  const [aggregateFailureTick, setAggregateFailureTick] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);
  const reloadInFlight = useRef(false);
  const queuedReloadScope = useRef<"none" | "aggregate" | "full">("none");
  const queuedReloadFresh = useRef(false);
  const mountedRef = useMountedRef();
  const viewRef = useRef(view);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const performReload = useCallback(
    async (scope: "aggregate" | "full", fresh = false) => {
      setLoadError(null);
      // The analytics page owns its own query and does not need host, storage
      // or settings snapshots on navigation.
      if (viewRef.current === "analytics") return;
      try {
        if (scope === "full") {
          const [nextHost, nextStorage, nextSettings] = await Promise.all([
            api.hostInspection(dataRoot, { fresh }),
            api.storage({ fresh }),
            api.settings(),
          ]);
          if (!mountedRef.current) return;
          setHost(nextHost);
          setStorage(nextStorage);
          setSettings(nextSettings);
          onSettingsLoaded(nextSettings);
        }

        // The board and VM list only feed the overview; settings pages must not
        // pay for two aggregates on every visit or invalidation. Task-family
        // invalidations only refresh these, not host probing or storage scans.
        if (viewRef.current !== "overview") return;
        const [taskResult, vmResult] = await Promise.allSettled([api.taskBoard(), api.vms()]);
        if (!mountedRef.current) return;
        if (taskResult.status === "fulfilled") {
          setTasks(taskResult.value);
          setTasksError(null);
        } else {
          setTasksError(errorMessage(taskResult.reason));
        }
        if (vmResult.status === "fulfilled") {
          setVms(vmResult.value);
          setVmsError(null);
        } else {
          setVmsError(errorMessage(vmResult.reason));
        }
        if (taskResult.status === "rejected" || vmResult.status === "rejected") {
          setAggregateFailureTick((value) => value + 1);
        }
      } catch (error) {
        if (mountedRef.current) setLoadError(errorMessage(error));
      }
    },
    [dataRoot, onSettingsLoaded, mountedRef],
  );

  const runReload = useCallback(
    async (scope: "aggregate" | "full", fresh = false): Promise<void> => {
      if (reloadInFlight.current) {
        if (queuedReloadScope.current !== "full") queuedReloadScope.current = scope;
        if (fresh) queuedReloadFresh.current = true;
        return;
      }
      reloadInFlight.current = true;
      try {
        let next: "none" | "aggregate" | "full" = scope;
        let nextFresh = fresh;
        while (next !== "none" && mountedRef.current) {
          queuedReloadScope.current = "none";
          queuedReloadFresh.current = false;
          await performReload(next, nextFresh);
          next = queuedReloadScope.current;
          nextFresh = queuedReloadFresh.current;
        }
      } finally {
        reloadInFlight.current = false;
      }
    },
    [performReload, mountedRef],
  );

  // Event invalidations reuse the TTL-cached host/storage reports; an explicit
  // user refresh passes fresh=true to bypass the cache.
  const reload = useCallback((fresh = false) => runReload("full", fresh), [runReload]);

  // Manual retry only refetches the two aggregates and restarts the backoff budget.
  const retryAggregates = useCallback((): void => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    retryAttemptRef.current = 0;
    void runReload("aggregate");
  }, [runReload]);

  useEffect(() => {
    if (view !== "overview" || (!tasksError && !vmsError)) {
      retryAttemptRef.current = 0;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      return;
    }
    if (retryTimerRef.current !== null) return;
    const delay = AGGREGATE_RETRY_DELAYS_MS[retryAttemptRef.current];
    if (delay === undefined) return;
    retryAttemptRef.current += 1;
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      void runReload("aggregate");
    }, delay);
  }, [view, tasksError, vmsError, aggregateFailureTick, runReload]);

  useEffect(
    () => () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    void reload();
  }, [reload, view]);

  useEffect(() => {
    if (view !== "overview") return;
    // Task-family events only need the two overview aggregates. A resource
    // invalidation can change power/memory labels, so it keeps the full path.
    const stopAggregate = subscribeTaskEvents(() => void runReload("aggregate"), undefined, {
      topics: ["task", "vm", "worker", "project"],
    });
    const stopFull = subscribeTaskEvents(() => void runReload("full"), undefined, {
      topics: ["resource"],
    });
    return () => {
      stopAggregate();
      stopFull();
    };
  }, [view, runReload]);

  return {
    host,
    storage,
    settings,
    tasks,
    vms,
    tasksError,
    vmsError,
    loadError,
    busy,
    setBusy,
    setSettings,
    setStorage,
    reload,
    retryAggregates,
  };
}
