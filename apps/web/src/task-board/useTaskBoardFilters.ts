import { useCallback, useEffect, useMemo } from "react";
import type { TaskBoardSnapshot } from "@agent-in-box/protocol";
import { useRouteQuery } from "../routeQuery";
import { TASK_SCOPES, TASK_SCOPE_KEYS, taskInScope, type TaskScope } from "./taskBoardModel";

/** Hash query keys that keep the task board filters across reloads and back/forward. */
export const TASK_BOARD_FILTER_PARAMS = {
  project: "project",
  vm: "vm",
  worker: "worker",
  scope: "scope",
  search: "search",
} as const;

function isTaskScope(value: string | undefined): value is TaskScope {
  if (!value) return false;
  return TASK_SCOPES.some((item) => item.id === value);
}

/** Filter inputs, the scoped task projections and per-segment counts. */
export function useTaskBoardFilters(board: TaskBoardSnapshot | null) {
  const { query: routeQuery, updateQuery } = useRouteQuery();

  // Keep URL values until the board arrives; afterwards ignore ids that no longer exist.
  const projectFilter =
    routeQuery.project && (!board || board.projects.some((item) => item.id === routeQuery.project))
      ? routeQuery.project
      : "";
  const vmFilter =
    routeQuery.vm && (!board || board.vms.some((item) => item.id === routeQuery.vm))
      ? routeQuery.vm
      : "";
  const workerFilter =
    routeQuery.worker && (!board || board.workers.some((item) => item.id === routeQuery.worker))
      ? routeQuery.worker
      : "";
  const scope: TaskScope = isTaskScope(routeQuery.scope) ? routeQuery.scope : "all";
  const search = routeQuery.search ?? "";

  useEffect(() => {
    if (!board) return;
    const stale: Record<string, null> = {};
    if (routeQuery.project && !board.projects.some((item) => item.id === routeQuery.project)) {
      stale[TASK_BOARD_FILTER_PARAMS.project] = null;
    }
    if (routeQuery.vm && !board.vms.some((item) => item.id === routeQuery.vm)) {
      stale[TASK_BOARD_FILTER_PARAMS.vm] = null;
    }
    if (routeQuery.worker && !board.workers.some((item) => item.id === routeQuery.worker)) {
      stale[TASK_BOARD_FILTER_PARAMS.worker] = null;
    }
    if (routeQuery.scope && !isTaskScope(routeQuery.scope)) {
      stale[TASK_BOARD_FILTER_PARAMS.scope] = null;
    }
    if (Object.keys(stale).length > 0) updateQuery(stale);
  }, [board, routeQuery, updateQuery]);

  const setProjectFilter = useCallback(
    (value: string) => updateQuery({ [TASK_BOARD_FILTER_PARAMS.project]: value || null }),
    [updateQuery],
  );
  const setVmFilter = useCallback(
    (value: string) => updateQuery({ [TASK_BOARD_FILTER_PARAMS.vm]: value || null }),
    [updateQuery],
  );
  const setWorkerFilter = useCallback(
    (value: string) => updateQuery({ [TASK_BOARD_FILTER_PARAMS.worker]: value || null }),
    [updateQuery],
  );
  const setScope = useCallback(
    (value: TaskScope) =>
      updateQuery({ [TASK_BOARD_FILTER_PARAMS.scope]: value === "all" ? null : value }),
    [updateQuery],
  );
  const setSearch = useCallback(
    (value: string) => updateQuery({ [TASK_BOARD_FILTER_PARAMS.search]: value || null }),
    [updateQuery],
  );
  const resetFilters = useCallback(
    () =>
      updateQuery({
        [TASK_BOARD_FILTER_PARAMS.project]: null,
        [TASK_BOARD_FILTER_PARAMS.vm]: null,
        [TASK_BOARD_FILTER_PARAMS.worker]: null,
        [TASK_BOARD_FILTER_PARAMS.scope]: null,
        [TASK_BOARD_FILTER_PARAMS.search]: null,
      }),
    [updateQuery],
  );

  const query = search.trim().toLocaleLowerCase();
  const scopedTasks = useMemo(() => {
    return (board?.tasks ?? []).filter(
      (task) =>
        (!projectFilter || task.projectId === projectFilter) &&
        (!vmFilter || task.vmId === vmFilter) &&
        (!workerFilter || task.assignedWorkerId === workerFilter) &&
        (!query || task.objective.toLocaleLowerCase().includes(query)),
    );
  }, [board, projectFilter, vmFilter, workerFilter, query]);

  const tasks = useMemo(
    () => scopedTasks.filter((task) => taskInScope(task.status, scope)),
    [scopedTasks, scope],
  );

  const counts = useMemo(() => {
    const next: Record<TaskScope, number> = {
      all: scopedTasks.length,
      active: 0,
      approval: 0,
      disconnected: 0,
      acceptance: 0,
      queued: 0,
      done: 0,
      failed: 0,
    };
    for (const task of scopedTasks) {
      for (const key of TASK_SCOPE_KEYS) {
        if (taskInScope(task.status, key)) next[key] += 1;
      }
    }
    return next;
  }, [scopedTasks]);

  const filtersActive = Boolean(
    projectFilter || vmFilter || workerFilter || query || scope !== "all",
  );

  return {
    projectFilter,
    setProjectFilter,
    vmFilter,
    setVmFilter,
    workerFilter,
    setWorkerFilter,
    scope,
    setScope,
    search,
    setSearch,
    query,
    tasks,
    counts,
    filtersActive,
    resetFilters,
  };
}
