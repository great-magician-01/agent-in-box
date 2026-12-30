// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplaySensitiveScan, TaskReplayView } from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => ({
  taskReplay: vi.fn(),
  preflight: vi.fn(),
  exportReplay: vi.fn(),
}));

vi.mock("./api", () => ({
  api: {
    taskReplay: (...args: unknown[]) => mocks.taskReplay(...args),
    taskReplayExportPreflight: (...args: unknown[]) => mocks.preflight(...args),
    exportTaskReplay: (...args: unknown[]) => mocks.exportReplay(...args),
  },
  ApiRequestError: class ApiRequestError extends Error {},
}));

import { TaskReplay } from "./TaskReplay";

function makeReplay(): TaskReplayView {
  const shot = (id: string, kind: "before" | "after", sha: string) => ({
    id,
    taskId: "task-1",
    workerId: "worker-1",
    vmId: "vm-1",
    executionAttempt: 1,
    kind,
    width: 1280,
    height: 720,
    dpi: 96,
    scaleFactor: 1,
    sha256: sha,
    sizeBytes: 1024,
    capturedAt: kind === "before" ? "2026-12-29T10:00:01.000Z" : "2026-12-29T10:00:03.000Z",
  });
  return {
    schemaVersion: 1,
    readOnly: true,
    generatedAt: "2026-12-29T11:00:00.000Z",
    productVersion: "0.3.2",
    task: {
      id: "task-1",
      projectId: "project-1",
      vmId: "vm-1",
      originConversationId: "conv-1",
      originTurnId: null,
      assignedWorkerId: "worker-1",
      targetWorkerId: null,
      parentTaskId: null,
      objective: "整理销售报表并发送给客户",
      status: "running",
      priority: 0,
      attemptCount: 1,
      createdAt: "2026-12-29T09:59:00.000Z",
      updatedAt: "2026-12-29T10:00:02.000Z",
      startedAt: "2026-12-29T09:59:10.000Z",
      completedAt: null,
      latestSummary: null,
      result: null,
      errorCode: null,
      errorMessage: null,
    },
    execution: null,
    project: { id: "project-1", name: "Demo" },
    vm: { id: "vm-1", name: "VM" },
    worker: {
      id: "worker-1",
      status: "running",
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      providerId: "openai",
      modelId: "gpt-5-mini",
    },
    model: {
      configured: { providerId: "openai", model: "gpt-5-mini" },
      observed: [
        {
          providerId: "openai",
          model: "gpt-5-mini",
          requestCount: 2,
          completedCount: 1,
          failedCount: 1,
          cancelledCount: 0,
          inputTokens: 100,
          outputTokens: 20,
          firstRequestAt: "2026-12-29T10:00:00.100Z",
          lastRequestAt: "2026-12-29T10:00:02.500Z",
        },
      ],
      telemetry: "recorded",
    },
    plugins: {
      workerPluginSnapshotId: "snap-1",
      snapshotId: "snap-1",
      snapshotCreatedAt: "2026-12-29T09:59:00.000Z",
      status: "recorded",
      scope: "worker_session_snapshot",
      extensions: [
        {
          pluginId: "excel-export",
          version: "1.2.3",
          packageSha256: "b".repeat(64),
          target: "worker",
          entryPath: "dist/worker.js",
        },
      ],
    },
    screenshots: [
      shot("shot-before", "before", "a".repeat(64)),
      shot("shot-after", "after", "b".repeat(64)),
    ],
    actions: [
      {
        id: "action-1",
        taskId: "task-1",
        workerId: "worker-1",
        vmId: "vm-1",
        leaseId: "lease-1",
        type: "click",
        action: { type: "click", point: { x: 12, y: 34 } },
        sourceScreenshotId: "shot-before",
        beforeScreenshotId: "shot-before",
        afterScreenshotId: "shot-after",
        display: { width: 1280, height: 720, dpi: 96, scaleFactor: 1 },
        executionAttempt: 1,
        status: "executed",
        result: { ok: true },
        errorCode: null,
        errorMessage: null,
        approvalId: "approval-1",
        createdAt: "2026-12-29T10:00:00.500Z",
        executedAt: "2026-12-29T10:00:02.000Z",
        durationMs: 1500,
      },
    ],
    approvals: [
      {
        id: "approval-1",
        taskId: "task-1",
        workerId: "worker-1",
        actionId: "action-1",
        executionAttempt: 1,
        actionType: "click",
        contextSummary: "请求点击确认按钮",
        status: "approved",
        requestedAt: "2026-12-29T10:00:00.500Z",
        expiresAt: "2026-12-29T10:05:00.000Z",
        resolvedAt: "2026-12-29T10:00:01.500Z",
        resolvedBy: "local-user",
        resolutionNote: "界面批准",
        action: { type: "click", point: { x: 12, y: 34 } },
      },
    ],
    messages: [
      {
        id: "msg-1",
        conversationId: "conv-1",
        workerId: "worker-1",
        taskId: "task-1",
        role: "user",
        mode: "prompt",
        content: "请点击确认按钮",
        createdAt: "2026-12-29T10:00:00.000Z",
      },
    ],
    artifacts: [
      {
        id: "artifact-1",
        projectId: "project-1",
        taskId: "task-1",
        name: "report.csv",
        relativePath: "reports/report.csv",
        mediaType: "text/csv",
        sizeBytes: 2048,
        sha256: "c".repeat(64),
        createdAt: "2026-12-29T10:00:04.000Z",
        verifiedAt: "2026-12-29T10:00:04.000Z",
      },
    ],
    timeline: [
      {
        kind: "message",
        id: "message:msg-1",
        at: "2026-12-29T10:00:00.000Z",
        sourceId: "msg-1",
        messageId: "msg-1",
        role: "user",
        mode: "prompt",
      },
      {
        kind: "approval",
        id: "approval:approval-1",
        at: "2026-12-29T10:00:00.500Z",
        sourceId: "approval-1",
        approvalId: "approval-1",
        actionId: "action-1",
        actionType: "click",
        status: "approved",
      },
      {
        kind: "screenshot",
        id: "screenshot:shot-before",
        at: "2026-12-29T10:00:01.000Z",
        sourceId: "shot-before",
        screenshotId: "shot-before",
        screenshotKind: "before",
      },
      {
        kind: "action",
        id: "action:action-1",
        at: "2026-12-29T10:00:02.000Z",
        sourceId: "action-1",
        actionId: "action-1",
        actionType: "click",
        status: "executed",
        sourceScreenshotId: "shot-before",
        beforeScreenshotId: "shot-before",
        afterScreenshotId: "shot-after",
        approvalId: "approval-1",
      },
      {
        kind: "screenshot",
        id: "screenshot:shot-after",
        at: "2026-12-29T10:00:03.000Z",
        sourceId: "shot-after",
        screenshotId: "shot-after",
        screenshotKind: "after",
      },
      {
        kind: "artifact",
        id: "artifact:artifact-1",
        at: "2026-12-29T10:00:04.000Z",
        sourceId: "artifact-1",
        artifactId: "artifact-1",
      },
    ],
    truncated: false,
  };
}

function makeScan(withFindings: boolean): ReplaySensitiveScan {
  const findings = withFindings
    ? [
        {
          id: "key_value_secret:messages[0].content:0",
          category: "credential" as const,
          severity: "high" as const,
          label: "键值对凭据",
          path: "messages[0].content",
          entryId: "message:msg-1",
          preview: "password=[REDACTED]",
          matchLength: 20,
          replacement: "[REDACTED]",
        },
      ]
    : [];
  return {
    scannerVersion: "replay-sensitive-scan-v1",
    scannedAt: "2026-12-29T11:00:00.000Z",
    safe: !withFindings,
    scannedStrings: 20,
    findings,
    summary: {
      total: findings.length,
      high: findings.length,
      medium: 0,
      low: 0,
      byCategory: {
        private_key: 0,
        credential: findings.length,
        personal_contact: 0,
        local_path: 0,
      },
    },
    truncated: false,
    binaryContentScanned: false,
    note: "已检查文本内容；截图与产物文件只校验哈希。",
  };
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  mocks.taskReplay.mockReset().mockResolvedValue(makeReplay());
  mocks.preflight.mockReset().mockResolvedValue(makeScan(false));
  mocks.exportReplay
    .mockReset()
    .mockResolvedValue({ blob: new Blob(["zip"]), filename: "agent-in-box-replay-task-1.zip" });
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:replay-export"),
    writable: true,
    configurable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    writable: true,
    configurable: true,
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TaskReplay", () => {
  it("steps through messages, approvals, screenshots, actions and artifacts read-only", async () => {
    render(<TaskReplay taskId="task-1" />);
    await screen.findByText("只读回放");
    expect(screen.getByText(/不会重新执行旧动作/)).toBeTruthy();
    expect(screen.getByText("gpt-5-mini")).toBeTruthy();
    expect(screen.getByText(/excel-export/)).toBeTruthy();
    expect(screen.getByText("第 1 / 6 步")).toBeTruthy();
    expect(screen.getByText("请点击确认按钮")).toBeTruthy();
    // Replay UI must not expose mutating approval or execution controls.
    expect(screen.queryByRole("button", { name: /^批准$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^拒绝$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /校验产物/ })).toBeNull();

    const prev = screen.getByRole("button", { name: "上一步" });
    const next = screen.getByRole("button", { name: "下一步" });
    expect(prev).toHaveProperty("disabled", true);

    fireEvent.click(next);
    expect(screen.getByText("第 2 / 6 步")).toBeTruthy();
    expect(screen.getByText("审批证据 · 已批准")).toBeTruthy();
    expect(screen.getByText("请求点击确认按钮")).toBeTruthy();
    expect(screen.getByAltText("关联动作 · 操作前").getAttribute("src")).toBe(
      "/api/v1/tasks/task-1/screenshots/shot-before",
    );
    expect(screen.getByAltText("关联动作 · 操作后").getAttribute("src")).toBe(
      "/api/v1/tasks/task-1/screenshots/shot-after",
    );

    fireEvent.click(next);
    expect(screen.getByText("第 3 / 6 步")).toBeTruthy();
    expect(screen.getByAltText("操作前截图").getAttribute("src")).toBe(
      "/api/v1/tasks/task-1/screenshots/shot-before",
    );

    fireEvent.click(next);
    expect(screen.getByText("第 4 / 6 步")).toBeTruthy();
    expect(screen.getByAltText("操作前").getAttribute("src")).toBe(
      "/api/v1/tasks/task-1/screenshots/shot-before",
    );
    expect(screen.getByAltText("操作后").getAttribute("src")).toBe(
      "/api/v1/tasks/task-1/screenshots/shot-after",
    );
    expect(screen.getAllByText("审批证据 · 已批准").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: /产物 · report.csv/ }));
    expect(screen.getByText("第 6 / 6 步")).toBeTruthy();
    expect(screen.getByText("reports/report.csv")).toBeTruthy();
    expect(screen.getByText("c".repeat(64))).toBeTruthy();
    expect(next).toHaveProperty("disabled", true);

    // Keyboard arrows step backward and forward without re-executing anything.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByText("第 5 / 6 步")).toBeTruthy();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText("第 6 / 6 步")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Home" });
    expect(screen.getByText("第 1 / 6 步")).toBeTruthy();
    expect(mocks.exportReplay).not.toHaveBeenCalled();
  });

  it("requires a sensitive-content preflight and acknowledgement before raw export", async () => {
    mocks.preflight.mockResolvedValue(makeScan(true));
    render(<TaskReplay taskId="task-1" />);
    await screen.findByText("只读回放");

    fireEvent.click(screen.getByRole("button", { name: "导出离线包" }));
    const dialog = await screen.findByRole("dialog", { name: "导出离线回放" });
    await within(dialog).findByText(/发现 1 处潜在敏感信息/);
    expect(mocks.preflight).toHaveBeenCalledWith("task-1");
    expect(within(dialog).getByText("password=[REDACTED]")).toBeTruthy();
    expect(within(dialog).queryByText("hunter2-secret")).toBeNull();

    const rawButton = within(dialog).getByRole("button", { name: "原样导出" });
    expect(rawButton).toHaveProperty("disabled", true);
    const ack = within(dialog).getByRole("checkbox");
    fireEvent.click(ack);
    expect(rawButton).toHaveProperty("disabled", false);

    const redactedButton = within(dialog).getByRole("button", { name: "脱敏并导出（推荐）" });
    fireEvent.click(redactedButton);
    await waitFor(() =>
      expect(mocks.exportReplay).toHaveBeenCalledWith("task-1", { mode: "redacted" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText(/已下载离线回放包/)).toBeTruthy();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    // Raw export remains available only after explicit acknowledgement.
    mocks.exportReplay.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "导出离线包" }));
    const rawDialog = await screen.findByRole("dialog", { name: "导出离线回放" });
    await within(rawDialog).findByText(/发现 1 处潜在敏感信息/);
    const checkedAck = within(rawDialog).getByRole("checkbox");
    fireEvent.click(checkedAck);
    fireEvent.click(within(rawDialog).getByRole("button", { name: "原样导出" }));
    await waitFor(() =>
      expect(mocks.exportReplay).toHaveBeenCalledWith("task-1", {
        mode: "raw",
        acknowledgeFindings: true,
      }),
    );
  });

  it("exports directly when preflight finds no sensitive content", async () => {
    render(<TaskReplay taskId="task-1" />);
    await screen.findByText("只读回放");
    fireEvent.click(screen.getByRole("button", { name: "导出离线包" }));
    const dialog = await screen.findByRole("dialog", { name: "导出离线回放" });
    await within(dialog).findByText(/未发现潜在敏感信息/);
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "原样导出" })).toBeNull();
    mocks.exportReplay.mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "导出离线包" }));
    await waitFor(() =>
      expect(mocks.exportReplay).toHaveBeenCalledWith("task-1", { mode: "redacted" }),
    );
  });
});
