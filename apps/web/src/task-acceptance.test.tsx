// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TaskAcceptanceCompletion,
  TaskAcceptanceCriterionRecord,
  TaskDecisionRequestRecord,
  TaskHandoffRecord,
  TaskReviewRecord,
} from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => {
  class MockApiRequestError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
      readonly details?: unknown,
    ) {
      super(message);
      this.name = "ApiRequestError";
    }
  }
  return {
    ApiRequestError: MockApiRequestError,
    taskAcceptance: vi.fn(),
    taskReviews: vi.fn(),
    taskHandoff: vi.fn(),
    taskDecisions: vi.fn(),
    resolveTaskDecision: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    taskAcceptance: mocks.taskAcceptance,
    taskReviews: mocks.taskReviews,
    taskHandoff: mocks.taskHandoff,
    taskDecisions: mocks.taskDecisions,
    resolveTaskDecision: mocks.resolveTaskDecision,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { AcceptanceTab } from "./task-board/AcceptanceTab";

function criterion(
  overrides: Partial<TaskAcceptanceCriterionRecord> = {},
): TaskAcceptanceCriterionRecord {
  return {
    id: "c1",
    taskId: "task-1",
    ordinal: 1,
    statement: "报表文件已生成",
    method: "file",
    spec: { path: "reports/report.csv" },
    required: true,
    status: "passed",
    evidence: [],
    verifiedAt: "2026-01-02T03:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T03:00:00.000Z",
    ...overrides,
  };
}

function review(overrides: Partial<TaskReviewRecord> = {}): TaskReviewRecord {
  return {
    id: "r-latest",
    taskId: "task-1",
    reviewer: "router",
    verdict: "rejected",
    gaps: ["缺少邮件截图", { statement: "客户回复未记录" }],
    notes: "还差两项证据",
    createdAt: "2026-01-03T03:00:00.000Z",
    ...overrides,
  };
}

function handoff(overrides: Partial<TaskHandoffRecord> = {}): TaskHandoffRecord {
  return {
    id: "h1",
    taskId: "task-1",
    workerId: "worker-1",
    content: {
      done: "已生成报表",
      left: "尚未发送给客户",
      where: "reports 目录",
      gotchas: "注意 CSV 编码",
      next: "等待人工确认后发送",
    },
    createdAt: "2026-01-03T04:00:00.000Z",
    ...overrides,
  };
}

function completionResult(
  overrides: Partial<TaskAcceptanceCompletion["result"]> = {},
): TaskAcceptanceCompletion["result"] {
  return {
    requestId: "complete-1",
    offline: true,
    verified: true,
    verifiedAt: "2026-01-05T06:00:00.000Z",
    detail: null,
    evidence: [
      {
        type: "file",
        verified: true,
        detail: "Guest 文件校验通过",
        path: "reports/report.csv",
        sha256: "a".repeat(64),
        sizeBytes: 2048,
      },
      {
        type: "process",
        verified: true,
        detail: "Guest 进程校验通过",
        pids: [4321],
      },
    ],
    artifacts: [
      {
        path: "reports/report.csv",
        sha256: "a".repeat(64),
        sizeBytes: 2048,
        name: "report.csv",
      },
    ],
    artifactsPulled: true,
    artifactError: null,
    workerId: "worker-offline-1",
    ...overrides,
  };
}

function decision(overrides: Partial<TaskDecisionRequestRecord> = {}): TaskDecisionRequestRecord {
  return {
    id: "d-pending",
    taskId: "task-1",
    workerId: "worker-1",
    requestId: "req-1",
    what: "删除工作区外的旧备份目录",
    why: "释放磁盘空间以继续构建",
    impact: "将永久删除历史归档",
    status: "pending",
    createdAt: "2026-01-04T03:00:00.000Z",
    resolvedAt: null,
    resolvedBy: null,
    resolutionNote: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.taskDecisions.mockResolvedValue([]);
  mocks.resolveTaskDecision.mockResolvedValue(decision({ status: "approved" }));
  mocks.taskAcceptance.mockResolvedValue({
    criteria: [
      criterion(),
      criterion({
        id: "c2",
        ordinal: 2,
        statement: "发送前由人工确认收件人",
        method: "human",
        spec: {},
        required: false,
        status: "pending",
        verifiedAt: null,
      }),
    ],
    completion: null,
  });
  mocks.taskReviews.mockResolvedValue([
    review(),
    review({
      id: "r-old",
      reviewer: "human",
      verdict: "accepted",
      gaps: [],
      notes: "更早的评审记录",
      createdAt: "2026-01-02T03:00:00.000Z",
    }),
  ]);
  mocks.taskHandoff.mockResolvedValue(handoff());
});

afterEach(() => {
  cleanup();
});

describe("AcceptanceTab", () => {
  it("renders acceptance criteria, the latest review and the latest handoff", async () => {
    render(<AcceptanceTab taskId="task-1" />);
    await screen.findByText("报表文件已生成");

    // Criteria with method, status and required flag.
    expect(screen.getByText("方式：文件")).toBeTruthy();
    expect(screen.getByText("已通过")).toBeTruthy();
    expect(screen.getByText("必需")).toBeTruthy();
    expect(screen.getByText("发送前由人工确认收件人")).toBeTruthy();
    expect(screen.getByText("方式：人工")).toBeTruthy();
    expect(screen.getByText("待验证")).toBeTruthy();
    expect(screen.getByText("可选")).toBeTruthy();

    // Only the newest review is shown, including verdict, notes and gaps.
    expect(screen.getByText("已拒绝")).toBeTruthy();
    expect(screen.getByText("Router")).toBeTruthy();
    expect(screen.getByText("还差两项证据")).toBeTruthy();
    expect(screen.getByText("缺少邮件截图")).toBeTruthy();
    expect(screen.getByText("客户回复未记录")).toBeTruthy();
    expect(screen.queryByText("更早的评审记录")).toBeNull();

    // Handoff fields and worker attribution.
    expect(screen.getByText("已生成报表")).toBeTruthy();
    expect(screen.getByText("尚未发送给客户")).toBeTruthy();
    expect(screen.getByText("reports 目录")).toBeTruthy();
    expect(screen.getByText("注意 CSV 编码")).toBeTruthy();
    expect(screen.getByText("等待人工确认后发送")).toBeTruthy();
    expect(screen.getByText(/worker-1/)).toBeTruthy();

    // Read-only surface: no mutating controls are rendered.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders the offline completion summary and verified evidence before criteria", async () => {
    mocks.taskAcceptance.mockResolvedValue({
      criteria: [criterion()],
      completion: {
        summary: "离线期间完成了报表导出",
        result: completionResult(),
      },
    });
    render(<AcceptanceTab taskId="task-1" />);

    expect(await screen.findByText("离线期间完成了报表导出")).toBeTruthy();
    const region = screen.getByRole("region", { name: "完成证据" });
    expect(within(region).getByText("完成证据（离线 Worker 提交）")).toBeTruthy();
    expect(within(region).getByText("已核验")).toBeTruthy();
    expect(within(region).getByText(/worker-offline-1/)).toBeTruthy();

    // Evidence items show type, target, verdict, detail, hash prefix and readable size.
    expect(within(region).getByText("文件")).toBeTruthy();
    expect(within(region).getByText("reports/report.csv")).toBeTruthy();
    expect(within(region).getByText("SHA-256：aaaaaaaaaaaa")).toBeTruthy();
    expect(within(region).getByText("大小：2.0 KiB")).toBeTruthy();
    expect(within(region).getByText("Guest 文件校验通过")).toBeTruthy();
    expect(within(region).getByText("进程")).toBeTruthy();
    expect(within(region).getByText("PID 4321")).toBeTruthy();
    expect(within(region).getByText("Guest 进程校验通过")).toBeTruthy();
    expect(within(region).getAllByText("通过")).toHaveLength(2);

    // Artifacts list name and size.
    expect(within(region).getByText("产物")).toBeTruthy();
    expect(within(region).getByText("report.csv")).toBeTruthy();
    expect(within(region).getByText("2.0 KiB")).toBeTruthy();

    // Read-only block: no buttons inside the completion section.
    expect(within(region).queryByRole("button")).toBeNull();

    const labels = screen
      .getAllByRole("region")
      .map((section) => section.getAttribute("aria-label"));
    expect(labels.indexOf("完成证据")).toBeLessThan(labels.indexOf("验收标准"));
  });

  it("shows the failure reason when offline completion verification fails", async () => {
    mocks.taskAcceptance.mockResolvedValue({
      criteria: [],
      completion: {
        summary: "离线期间尝试导出报表",
        result: completionResult({
          verified: false,
          detail: "文件哈希与 Worker 上报不一致",
          evidence: [
            {
              type: "file",
              verified: false,
              detail: "sha256 不匹配",
              path: "reports/report.csv",
              sha256: "b".repeat(64),
              sizeBytes: 512,
            },
          ],
          artifacts: [],
        }),
      },
    });
    render(<AcceptanceTab taskId="task-1" />);

    expect(await screen.findByText("离线期间尝试导出报表")).toBeTruthy();
    const region = screen.getByRole("region", { name: "完成证据" });
    expect(within(region).getByText("未核验")).toBeTruthy();
    expect(within(region).getByText("文件哈希与 Worker 上报不一致")).toBeTruthy();
    expect(within(region).getByText("未通过")).toBeTruthy();
    expect(within(region).getByText("sha256 不匹配")).toBeTruthy();
    expect(within(region).getByText("SHA-256：bbbbbbbbbbbb")).toBeTruthy();
    expect(within(region).getByText("大小：512 B")).toBeTruthy();
    expect(within(region).queryByText("产物")).toBeNull();
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it("does not render the completion section without an offline completion", async () => {
    mocks.taskAcceptance.mockResolvedValue({ criteria: [criterion()], completion: null });
    render(<AcceptanceTab taskId="task-1" />);

    expect(await screen.findByText("报表文件已生成")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "完成证据" })).toBeNull();
    expect(screen.queryByText("完成证据（离线 Worker 提交）")).toBeNull();
  });

  it("shows Chinese empty states when nothing has been recorded", async () => {
    mocks.taskAcceptance.mockResolvedValue({ criteria: [], completion: null });
    mocks.taskReviews.mockResolvedValue([]);
    mocks.taskHandoff.mockResolvedValue(null);
    render(<AcceptanceTab taskId="task-1" />);

    expect(await screen.findByText("暂无验收标准")).toBeTruthy();
    expect(screen.getByText("暂无评审记录")).toBeTruthy();
    expect(screen.getByText("暂无交接记录")).toBeTruthy();
    expect(screen.getByText("暂无决策请求")).toBeTruthy();
  });

  it("lists decision requests pending first with what, why, impact and resolution state", async () => {
    const approved = decision({
      id: "d-approved",
      requestId: "req-old",
      what: "重启生产数据库",
      why: "修复卡死的连接",
      impact: "服务短暂不可用",
      status: "approved",
      resolvedAt: "2026-01-05T03:00:00.000Z",
      resolvedBy: "human",
      resolutionNote: "维护窗口内允许",
    });
    const pending = decision({ id: "d-pending" });
    mocks.taskDecisions.mockResolvedValue([approved, pending]);
    render(<AcceptanceTab taskId="task-1" />);

    expect(await screen.findByText("删除工作区外的旧备份目录")).toBeTruthy();
    const region = screen.getByRole("region", { name: "决策请求" });
    const items = within(region).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText("删除工作区外的旧备份目录")).toBeTruthy();
    expect(within(items[0]!).getByText("释放磁盘空间以继续构建")).toBeTruthy();
    expect(within(items[0]!).getByText("将永久删除历史归档")).toBeTruthy();
    expect(within(items[0]!).getByText("待处理")).toBeTruthy();
    expect(within(items[0]!).getByRole("button", { name: "批准" })).toBeTruthy();
    expect(within(items[0]!).getByRole("button", { name: "拒绝" })).toBeTruthy();

    expect(within(items[1]!).getByText("重启生产数据库")).toBeTruthy();
    expect(within(items[1]!).getByText("已批准")).toBeTruthy();
    expect(within(items[1]!).getByText(/处理方：人工/)).toBeTruthy();
    expect(within(items[1]!).getByText(/备注：维护窗口内允许/)).toBeTruthy();
    expect(within(items[1]!).queryByRole("button")).toBeNull();
  });

  it("approves a decision and refreshes the list", async () => {
    let rows = [decision()];
    mocks.taskDecisions.mockImplementation(async () => rows);
    mocks.resolveTaskDecision.mockImplementation(
      async (_taskId: string, decisionId: string, body: { approve: boolean }) => {
        const updated = decision({
          id: decisionId,
          status: body.approve ? "approved" : "rejected",
          resolvedAt: "2026-01-05T03:00:00.000Z",
          resolvedBy: "human",
        });
        rows = rows.map((row) => (row.id === decisionId ? updated : row));
        return updated;
      },
    );
    render(<AcceptanceTab taskId="task-1" />);

    const approve = await screen.findByRole("button", { name: "批准" });
    fireEvent.click(approve);
    await waitFor(() =>
      expect(mocks.resolveTaskDecision).toHaveBeenCalledWith("task-1", "d-pending", {
        approve: true,
      }),
    );
    expect(await screen.findByText("已批准")).toBeTruthy();
    await waitFor(() => expect(mocks.taskDecisions).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
  });

  it("rejects a decision and refreshes the list", async () => {
    let rows = [decision()];
    mocks.taskDecisions.mockImplementation(async () => rows);
    mocks.resolveTaskDecision.mockImplementation(
      async (_taskId: string, decisionId: string, body: { approve: boolean }) => {
        const updated = decision({
          id: decisionId,
          status: body.approve ? "approved" : "rejected",
          resolvedAt: "2026-01-05T03:00:00.000Z",
          resolvedBy: "human",
        });
        rows = rows.map((row) => (row.id === decisionId ? updated : row));
        return updated;
      },
    );
    render(<AcceptanceTab taskId="task-1" />);

    const reject = await screen.findByRole("button", { name: "拒绝" });
    fireEvent.click(reject);
    await waitFor(() =>
      expect(mocks.resolveTaskDecision).toHaveBeenCalledWith("task-1", "d-pending", {
        approve: false,
      }),
    );
    expect(await screen.findByText("已拒绝")).toBeTruthy();
    await waitFor(() => expect(mocks.taskDecisions).toHaveBeenCalledTimes(2));
  });

  it("reports load failures and retries on demand", async () => {
    mocks.taskAcceptance.mockRejectedValueOnce(new Error("network down"));
    render(<AcceptanceTab taskId="task-1" />);

    expect(await screen.findByText("任务验收信息没有加载完成")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mocks.taskAcceptance).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("报表文件已生成")).toBeTruthy();
  });
});
