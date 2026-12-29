/* eslint-disable react-hooks/set-state-in-effect -- selected task detail initializes its active tab */
import { useEffect, useId, useRef, useState } from "react";
import type { TaskDetail } from "@agent-in-box/protocol";
import { scrollIntoViewOnNarrow } from "../viewport";
import { DETAIL_TABS, type DetailTab } from "./taskBoardModel";

interface UseTaskBoardDetailInput {
  taskDetail: TaskDetail | null;
  selectedTaskId: string | null;
  onSelectTask(taskId: string | null): void;
}

/** Derives the selected task detail and owns its tab state and keyboard navigation. */
export function useTaskBoardDetail({
  taskDetail,
  selectedTaskId,
  onSelectTask,
}: UseTaskBoardDetailInput) {
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const detailRef = useRef<HTMLElement | null>(null);
  const tabsId = useId();

  useEffect(() => {
    setDetailTab("overview");
  }, [selectedTaskId]);

  function selectTaskAndFocus(taskId: string): void {
    onSelectTask(taskId);
    scrollIntoViewOnNarrow(1120, () => detailRef.current);
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = DETAIL_TABS.findIndex((tab) => tab.id === detailTab);
    const lastIndex = DETAIL_TABS.length - 1;
    let nextIndex = currentIndex;
    if (event.key === "ArrowLeft") {
      nextIndex = currentIndex <= 0 ? lastIndex : currentIndex - 1;
    } else if (event.key === "ArrowRight") {
      nextIndex = currentIndex >= lastIndex ? 0 : currentIndex + 1;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else {
      nextIndex = lastIndex;
    }
    const nextTab = DETAIL_TABS[nextIndex];
    if (!nextTab) return;
    setDetailTab(nextTab.id);
    requestAnimationFrame(() => document.getElementById(tabsId + "-tab-" + nextTab.id)?.focus());
  }

  function showScreenshots(): void {
    setDetailTab("shots");
    requestAnimationFrame(() => document.getElementById(tabsId + "-tab-shots")?.focus());
  }

  const detail = taskDetail?.task.id === selectedTaskId ? taskDetail : null;

  return {
    detailTab,
    setDetailTab,
    detailRef,
    tabsId,
    detail,
    selectTaskAndFocus,
    handleTabKeyDown,
    showScreenshots,
  };
}
