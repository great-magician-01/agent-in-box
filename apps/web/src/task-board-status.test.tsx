// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskBoardItem, TaskBoardSnapshot } from "@agent-in-box/protocol";
import { TASK_STATUS_LABELS } from "./format";
import { TaskStatusPill } from "./task-board/TaskStatusPill";
import { TASK_SCOPES, STATUS_TONES, taskInScope } from "./task-board/taskBoardModel";
import { useTaskBoardFilters } from "./task-board/useTaskBoardFilters";

function boardTask(id: string, status: TaskBoardItem["status"], objective: string): TaskBoardItem {
  return {
    id,
    projectId: "project-1",
    vmId: "vm-1",
    originConversationId: "conversation-1",
    originTurnId: null,
    assignedWorkerId: "worker-1",
    targetWorkerId: null,
    parentTaskId: null,
    objective,
    status,
    priority: 0,
    attemptCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    latestSummary: null,
    result: null,
    errorCode: null,
    errorMessage: null,
    dependencyIds: [],
    queuePosition: null,
    vmPowerState: "running",
    vmOsFamily: "linux",
  };
}

function snapshot(tasks: TaskBoardItem[]): TaskBoardSnapshot {
  return {
    tasks,
    projects: [],
    vms: [],
    workers: [],
    snapshotAt: "2026-01-01T00:00:00.000Z",
    eventCursor: 0,
  };
}

function FilterHarness({ board }: { board: TaskBoardSnapshot }): React.JSX.Element {
  const { tasks, counts, scope, setScope } = useTaskBoardFilters(board);
  return (
    <div>
      <div role="group" aria-label="按状态筛选">
        {TASK_SCOPES.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={scope === item.id}
            onClick={() => setScope(item.id)}
          >
            {item.label}
            <span className="count">{counts[item.id]}</span>
          </button>
        ))}
      </div>
      <ul>
        {tasks.map((task) => (
          <li key={task.id}>{task.objective}</li>
        ))}
      </ul>
    </div>
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "#/tasks");
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "#/tasks");
  vi.restoreAllMocks();
});

describe("cloud-offline task statuses in the web UI", () => {
  it("renders 失联 and 待验收 pills with distinct tones", () => {
    expect(TASK_STATUS_LABELS.disconnected).toBe("失联");
    expect(TASK_STATUS_LABELS.awaiting_acceptance).toBe("待验收");
    expect(STATUS_TONES.disconnected).toBe("bad");
    expect(STATUS_TONES.awaiting_acceptance).toBe("warn");

    const { container } = render(
      <div>
        <TaskStatusPill status="disconnected" />
        <TaskStatusPill status="awaiting_acceptance" />
      </div>,
    );
    const pills = Array.from(container.querySelectorAll(".pill"));
    expect(pills.map((pill) => pill.textContent)).toEqual(["失联", "待验收"]);
    expect(pills[0]?.className).toBe("pill bad");
    expect(pills[1]?.className).toBe("pill warn");
  });

  it("keeps each status in exactly one filter segment and adds both segments", () => {
    expect(TASK_SCOPES.map((scope) => scope.label)).toContain("失联");
    expect(TASK_SCOPES.map((scope) => scope.label)).toContain("待验收");
    expect(taskInScope("disconnected", "disconnected")).toBe(true);
    expect(taskInScope("disconnected", "active")).toBe(false);
    expect(taskInScope("disconnected", "done")).toBe(false);
    expect(taskInScope("awaiting_acceptance", "acceptance")).toBe(true);
    expect(taskInScope("awaiting_acceptance", "queued")).toBe(false);
    expect(taskInScope("awaiting_acceptance", "failed")).toBe(false);
  });

  it("filters the task board on 失联 and 待验收", () => {
    const board = snapshot([
      boardTask("task-offline", "disconnected", "离线继续执行的任务"),
      boardTask("task-awaiting", "awaiting_acceptance", "等待验收的任务"),
      boardTask("task-running", "running", "运行中的任务"),
    ]);
    render(<FilterHarness board={board} />);

    const disconnectButton = screen.getByRole("button", { name: /失联/ });
    const acceptanceButton = screen.getByRole("button", { name: /待验收/ });
    expect(disconnectButton.textContent).toBe("失联1");
    expect(acceptanceButton.textContent).toBe("待验收1");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);

    fireEvent.click(disconnectButton);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "离线继续执行的任务",
    ]);

    fireEvent.click(acceptanceButton);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "等待验收的任务",
    ]);

    fireEvent.click(screen.getByRole("button", { name: /全部/ }));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });
});

describe("task board filters in the URL", () => {
  it("writes scope changes with replaceState and never pushes history", () => {
    const pushState = vi.spyOn(window.history, "pushState");
    const board = snapshot([
      boardTask("task-offline", "disconnected", "离线继续执行的任务"),
      boardTask("task-running", "running", "运行中的任务"),
    ]);
    render(<FilterHarness board={board} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: /失联/ }));
    expect(window.location.hash).toBe("#/tasks?scope=disconnected");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "离线继续执行的任务",
    ]);
    expect(pushState).not.toHaveBeenCalled();
  });

  it("restores filters from the hash query and drops ids missing from the board", async () => {
    window.history.replaceState(null, "", "#/tasks?scope=disconnected&project=gone&search=离线");
    const board = snapshot([
      boardTask("task-offline", "disconnected", "离线继续执行的任务"),
      boardTask("task-running", "running", "运行中的任务"),
    ]);
    render(<FilterHarness board={board} />);
    expect(screen.getByRole("button", { name: /失联/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "离线继续执行的任务",
    ]);

    await waitFor(() => expect(window.location.hash).not.toContain("project="));
    expect(window.location.hash).toContain("scope=disconnected");
    expect(window.location.hash).toContain("search=");
  });
});
