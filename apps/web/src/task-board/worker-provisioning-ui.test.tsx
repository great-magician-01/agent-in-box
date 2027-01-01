// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDetail,
  TaskBoardItem,
  TaskBoardSnapshot,
  TaskCreateResult,
  TaskDetail,
  TaskEventRecord,
  TaskRecord,
  WorkerRecord,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { TaskBoard } from "../TaskBoard";
import { OverviewTab } from "./OverviewTab";
import { taskHint, type RunAction } from "./taskBoardModel";
import { ToastProvider } from "../ui";
import {
  provisioningFromCreateResult,
  provisioningFromEvents,
  unassignedWorkerLabel,
} from "./workerProvisioningModel";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    subscribeTaskEvents: () => () => undefined,
  };
});

function boardTask(overrides: Partial<TaskBoardItem> = {}): TaskBoardItem {
  return {
    id: "task-1",
    projectId: "project-1",
    vmId: "vm-1",
    originConversationId: "conv-1",
    originTurnId: null,
    assignedWorkerId: null,
    targetWorkerId: null,
    parentTaskId: null,
    objective: "整理桌面上的报表",
    status: "queued",
    priority: 0,
    attemptCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    latestSummary: null,
    result: null,
    errorCode: null,
    errorMessage: null,
    dependencyIds: [],
    queuePosition: 1,
    vmPowerState: "running",
    vmOsFamily: "linux",
    ...overrides,
  };
}

function workerRecord(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: "w-1",
    projectId: "project-1",
    vmId: "vm-1",
    conversationId: "conv-1",
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    status: "starting",
    currentTaskId: null,
    currentExecutionAttempt: null,
    capabilitySet: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    agentSessionRef: null,
    sessionVersion: null,
    lastHeartbeatAt: null,
    archiveSummary: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    providerId: null,
    modelId: null,
    ...overrides,
  };
}

function taskEvent(id: number, type: string, payload: unknown): TaskEventRecord {
  return {
    id,
    taskId: "task-1",
    type,
    payload,
    createdAt: "2026-01-01T00:00:01.000Z",
  };
}

describe("workerProvisioningModel helpers", () => {
  it("reconstructs the latest provisioning state from durable task events", () => {
    const events = [
      taskEvent(1, "worker.provisioning_requested", {}),
      taskEvent(5, "worker.provisioning_failed", {
        state: "failed",
        stage: "Worker 准备失败",
        message: "Worker 准备失败：连接超时",
        error: "连接超时",
        retryable: true,
      }),
      // Unordered input: lower id of another type must not override newer id.
      taskEvent(3, "worker.provisioning_started", { state: "preparing", message: "创建中" }),
    ];
    const state = provisioningFromEvents(events);
    expect(state?.state).toBe("failed");
    expect(state?.error).toBe("连接超时");
    expect(state?.retryable).toBe(true);

    expect(provisioningFromEvents([])).toBeNull();
    expect(provisioningFromEvents([taskEvent(2, "task.created", {})])).toBeNull();
  });

  it("reads extra workerProvisioning field from createTask result without changing api types", () => {
    const task = boardTask();
    const withExtra = {
      task,
      created: true,
      workerProvisioning: {
        taskId: task.id,
        state: "waiting_vm",
        stage: "等待手动启动虚拟机",
        message: "请手动启动虚拟机",
        workerId: null,
        action: null,
        error: null,
        retryable: true,
        reason: "manual_vm_start",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
    } as TaskCreateResult;
    expect(provisioningFromCreateResult(withExtra)?.state).toBe("waiting_vm");
    expect(provisioningFromCreateResult({ task, created: true })).toBeNull();
  });

  it("surfaces Worker provisioning failure and manual start hints in task row hints and labels", () => {
    const failed = boardTask({
      latestSummary: "Worker 准备失败：RPC 连接失败（可重试）",
    });
    expect(taskHint(failed)).toBe("Worker 准备失败：RPC 连接失败（可重试）");
    expect(unassignedWorkerLabel(failed, [])).toBe("Worker 准备失败");

    const waitingManual = boardTask({
      status: "waiting_vm",
      latestSummary: "虚拟机未运行（当前为手动启动策略）；请手动启动虚拟机",
    });
    expect(taskHint(waitingManual)).toContain("手动启动策略");

    const plainQueued = boardTask({ latestSummary: null, queuePosition: 2 });
    expect(taskHint(plainQueued)).toBe("队列第 2 位");

    expect(unassignedWorkerLabel(boardTask(), [workerRecord({ status: "idle" })])).toBe(
      "等待空闲 Worker",
    );
    expect(unassignedWorkerLabel(boardTask(), [workerRecord({ status: "starting" })])).toBe(
      "Worker 启动中",
    );
  });
});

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

describe("OverviewTab Worker progress, retry and approval entry points", () => {
  afterEach(cleanup);

  function baseProps(task: TaskBoardItem) {
    return {
      detail: detailFor(task),
      trace: null,
      traceLoading: false,
      projectName: "项目",
      vmName: "虚拟机",
      workerName: "Worker",
      hasWorker: false,
      busy: false,
      pendingApproval: null,
      pendingVerification: null,
      onProject: vi.fn(),
      onOpenVmConsole: vi.fn(),
      onOpenWorker: vi.fn(),
      onOpenConversation: vi.fn(),
      onSelectTask: vi.fn(),
      onApprove: vi.fn(),
      onReject: vi.fn(),
      onResolveHuman: vi.fn(),
      onShowScreenshots: vi.fn(),
      onAction: (async (fn: () => Promise<unknown>) => (await fn()) ?? null) as RunAction,
    };
  }

  it("shows retryable failure banner without marking task failed and calls retry handler", () => {
    const onRetryProvisioning = vi.fn();
    render(
      <OverviewTab
        {...baseProps(boardTask({ status: "queued" }))}
        provisioning={{
          state: "failed",
          stage: "Worker 准备失败",
          message: "Worker 准备失败：内存准入不足",
          workerId: null,
          action: null,
          error: "内存准入不足",
          retryable: true,
          reason: "worker_start_failed",
          updatedAt: null,
        }}
        onRetryProvisioning={onRetryProvisioning}
      />,
    );
    const banner = screen.getByTestId("worker-provisioning-banner");
    expect(banner.textContent).toContain("内存准入不足");
    fireEvent.click(screen.getByRole("button", { name: "重试准备 Worker" }));
    expect(onRetryProvisioning).toHaveBeenCalledTimes(1);
  });

  it("shows manual VM start policy guidance with VM page link", () => {
    render(
      <OverviewTab
        {...baseProps(boardTask({ status: "waiting_vm", vmPowerState: "stopped" }))}
        provisioning={{
          state: "waiting_vm",
          stage: "等待手动启动虚拟机",
          message: "当前为手动启动策略；请手动启动虚拟机",
          workerId: null,
          action: null,
          error: null,
          retryable: true,
          reason: "manual_vm_start",
          updatedAt: null,
        }}
      />,
    );
    expect(screen.getByText(/当前为手动启动策略/)).toBeTruthy();
    const link = screen.getByRole("link", { name: "前往虚拟机页手动启动" });
    expect(link.getAttribute("href")).toBe("#/vms");
  });

  it("renders pending decision requests with inline approve and reject", () => {
    const onResolveDecision = vi.fn();
    render(
      <OverviewTab
        {...baseProps(boardTask({ status: "running", assignedWorkerId: "w-1" }))}
        pendingDecisions={[
          {
            id: "dec-1",
            taskId: "task-1",
            workerId: "w-1",
            requestId: "req-1",
            what: "允许写入共享配置",
            why: "任务需要更新配置",
            impact: "修改 /etc/app.conf",
            status: "pending",
            createdAt: "2026-01-01T00:00:00.000Z",
            resolvedAt: null,
            resolvedBy: null,
            resolutionNote: null,
          },
        ]}
        onResolveDecision={onResolveDecision}
      />,
    );
    expect(screen.getByText("允许写入共享配置")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /批准决策/ }));
    expect(onResolveDecision).toHaveBeenCalledWith("dec-1", true, undefined);
  });

  it("offers direct retry on failed tasks and requeue on blocked tasks in Overview", () => {
    const onRetryTask = vi.fn();
    const onRequeue = vi.fn();
    const { rerender } = render(
      <OverviewTab
        {...baseProps(boardTask({ status: "failed", errorMessage: "工具超时" }))}
        onRetryTask={onRetryTask}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /重试任务/ }));
    expect(onRetryTask).toHaveBeenCalledTimes(1);

    rerender(
      <OverviewTab
        {...baseProps(boardTask({ status: "blocked", errorMessage: "证据不足" }))}
        onRequeue={onRequeue}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /重新排队/ }));
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });
});

describe("TaskBoard create flow feedback and idempotent draft submission", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(cleanup);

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

  function selectedProject(): ProjectDetail {
    const project = boardSnapshot(boardTask()).projects[0]!;
    return {
      project,
      bindings: [
        {
          binding: {
            id: "binding-1",
            projectId: "project-1",
            vmId: "vm-1",
            guestWorkspacePath: "/home/worker/workspace",
            isPrimary: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          vm: {
            id: "vm-1",
            name: "默认 Linux VM",
            targetKind: "vm",
            powerState: "running",
            osFamily: "linux",
          },
          sharedProjects: [],
          sharedActiveTaskCount: 0,
          activeWorkers: [],
          queueDepth: 1,
        } as unknown as ProjectDetail["bindings"][number],
      ],
      conversations: [],
      activities: [],
      artifacts: [],
    } as unknown as ProjectDetail;
  }

  function renderBoard(onSelectTask = vi.fn()) {
    const task = boardTask({ id: "task-new", objective: "首个任务" });
    render(
      <ToastProvider>
        <TaskBoard
          board={boardSnapshot(task)}
          boardError={null}
          selectedProject={selectedProject()}
          taskDetail={detailFor(task)}
          taskDetailError={null}
          selectedTaskId="task-new"
          revision={0}
          onSelectTask={onSelectTask}
          onSelectProject={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenConversation={vi.fn()}
          onChanged={async () => undefined}
          onRetryBoard={vi.fn()}
          onRetryTaskDetail={vi.fn()}
        />
      </ToastProvider>,
    );
    return onSelectTask;
  }

  it("reuses the same idempotency key when retrying an unchanged failed draft and toasts Worker progress", async () => {
    const createdTask: TaskRecord = boardTask({ id: "task-new" });
    const createMock = vi
      .spyOn(api, "createTask")
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce({
        task: createdTask,
        created: true,
        workerProvisioning: {
          taskId: createdTask.id,
          state: "preparing",
          stage: "正在创建新 Worker",
          message: "正在创建新 Worker 会话并连接执行环境…",
          workerId: null,
          action: "created",
          error: null,
          retryable: false,
          reason: null,
          updatedAt: new Date().toISOString(),
        },
      } as TaskCreateResult);
    vi.spyOn(api, "inbox").mockResolvedValue({ items: [] } as never);
    vi.spyOn(api, "approvals").mockResolvedValue([]);
    vi.spyOn(api, "humanVerifications").mockResolvedValue([]);
    vi.spyOn(api, "taskDecisions").mockResolvedValue([]);

    const onSelectTask = renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    const textarea = screen.getByPlaceholderText("描述希望 Worker 在受控 Linux 桌面中完成的任务");
    fireEvent.change(textarea, { target: { value: "打开浏览器并截图" } });

    const submit = screen.getByRole("button", { name: "创建并自动准备 Worker" });
    fireEvent.click(submit);
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(onSelectTask).not.toHaveBeenCalledWith(createdTask.id);

    fireEvent.click(screen.getByRole("button", { name: "创建并自动准备 Worker" }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
    expect(createMock.mock.calls[0]?.[1]).toBe(createMock.mock.calls[1]?.[1]);
    await waitFor(() => expect(onSelectTask).toHaveBeenCalledWith(createdTask.id));
    expect(await screen.findByText("任务已创建，正在准备 Worker")).toBeTruthy();
  });

  it("toasts explicit failure with retry guidance when provisioning already failed", async () => {
    const createdTask: TaskRecord = boardTask({ id: "task-new" });
    vi.spyOn(api, "createTask").mockResolvedValueOnce({
      task: createdTask,
      created: true,
      workerProvisioning: {
        taskId: createdTask.id,
        state: "failed",
        stage: "Worker 准备失败",
        message: "Worker 准备失败：模型网关不可用",
        workerId: null,
        action: null,
        error: "模型网关不可用",
        retryable: true,
        reason: "worker_start_failed",
        updatedAt: new Date().toISOString(),
      },
    } as TaskCreateResult);
    vi.spyOn(api, "inbox").mockResolvedValue({ items: [] } as never);
    vi.spyOn(api, "approvals").mockResolvedValue([]);
    vi.spyOn(api, "humanVerifications").mockResolvedValue([]);
    vi.spyOn(api, "taskDecisions").mockResolvedValue([]);

    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByPlaceholderText("描述希望 Worker 在受控 Linux 桌面中完成的任务"), {
      target: { value: "跑一个任务" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建并自动准备 Worker" }));
    expect(await screen.findByText("任务已创建，但 Worker 准备失败")).toBeTruthy();
  });
});
