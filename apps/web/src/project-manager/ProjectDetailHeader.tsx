import { Archive, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { RefObject } from "react";
import type { ProjectDetail, TaskBoardItem } from "@agent-in-box/protocol";
import { ErrorState, MoreMenu } from "../ui";
import { PROJECT_TABS, cx, projectState, type ProjectTab } from "./projectManagerModel";

export function ProjectDetailHeader({
  detail,
  archived,
  busy,
  conversationBusy,
  state,
  errorText,
  retry,
  tabRefs,
  selectedTab,
  sessionCount,
  projectTasks,
  onSelectTab,
  handleProjectKeyDown,
  openConversationDialog,
  openEdit,
  restoreProject,
  requestProjectConfirm,
}: {
  detail: ProjectDetail;
  archived: boolean;
  busy: boolean;
  conversationBusy: boolean;
  state: ReturnType<typeof projectState> | null;
  errorText: string | null;
  retry(): void;
  tabRefs: RefObject<Array<HTMLButtonElement | null>>;
  selectedTab: ProjectTab;
  sessionCount: number;
  projectTasks: TaskBoardItem[];
  onSelectTab(tab: ProjectTab): void;
  handleProjectKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void;
  openConversationDialog(): void;
  openEdit(): void;
  restoreProject(): Promise<void>;
  requestProjectConfirm(kind: "archive" | "delete"): void;
}): React.JSX.Element {
  return (
    <>
      <div className="proj-head">
        <div className="proj-head-main">
          <div className="flex wrap">
            <h2>{detail.project.name}</h2>
            <span className={cx("pill", archived ? "warn" : "ok")}>
              {archived ? "已归档" : "活跃"}
            </span>
            {state && !archived && state.label !== "空闲" ? (
              <span className={cx("pill", state.pill)}>{state.label}</span>
            ) : null}
          </div>
          <p>{detail.project.description || "暂无项目说明"}</p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="primary"
            disabled={archived || busy || conversationBusy}
            onClick={openConversationDialog}
          >
            <Plus aria-hidden="true" />
            新建会话
          </button>
          <MoreMenu
            label="项目操作"
            items={[
              {
                id: "edit",
                label: "编辑名称与说明",
                icon: Pencil,
                disabled: archived || busy,
                onSelect: openEdit,
              },
              archived
                ? {
                    id: "restore",
                    label: "恢复项目",
                    description: "重新出现在项目列表中",
                    icon: RotateCcw,
                    disabled: busy,
                    onSelect: () => void restoreProject(),
                  }
                : {
                    id: "archive",
                    label: "归档项目",
                    description: "标记为已归档，保留任务与历史",
                    icon: Archive,
                    disabled: busy,
                    onSelect: () => requestProjectConfirm("archive"),
                  },
              {
                id: "delete",
                label: "删除项目…",
                description: "不可撤销，不删除虚拟机或磁盘",
                icon: Trash2,
                danger: true,
                disabled: busy,
                onSelect: () => requestProjectConfirm("delete"),
              },
            ]}
          />
        </div>
      </div>

      {errorText ? <ErrorState message={errorText} onRetry={retry} /> : null}

      <div className="tabs" role="tablist" aria-label="项目详情" onKeyDown={handleProjectKeyDown}>
        {PROJECT_TABS.map((tab, index) => {
          const count =
            tab.id === "sessions" ? sessionCount : tab.id === "tasks" ? projectTasks.length : null;
          const selected = tab.id === selectedTab;
          return (
            <button
              type="button"
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              role="tab"
              id={"project-tab-" + tab.id}
              aria-selected={selected}
              aria-controls={"project-panel-" + tab.id}
              tabIndex={selected ? 0 : -1}
              className="tab"
              onClick={() => onSelectTab(tab.id)}
            >
              {tab.label}
              {count !== null ? <span className="count">{count}</span> : null}
            </button>
          );
        })}
      </div>
    </>
  );
}
