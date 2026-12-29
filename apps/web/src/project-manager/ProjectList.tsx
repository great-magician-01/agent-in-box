import { FolderPlus } from "lucide-react";
import type { ProjectView, TaskBoardItem } from "@agent-in-box/protocol";
import { EmptyState, LoadingState } from "../ui";
import { cx, projectState } from "./projectManagerModel";

export function ProjectList({
  projects,
  tasks,
  loading,
  selectedProjectId,
  selectProjectItem,
}: {
  projects: ProjectView[];
  tasks: TaskBoardItem[];
  loading: boolean;
  selectedProjectId: string | null;
  selectProjectItem(projectId: string): void;
}): React.JSX.Element {
  return (
    <div className="proj-list col scroll" role="group" aria-label="项目列表">
      {loading && projects.length === 0 ? (
        <LoadingState label="正在读取项目…" />
      ) : projects.length === 0 ? (
        <EmptyState
          icon={<FolderPlus aria-hidden="true" />}
          title="还没有项目"
          description="用右上角的「新建项目」创建第一个项目。"
        />
      ) : (
        projects.map((view) => {
          const viewState = projectState(view, tasks);
          const selected = view.project.id === selectedProjectId;
          return (
            <button
              type="button"
              key={view.project.id}
              aria-current={selected ? "page" : undefined}
              className={cx("proj-item", selected && "active")}
              onClick={() => selectProjectItem(view.project.id)}
            >
              <span className={cx("dot", viewState.dot)} aria-hidden="true" />
              <span className="proj-item-main">
                <strong className="truncate">{view.project.name}</strong>
                <span>
                  {view.bindings.length} 台虚拟机 ·{" "}
                  {view.conversationCount > 0 ? view.conversationCount + " 个会话" : "暂无会话"}
                </span>
              </span>
              <span className={cx("pill", viewState.pill)}>{viewState.label}</span>
            </button>
          );
        })
      )}
    </div>
  );
}
