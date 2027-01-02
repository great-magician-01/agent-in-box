// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CuaApprovalRecord,
  TaskDecisionRequestRecord,
  WorkerStatus,
  WorkerView,
} from "@agent-in-box/protocol";
import { WorkerConversation } from "../WorkerConversation";
import { api } from "../api";

const state = vi.hoisted(() => ({
  status: "idle" as WorkerStatus,
  connected: true,
  taskStatus: "queued",
  currentTaskId: null as string | null,
  lastErrorMessage: null as string | null,
  approvals: [] as CuaApprovalRecord[],
  decisions: [] as TaskDecisionRequestRecord[],
  onResumeConnected: true,
}));

vi.mock("../api", () => {
  const currentWorker = (): WorkerView => ({
    worker: {
      id: "w-1",
      projectId: "project-1",
      vmId: "vm-1",
      conversationId: "conv-1",
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      status: state.status,
      currentTaskId: state.currentTaskId,
      currentExecutionAttempt: null,
      capabilitySet: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      archivedAt: state.status === "archived" ? "2026-01-01T00:00:00.000Z" : null,
      agentSessionRef: "ref-1",
      sessionVersion: null,
      lastHeartbeatAt: null,
      archiveSummary: "summary",
      lastErrorCode: state.lastErrorMessage ? "worker_rpc_disconnected" : null,
      lastErrorMessage: state.lastErrorMessage,
      providerId: "mock",
      modelId: "mock-model",
    },
    runtime: {
      connected: state.connected,
      protocolVersion: state.connected ? "0.1.0" : null,
      engineVersion: "1.5.1",
      sessionVersion: null,
      lastError: state.lastErrorMessage,
      restoreMode: null,
      restoredAt: null,
    },
  });
  return {
    api: {
      worker: vi.fn(async () => currentWorker()),
      workerMessages: vi.fn(async () => []),
      vm: vi.fn(async () => null),
      taskDetail: vi.fn(async () => ({
        task: { id: state.currentTaskId ?? "task-1", status: state.taskStatus },
        dependencies: [],
        events: [],
        attachments: [],
        artifacts: [],
        eventsTruncated: false,
        eventsNextOffset: null,
      })),
      taskDecisions: vi.fn(async () => state.decisions),
      approvals: vi.fn(async () => state.approvals),
      approveApproval: vi.fn(async () => state.approvals[0]),
      rejectApproval: vi.fn(async () => state.approvals[0]),
      resolveTaskDecision: vi.fn(
        async (_taskId: string, decisionId: string, body: { approve: boolean }) => ({
          ...state.decisions.find((item) => item.id === decisionId)!,
          status: body.approve ? "approved" : "rejected",
        }),
      ),
      workerResume: vi.fn(async () => {
        state.status = "idle";
        state.connected = state.onResumeConnected;
        state.lastErrorMessage = null;
        return {
          worker: currentWorker(),
          restoreMode: "native",
          context: {},
          notice: null,
        };
      }),
      workerPrompt: vi.fn(async () => ({ taskId: "task-new", worker: currentWorker() })),
      workerSteer: vi.fn(async () => ({ disposition: "queued", taskId: "task-1" })),
      workerFollowUp: vi.fn(async () => ({ disposition: "started", taskId: "task-1" })),
      workerAbort: vi.fn(async () => currentWorker()),
    },
    subscribeTaskEvents: () => () => undefined,
  };
});

function pendingApproval(): CuaApprovalRecord {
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
  };
}

function pendingDecision(): TaskDecisionRequestRecord {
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
  };
}

describe("WorkerConversation prompts and approval entry points", () => {
  beforeAll(() => {
    // jsdom does not implement ResizeObserver, which the scroll hook uses.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
  });

  beforeEach(() => {
    state.status = "idle";
    state.connected = true;
    state.taskStatus = "queued";
    state.currentTaskId = null;
    state.lastErrorMessage = null;
    state.approvals = [];
    state.decisions = [];
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it("shows resume action for failed Workers instead of a dead-end followUp hint, and resumes inline", async () => {
    state.status = "failed";
    state.connected = false;
    state.lastErrorMessage = "Worker RPC 连接已断开";

    render(<WorkerConversation workerId="w-1" revision={0} />);
    const banner = await screen.findByTestId("worker-resume-banner");
    expect(banner.textContent).toContain("Worker RPC 连接已断开");
    const textarea = screen.getByRole("textbox", { name: "消息" });
    expect((textarea as HTMLTextAreaElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "恢复 Worker" }));
    await waitFor(() => expect(api.workerResume).toHaveBeenCalledWith("w-1", { mode: "auto" }));
    expect(await screen.findByText(/Worker 会话已恢复/)).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(
        false,
      ),
    );
  });

  it("routes archived Workers to resume rather than follow-up", async () => {
    state.status = "archived";
    state.connected = false;
    render(<WorkerConversation workerId="w-1" revision={0} />);
    await screen.findByTestId("worker-resume-banner");
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(
      true,
    );
    expect(api.workerFollowUp).not.toHaveBeenCalled();
  });

  it("surfaces pending CUA approvals and decision requests inline and delivers follow-up text when paused for decision", async () => {
    state.status = "running";
    state.connected = true;
    state.taskStatus = "running";
    state.currentTaskId = "task-1";
    state.approvals = [pendingApproval()];
    state.decisions = [pendingDecision()];

    render(<WorkerConversation workerId="w-1" revision={0} />);

    expect(await screen.findByText("点击桌面上的安装确认按钮")).toBeTruthy();
    expect(screen.getByText("是否允许删除旧日志目录")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "批准操作" }));
    expect(api.approveApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认批准" }));
    await waitFor(() =>
      expect(api.approveApproval).toHaveBeenCalledWith("ap-1", expect.any(String)),
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: /批准决策/ }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /批准决策/ }));
    expect(api.resolveTaskDecision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /确认批准/ }));
    await waitFor(() =>
      expect(api.resolveTaskDecision).toHaveBeenCalledWith(
        "task-1",
        "dec-1",
        expect.objectContaining({ approve: true }),
      ),
    );

    const textarea = screen.getByRole("textbox", { name: "消息" });
    fireEvent.change(textarea, { target: { value: "先保留最近七天的日志" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(api.workerFollowUp).toHaveBeenCalledWith("w-1", { text: "先保留最近七天的日志" }),
    );
    expect(api.workerSteer).not.toHaveBeenCalled();
  });

  it("sends idle prompts via workerPrompt when connected and idle", async () => {
    state.status = "idle";
    state.connected = true;
    state.taskStatus = null as unknown as string;
    render(<WorkerConversation workerId="w-1" revision={0} />);
    const textarea = await screen.findByRole("textbox", { name: "消息" });
    await waitFor(() => expect((textarea as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(textarea, { target: { value: "帮我检查工作区目录结构" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(api.workerPrompt).toHaveBeenCalledWith("w-1", { text: "帮我检查工作区目录结构" }),
    );
  });
});
