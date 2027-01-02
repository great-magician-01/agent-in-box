// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SaveProjectDeliverablesResult,
  TaskArtifactRecord,
  TaskDetail,
} from "@agent-in-box/protocol";
import { ToastProvider } from "../ui";
import { ArtifactsTab } from "../task-board/ArtifactsTab";
import { DeliverableSaveControl, type DeliverableRef } from "./DeliverableSaveControl";

const apiMocks = vi.hoisted(() => ({
  saveProjectDeliverables: vi.fn(),
  verifyTaskArtifact: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      saveProjectDeliverables: apiMocks.saveProjectDeliverables,
      verifyTaskArtifact: apiMocks.verifyTaskArtifact,
    },
  };
});

type SavedItem = SaveProjectDeliverablesResult["saved"][number];
type ConflictItem = SaveProjectDeliverablesResult["conflicts"][number];
type FailureItem = SaveProjectDeliverablesResult["failures"][number];

const TWO_ITEMS: DeliverableRef[] = [
  { taskId: "task-1", artifactId: "art-1" },
  { taskId: "task-1", artifactId: "art-2" },
];

function savedItem(artifactId: string, overwritten = false): SavedItem {
  return {
    taskId: "task-1",
    artifactId,
    fileName: `${artifactId}.zip`,
    path: `D:\\交付\\${artifactId}.zip`,
    sizeBytes: 128,
    sha256: "a".repeat(64),
    overwritten,
  };
}

function conflictItem(artifactId: string): ConflictItem {
  return {
    taskId: "task-1",
    artifactId,
    fileName: `${artifactId}.zip`,
    path: `D:\\交付\\${artifactId}.zip`,
  };
}

function failureItem(artifactId: string, message: string): FailureItem {
  return { taskId: "task-1", artifactId, message };
}

function saveResult(
  overrides: Partial<SaveProjectDeliverablesResult> = {},
): SaveProjectDeliverablesResult {
  return {
    directory: "D:\\交付",
    saved: [],
    conflicts: [],
    failures: [],
    ...overrides,
  };
}

function renderControl(props?: Partial<Parameters<typeof DeliverableSaveControl>[0]>): void {
  render(
    <ToastProvider>
      <DeliverableSaveControl projectId="proj-1" items={TWO_ITEMS} {...props} />
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("测试中禁止发起真实网络请求");
    }),
  );
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DeliverableSaveControl 冲突确认与覆盖", () => {
  it("无冲突时一次保存成功，提示已保存数量且不弹确认框", async () => {
    apiMocks.saveProjectDeliverables.mockResolvedValue(
      saveResult({ saved: [savedItem("art-1"), savedItem("art-2")] }),
    );
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));

    expect(await screen.findByText("已保存 2 个交付文件到本机目录")).toBeTruthy();
    expect(apiMocks.saveProjectDeliverables).toHaveBeenCalledTimes(1);
    expect(apiMocks.saveProjectDeliverables).toHaveBeenCalledWith("proj-1", TWO_ITEMS, false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("返回 conflicts 时弹出确认框列出冲突文件名与路径；选择「保留原文件」则不发起覆盖写入", async () => {
    apiMocks.saveProjectDeliverables.mockResolvedValue(
      saveResult({ conflicts: [conflictItem("art-1"), conflictItem("art-2")] }),
    );
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    const dialog = await screen.findByRole("dialog", {
      name: "2 个同名文件已存在，是否覆盖？",
    });
    expect(within(dialog).getByText("art-1.zip")).toBeTruthy();
    expect(within(dialog).getByText("art-2.zip")).toBeTruthy();
    expect(within(dialog).getByText("D:\\交付\\art-1.zip")).toBeTruthy();
    expect(within(dialog).getByText("D:\\交付\\art-2.zip")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "保留原文件" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.saveProjectDeliverables).toHaveBeenCalledTimes(1);
    expect(apiMocks.saveProjectDeliverables).toHaveBeenCalledWith("proj-1", TWO_ITEMS, false);
  });

  it("部分冲突确认覆盖后仅以 overwrite:true 重试冲突项，并提示已覆盖", async () => {
    apiMocks.saveProjectDeliverables
      .mockResolvedValueOnce(
        saveResult({
          saved: [savedItem("art-1")],
          conflicts: [conflictItem("art-2")],
        }),
      )
      .mockResolvedValueOnce(saveResult({ saved: [savedItem("art-2", true)] }));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    const dialog = await screen.findByRole("dialog", { name: "同名文件已存在，是否覆盖？" });
    expect(within(dialog).getByText("art-2.zip")).toBeTruthy();
    expect(within(dialog).queryByText("art-1.zip")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "覆盖保存" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.saveProjectDeliverables).toHaveBeenNthCalledWith(
      2,
      "proj-1",
      [{ taskId: "task-1", artifactId: "art-2" }],
      true,
    );
    expect(await screen.findByText("已保存 1 个交付文件到本机目录（同名文件已覆盖）")).toBeTruthy();
  });

  it("items 为空或 disabled 时保存按钮禁用", () => {
    render(
      <ToastProvider>
        <DeliverableSaveControl projectId="proj-1" items={[]} />
        <DeliverableSaveControl projectId="proj-1" items={TWO_ITEMS} disabled label="另一个按钮" />
      </ToastProvider>,
    );
    expect(screen.getByRole("button", { name: "保存到本机目录" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "另一个按钮" })).toHaveProperty("disabled", true);
  });
});

describe("DeliverableSaveControl 失败提示与重试", () => {
  it("初次保存接口抛错时显示行内错误，恢复后点击按钮可重试成功", async () => {
    apiMocks.saveProjectDeliverables
      .mockRejectedValueOnce(new Error("请先在本机目录设置中填写有效路径"))
      .mockResolvedValueOnce(saveResult({ saved: [savedItem("art-1"), savedItem("art-2")] }));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("请先在本机目录设置中填写有效路径"),
    );
    const retryButton = screen.getByRole("button", { name: "保存到本机目录" });
    expect(retryButton).toHaveProperty("disabled", false);

    fireEvent.click(retryButton);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await screen.findByText("已保存 2 个交付文件到本机目录")).toBeTruthy();
    expect(apiMocks.saveProjectDeliverables).toHaveBeenNthCalledWith(2, "proj-1", TWO_ITEMS, false);
  });

  it("初次保存返回 failures 时显示失败原因并保留按钮供重试", async () => {
    apiMocks.saveProjectDeliverables
      .mockResolvedValueOnce(
        saveResult({
          failures: [failureItem("art-1", "磁盘空间不足"), failureItem("art-2", "路径过长")],
        }),
      )
      .mockResolvedValueOnce(saveResult({ saved: [savedItem("art-1"), savedItem("art-2")] }));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("磁盘空间不足；路径过长"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("覆盖请求 reject 时确认框保持打开并显示错误，可点击「覆盖保存」重试成功", async () => {
    apiMocks.saveProjectDeliverables
      .mockResolvedValueOnce(saveResult({ conflicts: [conflictItem("art-1")] }))
      .mockRejectedValueOnce(new Error("目标文件正被其他程序占用"))
      .mockResolvedValueOnce(saveResult({ saved: [savedItem("art-1", true)] }));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    const dialog = await screen.findByRole("dialog", { name: "同名文件已存在，是否覆盖？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "覆盖保存" }));

    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toBe("目标文件正被其他程序占用"),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "覆盖保存" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.saveProjectDeliverables).toHaveBeenCalledTimes(3);
    expect(apiMocks.saveProjectDeliverables).toHaveBeenNthCalledWith(
      3,
      "proj-1",
      [{ taskId: "task-1", artifactId: "art-1" }],
      true,
    );
  });

  it("覆盖返回 HTTP 200 但 failures 非空（conflicts 为空）时不能静默丢错误，需显示失败且可重试", async () => {
    apiMocks.saveProjectDeliverables
      .mockResolvedValueOnce(saveResult({ conflicts: [conflictItem("art-1")] }))
      .mockResolvedValueOnce(
        saveResult({ failures: [failureItem("art-1", "覆盖失败：文件正被占用")] }),
      )
      .mockResolvedValueOnce(saveResult({ saved: [savedItem("art-1", true)] }));
    renderControl({ items: [{ taskId: "task-1", artifactId: "art-1" }] });

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    const dialog = await screen.findByRole("dialog", { name: "同名文件已存在，是否覆盖？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "覆盖保存" }));

    // 错误必须对用户可见（弹窗内 role="alert"），弹窗不能静默关闭。
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("覆盖失败：文件正被占用"),
    );
    const openDialog = screen.getByRole("dialog", { name: "同名文件已存在，是否覆盖？" });

    fireEvent.click(within(openDialog).getByRole("button", { name: "覆盖保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.saveProjectDeliverables).toHaveBeenNthCalledWith(
      3,
      "proj-1",
      [{ taskId: "task-1", artifactId: "art-1" }],
      true,
    );
  });

  it("部分覆盖成功、部分失败（conflicts 为空）时仅保留失败项供再次覆盖重试", async () => {
    apiMocks.saveProjectDeliverables
      .mockResolvedValueOnce(
        saveResult({ conflicts: [conflictItem("art-1"), conflictItem("art-2")] }),
      )
      .mockResolvedValueOnce(
        saveResult({
          saved: [savedItem("art-1", true)],
          failures: [failureItem("art-2", "权限被拒绝")],
        }),
      )
      .mockResolvedValueOnce(saveResult({ saved: [savedItem("art-2", true)] }));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));
    const dialog = await screen.findByRole("dialog", { name: "2 个同名文件已存在，是否覆盖？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "覆盖保存" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("权限被拒绝"));
    const openDialog = screen.getByRole("dialog");
    expect(within(openDialog).queryByText("art-1.zip")).toBeNull();
    expect(within(openDialog).getByText("art-2.zip")).toBeTruthy();

    fireEvent.click(within(openDialog).getByRole("button", { name: "覆盖保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.saveProjectDeliverables).toHaveBeenNthCalledWith(
      3,
      "proj-1",
      [{ taskId: "task-1", artifactId: "art-2" }],
      true,
    );
  });
});

describe("任务详情 ArtifactsTab 保存交付入口", () => {
  function taskArtifact(): TaskArtifactRecord {
    return {
      id: "art-9",
      projectId: "proj-artifacts",
      taskId: "task-9",
      name: "报告.pdf",
      relativePath: "out/报告.pdf",
      mediaType: "application/pdf",
      sizeBytes: 2048,
      sha256: "b".repeat(64),
      createdAt: "2027-01-02T00:00:00.000Z",
      verifiedAt: "2027-01-02T00:01:00.000Z",
    };
  }

  it("产物列表挂载 DeliverableSaveControl 并使用任务所属 projectId 与对应 artifactId", async () => {
    apiMocks.saveProjectDeliverables.mockResolvedValue(saveResult({ saved: [savedItem("art-9")] }));
    const detail: TaskDetail = {
      task: {
        id: "task-9",
        projectId: "proj-artifacts",
        vmId: "vm-1",
        originConversationId: "conv-1",
        assignedWorkerId: null,
        targetWorkerId: null,
        parentTaskId: null,
        objective: "生成交付报告",
        status: "created",
        priority: 0,
        attemptCount: 1,
        createdAt: "2027-01-02T00:00:00.000Z",
        updatedAt: "2027-01-02T00:00:00.000Z",
        startedAt: null,
        completedAt: null,
        latestSummary: null,
        result: null,
        errorCode: null,
        errorMessage: null,
        dependencyIds: [],
        queuePosition: null,
        vmPowerState: "running",
        vmOsFamily: "linux",
      },
      dependencies: [],
      events: [],
      attachments: [],
      artifacts: [taskArtifact()],
      eventsTruncated: false,
      eventsNextOffset: null,
    };

    render(
      <ToastProvider>
        <ArtifactsTab detail={detail} busy={false} onAction={vi.fn()} />
      </ToastProvider>,
    );

    expect(screen.getByRole("heading", { name: "回传产物" })).toBeTruthy();
    expect(screen.getByText("报告.pdf")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存到本机目录" }));

    await waitFor(() =>
      expect(apiMocks.saveProjectDeliverables).toHaveBeenCalledWith(
        "proj-artifacts",
        [{ taskId: "task-9", artifactId: "art-9" }],
        false,
      ),
    );
  });
});
