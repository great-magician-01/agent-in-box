// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CuaApprovalRecord,
  TaskBoardItem,
  TaskBoardSnapshot,
  TaskDecisionRequestRecord,
  TaskDetail,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { TaskBoard } from "../TaskBoard";
import { ToastProvider } from "../ui";
import { PendingDecisionList, WorkerTaskApprovalsPanel } from "./PendingApprovals";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    subscribeTaskEvents: () => () => undefined,
  };
});

function pendingApproval(overrides: Partial<CuaApprovalRecord> = {}): CuaApprovalRecord {
  return {
    id: "ap-1",
    taskId: "task-1",
    workerId: "w-1",
    actionId: "act-1",
    executionAttempt: 1,
    actionType: "click",
    contextSummary: "点击桌面上的安装确认按钮",
    status: "pending",
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    resolvedAt: null,
    resolvedBy: null,
    resolutionNote: null,
    ...overrides,
  };
}

function pendingDecision(
  overrides: Partial<TaskDecisionRequestRecord> = {},
): TaskDecisionRequestRecord {
  return {
    id: "dec-1",
    taskId: "task-1",
    workerId: "w-1",
    requestId: "req-1",
    what: "是否允许删除旧日志目录",
    why: "磁盘空间不足",
    impact: "删除 /var/log/old 下文件",
    status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
    resolvedAt: null,
    resolvedBy: null,
    resolutionNote: null,
    ...overrides,
  };
}

function boardTask(overrides: Partial<TaskBoardItem> = {}): TaskBoardItem {
  return {
    id: "task-1",
    projectId: "project-1",
    vmId: "vm-1",
    originConversationId: "conv-1",
    originTurnId: null,
    assignedWorkerId: "w-1",
    targetWorkerId: null,
    parentTaskId: null,
    objective: "等待审批的任务",
    status: "waiting_approval",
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
    ...overrides,
  };
}

function detailFor(task: TaskBoardItem): TaskDetail {
  return {
    task,
    dependencies: [],
    events: [],
    attachments: [],
    artifacts: [],
    eventsTruncated: false,
    eventsNextOffset: null,
  };
}

function boardSnapshot(task: TaskBoardItem): TaskBoardSnapshot {
  return {
    tasks: [task],
    projects: [
      {
        id: "project-1",
        name: "默认项目",
        description: "",
        defaultVmBindingId: "binding-1",
        workspaceConfig: { defaultGuestWorkspacePath: "/home/worker/workspace" },
        agentConfig: { mcpEnabled: false },
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    vms: [],
    workers: [],
    snapshotAt: "2026-01-01T00:00:00.000Z",
    eventCursor: 0,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderTaskBoardWithTask(task: TaskBoardItem): void {
  render(
    <ToastProvider>
      <TaskBoard
        board={boardSnapshot(task)}
        boardError={null}
        selectedProject={null}
        taskDetail={detailFor(task)}
        taskDetailError={null}
        selectedTaskId={task.id}
        revision={0}
        onSelectTask={vi.fn()}
        onSelectProject={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenConversation={vi.fn()}
        onChanged={async () => undefined}
        onRetryBoard={vi.fn()}
        onRetryTaskDetail={vi.fn()}
      />
    </ToastProvider>,
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "#/tasks/task-1");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "#/tasks");
});

describe("WorkerTaskApprovalsPanel approval protection", () => {
  it("requires a second inline click for both approving and rejecting", async () => {
    const approval = pendingApproval();
    vi.spyOn(api, "approvals").mockResolvedValue([approval]);
    vi.spyOn(api, "taskDecisions").mockResolvedValue([]);
    const approve = vi
      .spyOn(api, "approveApproval")
      .mockResolvedValue({ ...approval, status: "approved" });
    const reject = vi
      .spyOn(api, "rejectApproval")
      .mockResolvedValue({ ...approval, status: "rejected" });

    render(<WorkerTaskApprovalsPanel taskId="task-1" />);
    expect(await screen.findByText("点击桌面上的安装确认按钮")).toBeTruthy();
    expect(screen.getByText("仅本次有效")).toBeTruthy();
    expect(
      screen.getByText("过期后这次操作不会执行，Worker 会收到超时结果并继续当前任务"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "批准操作" }));
    expect(approve).not.toHaveBeenCalled();
    const confirmApprove = screen.getByRole("button", { name: "确认批准" });
    expect(confirmApprove.className).toContain("primary");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("button", { name: "确认批准" })).toBeNull();
    expect(screen.getByRole("button", { name: "批准操作" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "拒绝操作" }));
    expect(reject).not.toHaveBeenCalled();
    const confirmReject = screen.getByRole("button", { name: "确认拒绝" });
    expect(confirmReject.className).toContain("danger");
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    fireEvent.click(confirmReject);
    await waitFor(() => expect(reject).toHaveBeenCalledWith("ap-1", expect.any(String)));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "批准操作" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "批准操作" }));
    fireEvent.click(screen.getByRole("button", { name: "确认批准" }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith("ap-1", expect.any(String)));
  });

  it("shows remaining approval time, refreshes it and disables actions once expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T00:00:00.000Z"));
    const approval = pendingApproval({ expiresAt: "2027-01-02T00:03:20.000Z" });
    vi.spyOn(api, "approvals").mockResolvedValue([approval]);
    vi.spyOn(api, "taskDecisions").mockResolvedValue([]);

    render(<WorkerTaskApprovalsPanel taskId="task-1" />);
    await act(async () => {});
    expect(screen.getByText(/还剩 3 分 20 秒/)).toBeTruthy();
    expect(screen.getByText(/有效期至/)).toBeTruthy();
    expect(screen.queryByText(/已过期/)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByText(/还剩 3 分 10 秒/)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(190_000);
    });
    expect(screen.getByText(/已过期/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "批准操作" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "拒绝操作" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe("PendingDecisionList two-step decisions", () => {
  it("confirms approve and reject inline before resolving", () => {
    const onResolve = vi.fn();
    render(
      <PendingDecisionList decisions={[pendingDecision()]} busy={false} onResolve={onResolve} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /拒绝决策/ }));
    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^确认拒绝/ }).className).toContain("danger");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: /批准决策/ })).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("例如：允许本次操作 / 请改用其他方案"), {
      target: { value: "改用方案 B" },
    });
    fireEvent.click(screen.getByRole("button", { name: /批准决策/ }));
    expect(onResolve).not.toHaveBeenCalled();
    const confirm = screen.getByRole("button", { name: /^确认批准/ });
    expect(confirm.className).toContain("primary");
    fireEvent.click(confirm);
    expect(onResolve).toHaveBeenCalledWith("dec-1", true, "改用方案 B");

    fireEvent.click(screen.getByRole("button", { name: /拒绝决策/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /^确认拒绝/ }));
    expect(onResolve).toHaveBeenCalledWith("dec-1", false, "改用方案 B");
  });
});

describe("TaskBoard approval fetch state", () => {
  it("shows syncing copy only while the first fetch is in flight", async () => {
    const gate = deferred<CuaApprovalRecord[]>();
    vi.spyOn(api, "approvals").mockReturnValue(gate.promise);
    vi.spyOn(api, "humanVerifications").mockResolvedValue([]);
    vi.spyOn(api, "taskDecisions").mockResolvedValue([]);

    renderTaskBoardWithTask(boardTask());
    expect(await screen.findByText("审批请求正在同步，稍后会自动刷新。")).toBeTruthy();

    const approval = pendingApproval();
    await act(async () => {
      gate.resolve([approval]);
      await gate.promise;
    });
    expect(await screen.findByText("点击桌面上的安装确认按钮")).toBeTruthy();
    expect(screen.queryByText("审批请求正在同步，稍后会自动刷新。")).toBeNull();
  });

  it("shows the fetch error with a retry button and recovers on retry", async () => {
    const approval = pendingApproval();
    const approvals = vi
      .spyOn(api, "approvals")
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce([approval]);
    vi.spyOn(api, "humanVerifications").mockResolvedValue([]);
    vi.spyOn(api, "taskDecisions").mockResolvedValue([]);

    renderTaskBoardWithTask(boardTask());
    expect(await screen.findByText("加载审批请求失败，请稍后重试。")).toBeTruthy();
    expect(screen.queryByText("审批请求正在同步，稍后会自动刷新。")).toBeNull();
    expect(approvals).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("点击桌面上的安装确认按钮")).toBeTruthy();
    expect(approvals).toHaveBeenCalledTimes(2);
  });
});
