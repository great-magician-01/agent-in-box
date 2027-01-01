import { useMemo, useState } from "react";
import type { TaskBoardSnapshot } from "@agent-in-box/protocol";
import { TASK_SCOPE_KEYS, taskInScope, type TaskScope } from "./taskBoardModel";

/** Filter inputs, the scoped task projections and per-segment counts. */
export function useTaskBoardFilters(board: TaskBoardSnapshot | null) {
  const [projectFilter, setProjectFilter] = useState("");
  const [vmFilter, setVmFilter] = useState("");
  const [workerFilter, setWorkerFilter] = useState("");
  const [scope, setScope] = useState<TaskScope>("all");
  const [search, setSearch] = useState("");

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

  function resetFilters(): void {
    setProjectFilter("");
    setVmFilter("");
    setWorkerFilter("");
    setSearch("");
    setScope("all");
  }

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
