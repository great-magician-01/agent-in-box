import { useMemo, useRef } from "react";
import type { ProjectDetail, ProjectView, TaskBoardItem } from "@agent-in-box/protocol";
import { scrollIntoViewOnNarrow } from "../viewport";
import { PROJECT_TABS, projectState, type ProjectTab } from "./projectManagerModel";

interface UseProjectManagerSelectionInput {
  projects: ProjectView[];
  tasks: TaskBoardItem[];
  detail: ProjectDetail | null;
  selectedProjectId: string | null;
  selectedTab: ProjectTab;
  error: string | null;
  errorMessage: string | null;
  setErrorMessage(message: string | null): void;
  onSelectTab(tab: ProjectTab): void;
  onSelect(projectId: string): void;
  onRetry(): void;
}

/** Derives project-list/detail view models and owns list selection plus tab keyboard navigation. */
export function useProjectManagerSelection({
  projects,
  tasks,
  detail,
  selectedProjectId,
  selectedTab,
  error,
  errorMessage,
  setErrorMessage,
  onSelectTab,
  onSelect,
  onRetry,
}: UseProjectManagerSelectionInput) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const projectTasks = useMemo(
    () => (detail ? tasks.filter((task) => task.projectId === detail.project.id) : []),
    [tasks, detail],
  );
  const sessionCount = detail?.conversationCount ?? 0;

  function selectProjectItem(projectId: string): void {
    const changed = projectId !== selectedProjectId;
    if (changed) onSelectTab("overview");
    setErrorMessage(null);
    onSelect(projectId);
    if (!changed) return;
    scrollIntoViewOnNarrow(1000, () => document.getElementById("project-detail"));
  }

  function handleProjectKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    const currentIndex = PROJECT_TABS.findIndex((tab) => tab.id === selectedTab);
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % PROJECT_TABS.length;
    else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + PROJECT_TABS.length) % PROJECT_TABS.length;
    } else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = PROJECT_TABS.length - 1;
    else return;
    event.preventDefault();
    const nextTab = PROJECT_TABS[nextIndex];
    if (!nextTab) return;
    onSelectTab(nextTab.id);
    tabRefs.current[nextIndex]?.focus();
  }

  const selectedView =
    detail === null
      ? null
      : (projects.find((item) => item.project.id === detail.project.id) ?? null);
  const state = selectedView ? projectState(selectedView, tasks) : null;
  const errorText = error ?? errorMessage;

  function retry(): void {
    setErrorMessage(null);
    onRetry();
  }

  return {
    tabRefs,
    projectTasks,
    sessionCount,
    selectProjectItem,
    handleProjectKeyDown,
    selectedView,
    state,
    errorText,
    retry,
  };
}
