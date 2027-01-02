// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ImportProjectLocalFilesResult,
  InboxFileRecord,
  ProjectDetail,
  ProjectLocalFileEntry,
  ProjectLocalFilesResponse,
  TaskArtifactRecord,
} from "@agent-in-box/protocol";
import { ToastProvider } from "../ui";
import { FilesPanel } from "./FilesPanel";

const apiMocks = vi.hoisted(() => ({
  projectLocalFiles: vi.fn(),
  importProjectLocalFiles: vi.fn(),
  updateProject: vi.fn(),
  saveProjectDeliverables: vi.fn(),
  inbox: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      projectLocalFiles: apiMocks.projectLocalFiles,
      importProjectLocalFiles: apiMocks.importProjectLocalFiles,
      updateProject: apiMocks.updateProject,
      saveProjectDeliverables: apiMocks.saveProjectDeliverables,
      inbox: apiMocks.inbox,
    },
  };
});

function localFile(name: string, sizeBytes = 1024): ProjectLocalFileEntry {
  return { name, sizeBytes, modifiedAt: "2027-01-02T08:00:00.000Z" };
}

function inboxRecord(name: string): InboxFileRecord {
  return {
    id: `inbox-${name}`,
    originalName: name,
    contentType: "text/plain",
    sizeBytes: 1024,
    sha256: "c".repeat(64),
    projectId: "proj-1",
    createdAt: "2027-01-02T09:00:00.000Z",
  };
}

function artifact(id: string, name: string): TaskArtifactRecord {
  return {
    id,
    projectId: "proj-1",
    taskId: "task-123456789",
    name,
    relativePath: `out/${name}`,
    mediaType: "application/octet-stream",
    sizeBytes: 256,
    sha256: "d".repeat(64),
    createdAt: "2027-01-02T10:00:00.000Z",
    verifiedAt: "2027-01-02T10:01:00.000Z",
  };
}

function detailOf(
  localDirectoryPath: string | null,
  artifacts: TaskArtifactRecord[] = [],
): ProjectDetail {
  return {
    project: {
      id: "proj-1",
      name: "文件测试项目",
      description: "",
      defaultVmBindingId: null,
      workspaceConfig: { localDirectoryPath },
      agentConfig: { mcpEnabled: false },
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
      archivedAt: null,
    },
    bindings: [],
    conversationCount: 0,
    activeTaskCount: 0,
    activeWorkerCount: 0,
    conversations: [],
    activities: [],
    artifacts,
  };
}

function localFilesResponse(
  directory: string | null,
  exists: boolean,
  files: ProjectLocalFileEntry[] = [],
): ProjectLocalFilesResponse {
  return { directory, exists, files };
}

function fileCheckbox(name: string): HTMLInputElement {
  return screen.getByRole("checkbox", { name: new RegExp(name.replace(".", "\\.")) });
}

function renderPanel(options: {
  localDirectoryPath?: string | null;
  archived?: boolean;
  artifacts?: TaskArtifactRecord[];
  onChanged?: () => Promise<void> | void;
}) {
  const detail = detailOf(options.localDirectoryPath ?? null, options.artifacts ?? []);
  return render(
    <ToastProvider>
      <FilesPanel
        detail={detail}
        archived={options.archived ?? false}
        revision={0}
        {...(options.onChanged ? { onChanged: options.onChanged } : {})}
      />
    </ToastProvider>,
  );
}

beforeEach(() => {
  delete window.agentInBox;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("测试中禁止发起真实网络请求");
    }),
  );
  vi.clearAllMocks();
  apiMocks.inbox.mockResolvedValue({ items: [] });
  apiMocks.projectLocalFiles.mockResolvedValue(localFilesResponse("D:\\资料", true, []));
  apiMocks.updateProject.mockResolvedValue(detailOf("D:\\资料"));
});

afterEach(() => {
  cleanup();
  delete window.agentInBox;
  vi.unstubAllGlobals();
});

describe("FilesPanel 本机资料与交付目录状态提示", () => {
  it("本机目录未设置时给出友好提示、不读取目录文件，并提示交付保存前需先设置目录", () => {
    renderPanel({
      localDirectoryPath: null,
      artifacts: [artifact("art-1", "结果.zip")],
    });

    expect(screen.getByText("未设置")).toBeTruthy();
    expect(screen.getByText("保存本机目录后，这里会列出其中的资料供你勾选导入。")).toBeTruthy();
    expect(screen.getByText(/纯网页模式：请填写这台运行服务的电脑上的绝对路径/)).toBeTruthy();
    expect(screen.getByText("先在上方设置并保存本机目录，即可一键保存交付文件。")).toBeTruthy();
    expect(apiMocks.projectLocalFiles).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "保存目录设置" })).toHaveProperty("disabled", true);

    // 交付文件本身仍展示列表与逐项保存入口，但未设置本机目录前按钮禁用。
    expect(screen.getByText("结果.zip")).toBeTruthy();
    expect(screen.getByRole("button", { name: "全部保存到本机目录" })).toHaveProperty(
      "disabled",
      true,
    );
    const saveButtons = screen.getAllByRole("button", { name: "保存到本机目录" });
    expect(saveButtons.length).toBeGreaterThan(0);
    for (const button of saveButtons) {
      expect(button).toHaveProperty("disabled", true);
    }
  });

  it("旧桌面壳只有 chooseDirectory 时提示可选文件夹且不显示纯网页文案，已保存目录时保存按钮可用", async () => {
    window.agentInBox = {
      dialog: { chooseDirectory: vi.fn() },
    } as unknown as NonNullable<Window["agentInBox"]>;
    apiMocks.projectLocalFiles.mockResolvedValue(
      localFilesResponse("D:\\资料", true, [localFile("资料.txt")]),
    );

    renderPanel({ localDirectoryPath: "D:\\资料", artifacts: [artifact("art-1", "结果.zip")] });

    await waitFor(() =>
      expect(
        screen.getByText("可点击「选择文件夹…」选择本机目录，或直接修改路径后点击下方保存。"),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(/纯网页模式：请填写/)).toBeNull();
    expect(screen.getByRole("button", { name: "全部保存到本机目录" })).toHaveProperty(
      "disabled",
      false,
    );
    for (const button of screen.getAllByRole("button", { name: "保存到本机目录" })) {
      expect(button).toHaveProperty("disabled", false);
    }
  });

  it("填写并保存本机目录后调用 updateProject 更新 localDirectoryPath 并触发 onChanged", async () => {
    const onChanged = vi.fn(async () => undefined);
    renderPanel({ localDirectoryPath: null, onChanged });

    fireEvent.change(screen.getByRole("textbox", { name: "本机资料与交付目录路径" }), {
      target: { value: "  D:\\新资料  " },
    });
    expect(screen.getByText("路径有改动，保存后才会生效")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存目录设置" }));

    await waitFor(() => expect(apiMocks.updateProject).toHaveBeenCalledTimes(1));
    expect(apiMocks.updateProject).toHaveBeenCalledWith("proj-1", {
      workspaceConfig: { localDirectoryPath: "D:\\新资料" },
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("本机资料与交付目录已保存")).toBeTruthy();
  });

  it("本机目录不存在（exists:false）时给出友好说明而不是报错或空列表误导", async () => {
    apiMocks.projectLocalFiles.mockResolvedValue(
      localFilesResponse("D:\\已经被移走的目录", false, []),
    );
    renderPanel({ localDirectoryPath: "D:\\已经被移走的目录" });

    const hint = await screen.findByText(/本机目录目前不存在（或已被移动）/);
    expect(hint.textContent).toContain("D:\\已经被移走的目录");
    expect(hint.textContent).toContain("保存交付文件时会自动创建");
    expect(screen.getByText("已设置")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("读取本机目录失败时展示错误与「重试」，重试后展示文件；空目录提示刷新", async () => {
    apiMocks.projectLocalFiles
      .mockRejectedValueOnce(new Error("读取本机目录超时"))
      .mockResolvedValueOnce(localFilesResponse("D:\\资料", true, []));

    renderPanel({ localDirectoryPath: "D:\\资料" });
    const alertBox = await screen.findByRole("alert");
    expect(alertBox.textContent).toContain("读取本机目录超时");

    fireEvent.click(within(alertBox).getByRole("button", { name: "重试" }));
    await screen.findByText(/本机目录中还没有可导入的普通文件/);
    expect(apiMocks.projectLocalFiles).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "刷新列表" }));
    await waitFor(() => expect(apiMocks.projectLocalFiles).toHaveBeenCalledTimes(3));
  });

  it("归档项目只显示归档说明，不渲染本机目录操作表单", () => {
    renderPanel({ localDirectoryPath: "D:\\资料", archived: true });
    expect(screen.getByText("项目已归档")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存目录设置" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "本机资料与交付目录路径" })).toBeNull();
    expect(screen.queryByRole("list", { name: "本机目录资料文件" })).toBeNull();
  });
});

describe("FilesPanel 导入本机资料到文件投递", () => {
  it("导入成功后提示尚未进入虚拟机/SSH、需在创建任务时勾选附件，并清空勾选", async () => {
    const files = [localFile("a.txt"), localFile("b.txt")];
    apiMocks.projectLocalFiles.mockResolvedValue(localFilesResponse("D:\\资料", true, files));
    apiMocks.importProjectLocalFiles.mockResolvedValue({
      imported: [inboxRecord("a.txt"), inboxRecord("b.txt")],
      failures: [],
    } satisfies ImportProjectLocalFilesResult);

    renderPanel({ localDirectoryPath: "D:\\资料" });
    await screen.findByRole("checkbox", { name: /a\.txt/ });

    fireEvent.click(screen.getByRole("checkbox", { name: /全选/ }));
    expect(fileCheckbox("a.txt").checked).toBe(true);
    expect(fileCheckbox("b.txt").checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "导入所选到文件投递（2）" }));

    await screen.findByText("现在还没有进入虚拟机/SSH 主机");
    expect(screen.getByText(/已导入 2 个文件到下方「文件投递」/)).toBeTruthy();
    expect(screen.getByText(/请在创建任务时在「附件」中勾选它们/)).toBeTruthy();
    expect(screen.getByText(/单个任务最多\s*8 个附件/)).toBeTruthy();

    expect(apiMocks.importProjectLocalFiles).toHaveBeenCalledWith("proj-1", ["a.txt", "b.txt"]);
    await waitFor(() => expect(fileCheckbox("a.txt").checked).toBe(false));
    expect(fileCheckbox("b.txt").checked).toBe(false);
    expect(screen.getByText(/共 2 个 · 已选 0 \/ 20/)).toBeTruthy();
    expect(await screen.findByText("已导入 2 个文件到文件投递")).toBeTruthy();
    // 导入成功后触发下方文件投递列表刷新。
    await waitFor(() => expect(apiMocks.inbox.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("部分失败项保持勾选以便重试，展示失败明细且再次导入只提交失败项", async () => {
    const files = [localFile("a.txt"), localFile("b.txt"), localFile("c.txt")];
    apiMocks.projectLocalFiles.mockResolvedValue(localFilesResponse("D:\\资料", true, files));
    apiMocks.importProjectLocalFiles
      .mockResolvedValueOnce({
        imported: [inboxRecord("b.txt")],
        failures: [
          { name: "a.txt", message: "文件正被占用" },
          { name: "c.txt", message: "超过单次投递大小上限" },
        ],
      })
      .mockResolvedValueOnce({
        imported: [inboxRecord("a.txt"), inboxRecord("c.txt")],
        failures: [],
      });

    renderPanel({ localDirectoryPath: "D:\\资料" });
    await screen.findByRole("checkbox", { name: /a\.txt/ });

    fireEvent.click(fileCheckbox("a.txt"));
    fireEvent.click(fileCheckbox("b.txt"));
    fireEvent.click(fileCheckbox("c.txt"));
    fireEvent.click(screen.getByRole("button", { name: "导入所选到文件投递（3）" }));

    const failureAlert = await screen.findByRole("alert");
    expect(failureAlert.textContent).toContain("2 个文件未导入（仍保持勾选，可重试）");
    expect(failureAlert.textContent).toContain("a.txt — 文件正被占用");
    expect(failureAlert.textContent).toContain("c.txt — 超过单次投递大小上限");
    expect(screen.getByText("现在还没有进入虚拟机/SSH 主机")).toBeTruthy();

    await waitFor(() => expect(fileCheckbox("b.txt").checked).toBe(false));
    expect(fileCheckbox("a.txt").checked).toBe(true);
    expect(fileCheckbox("c.txt").checked).toBe(true);

    const retryImport = screen.getByRole("button", { name: "导入所选到文件投递（2）" });
    expect(retryImport).toHaveProperty("disabled", false);
    fireEvent.click(retryImport);

    await waitFor(() => expect(apiMocks.importProjectLocalFiles).toHaveBeenCalledTimes(2));
    expect(apiMocks.importProjectLocalFiles).toHaveBeenNthCalledWith(2, "proj-1", [
      "a.txt",
      "c.txt",
    ]);
    await waitFor(() => expect(fileCheckbox("a.txt").checked).toBe(false));
    expect(fileCheckbox("c.txt").checked).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("导入请求整体抛错时展示错误且所选文件保持勾选可重试", async () => {
    apiMocks.projectLocalFiles.mockResolvedValue(
      localFilesResponse("D:\\资料", true, [localFile("a.txt")]),
    );
    apiMocks.importProjectLocalFiles
      .mockRejectedValueOnce(new Error("导入资料超时，请稍后重试"))
      .mockResolvedValueOnce({ imported: [inboxRecord("a.txt")], failures: [] });

    renderPanel({ localDirectoryPath: "D:\\资料" });
    await screen.findByRole("checkbox", { name: /a\.txt/ });
    fireEvent.click(fileCheckbox("a.txt"));
    fireEvent.click(screen.getByRole("button", { name: "导入所选到文件投递（1）" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("导入资料超时，请稍后重试"),
    );
    expect(fileCheckbox("a.txt").checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "导入所选到文件投递（1）" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(fileCheckbox("a.txt").checked).toBe(false);
  });
});
