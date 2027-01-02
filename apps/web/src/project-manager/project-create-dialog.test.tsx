// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopBridge,
  ProjectCreateRequest,
  ProjectDetail,
  ProjectUpdateRequest,
  ProjectView,
} from "@agent-in-box/protocol";
import { ToastProvider } from "../ui";

const apiMocks = vi.hoisted(() => ({
  createProject: vi.fn(),
  updateProject: vi.fn(),
  vms: vi.fn(),
  projectPolicy: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      createProject: apiMocks.createProject,
      updateProject: apiMocks.updateProject,
      vms: apiMocks.vms,
      projectPolicy: apiMocks.projectPolicy,
    },
  };
});

import { ProjectManager } from "../ProjectManager";

type ManagerProps = ComponentProps<typeof ProjectManager>;

function projectDetail(
  id: string,
  name: string,
  options: { localDirectoryPath?: string | null; defaultGuestWorkspacePath?: string } = {},
): ProjectDetail {
  const workspaceConfig: ProjectDetail["project"]["workspaceConfig"] = {
    localDirectoryPath: options.localDirectoryPath ?? null,
    ...(options.defaultGuestWorkspacePath
      ? { defaultGuestWorkspacePath: options.defaultGuestWorkspacePath }
      : {}),
  };
  return {
    project: {
      id,
      name,
      description: "已有说明",
      defaultVmBindingId: null,
      workspaceConfig,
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
    artifacts: [],
  };
}

function projectViewOf(detail: ProjectDetail): ProjectView {
  return {
    project: detail.project,
    bindings: [],
    conversationCount: 0,
    activeTaskCount: 0,
    activeWorkerCount: 0,
  };
}

function renderManager(overrides: Partial<ManagerProps> = {}): ReturnType<typeof render> {
  const props: ManagerProps = {
    projects: [],
    vms: [],
    tasks: [],
    detail: null,
    selectedProjectId: null,
    selectedTab: "overview",
    loading: false,
    updating: false,
    error: null,
    revision: 0,
    onSelect: vi.fn(),
    onSelectTab: vi.fn(),
    onChanged: vi.fn(async () => undefined),
    onRetry: vi.fn(),
    onOpenTask: vi.fn(),
    onWorkerFocusApplied: vi.fn(),
    ...overrides,
  };
  return render(
    <ToastProvider>
      <ProjectManager {...props} />
    </ToastProvider>,
  );
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  delete window.agentInBox;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("测试中禁止发起真实网络请求");
    }),
  );
  vi.clearAllMocks();
  apiMocks.vms.mockResolvedValue({
    items: [],
    supervisor: { available: true, message: null },
  });
  apiMocks.projectPolicy.mockResolvedValue({
    source: "default",
    policy: {
      maxSteps: 80,
      maxDurationMs: 900_000,
      approvalActionTypes: [],
      network: { allowedHosts: [] },
      fileExchange: { allowedRoots: [] },
    },
  });
});

afterEach(() => {
  cleanup();
  delete window.agentInBox;
  vi.unstubAllGlobals();
});

describe("新建项目弹窗与创建提交", () => {
  it(
    "不再展示「默认 Guest 工作目录」输入，改为「本机资料与交付目录」和自动隔离说明",
    { timeout: 15_000 },
    async () => {
      renderManager();

      fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
      const dialog = await screen.findByRole("dialog", { name: "新建项目" });

      expect(within(dialog).getByText("执行目录会自动按项目隔离")).toBeTruthy();
      expect(within(dialog).getByText("本机资料与交付目录（可选）")).toBeTruthy();
      expect(within(dialog).queryByText(/默认 Guest 工作目录/)).toBeNull();
      expect(within(dialog).queryByLabelText(/Guest 工作目录/)).toBeNull();
      expect(within(dialog).getByRole("textbox", { name: "本机资料与交付目录路径" })).toBeTruthy();
    },
  );

  it(
    "本机目录留空也能创建：提交不带 workspaceConfig / defaultGuestWorkspacePath，成功后关闭并选中项目",
    { timeout: 15_000 },
    async () => {
      const created = projectDetail("proj-new-1", "全新项目");
      apiMocks.createProject.mockResolvedValue(created);
      const onSelect = vi.fn();
      const onSelectTab = vi.fn();
      const onChanged = vi.fn(async () => undefined);

      renderManager({ onSelect, onSelectTab, onChanged });

      fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
      const dialog = await screen.findByRole("dialog", { name: "新建项目" });
      fireEvent.change(within(dialog).getByLabelText("项目名称"), {
        target: { value: "全新项目" },
      });
      fireEvent.submit(dialog);

      await waitFor(() => expect(apiMocks.createProject).toHaveBeenCalledTimes(1));
      const body = apiMocks.createProject.mock.calls[0]?.[0] as ProjectCreateRequest;
      expect(body).toEqual({ name: "全新项目", description: "" });
      expect(body).not.toHaveProperty("defaultGuestWorkspacePath");
      expect(body.workspaceConfig).toBeUndefined();

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建项目" })).toBeNull());
      expect(onChanged).toHaveBeenCalled();
      expect(onSelectTab).toHaveBeenCalledWith("overview");
      expect(onSelect).toHaveBeenCalledWith("proj-new-1");
      expect(await screen.findByText("项目已创建")).toBeTruthy();
    },
  );

  it(
    "填写本机目录时以 workspaceConfig.localDirectoryPath 提交且不传 defaultGuestWorkspacePath",
    { timeout: 15_000 },
    async () => {
      apiMocks.createProject.mockResolvedValue(projectDetail("proj-new-2", "资料项目"));
      renderManager();

      fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
      const dialog = await screen.findByRole("dialog", { name: "新建项目" });
      fireEvent.change(within(dialog).getByLabelText("项目名称"), {
        target: { value: "资料项目" },
      });
      fireEvent.change(within(dialog).getByLabelText("项目说明（可选）"), {
        target: { value: "整理本机资料" },
      });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "本机资料与交付目录路径" }), {
        target: { value: "  D:\\资料\\项目A  " },
      });
      fireEvent.submit(dialog);

      await waitFor(() => expect(apiMocks.createProject).toHaveBeenCalledTimes(1));
      const body = apiMocks.createProject.mock.calls[0]?.[0] as ProjectCreateRequest;
      expect(body).toEqual({
        name: "资料项目",
        description: "整理本机资料",
        workspaceConfig: { localDirectoryPath: "D:\\资料\\项目A" },
      });
      expect(body.workspaceConfig).not.toHaveProperty("defaultGuestWorkspacePath");
    },
  );

  it(
    "Electron 下新建弹窗内可用原生「选择文件夹…」回填本机目录后创建",
    { timeout: 15_000 },
    async () => {
      const chooseProjectDirectory = vi.fn(async () => "/Users/me/桌面资料");
      window.agentInBox = {
        dialog: { chooseProjectDirectory, chooseDirectory: vi.fn() },
      } as unknown as DesktopBridge;
      apiMocks.createProject.mockResolvedValue(projectDetail("proj-new-3", "桌面项目"));
      renderManager();

      fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
      const dialog = await screen.findByRole("dialog", { name: "新建项目" });
      fireEvent.change(within(dialog).getByLabelText("项目名称"), {
        target: { value: "桌面项目" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: /选择文件夹/ }));

      const pathInput = within(dialog).getByRole("textbox", {
        name: "本机资料与交付目录路径",
      }) as HTMLInputElement;
      await waitFor(() => expect(pathInput.value).toBe("/Users/me/桌面资料"));
      fireEvent.submit(dialog);

      await waitFor(() => expect(apiMocks.createProject).toHaveBeenCalledTimes(1));
      expect(apiMocks.createProject.mock.calls[0]?.[0]).toEqual({
        name: "桌面项目",
        description: "",
        workspaceConfig: { localDirectoryPath: "/Users/me/桌面资料" },
      });
    },
  );

  it("创建失败时在弹窗内显示错误、保留弹窗且不调用 onSelect", { timeout: 15_000 }, async () => {
    apiMocks.createProject.mockRejectedValue(new Error("项目名称已存在"));
    const onSelect = vi.fn();
    renderManager({ onSelect });

    fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
    const dialog = await screen.findByRole("dialog", { name: "新建项目" });
    fireEvent.change(within(dialog).getByLabelText("项目名称"), {
      target: { value: "重名项目" },
    });
    fireEvent.submit(dialog);

    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toBe("项目名称已存在"),
    );
    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it(
    "编辑项目弹窗可修改或清空本机目录，提交不带 defaultGuestWorkspacePath",
    { timeout: 15_000 },
    async () => {
      const detail = projectDetail("proj-edit-1", "已有项目", {
        localDirectoryPath: "D:\\旧目录",
        defaultGuestWorkspacePath: "/legacy/workspace",
      });
      apiMocks.updateProject.mockResolvedValue(detail);
      renderManager({
        projects: [projectViewOf(detail)],
        detail,
        selectedProjectId: detail.project.id,
      });

      fireEvent.click(screen.getByRole("button", { name: "项目操作" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /编辑名称与说明/ }));
      const dialog = await screen.findByRole("dialog", { name: "编辑项目" });
      const input = within(dialog).getByRole("textbox", {
        name: "本机资料与交付目录路径",
      }) as HTMLInputElement;
      expect(input.value).toBe("D:\\旧目录");

      fireEvent.change(input, { target: { value: "   " } });
      fireEvent.submit(dialog);

      await waitFor(() => expect(apiMocks.updateProject).toHaveBeenCalledTimes(1));
      const [id, body] = apiMocks.updateProject.mock.calls[0] as [string, ProjectUpdateRequest];
      expect(id).toBe("proj-edit-1");
      expect(body).toMatchObject({
        workspaceConfig: { localDirectoryPath: null },
      });
      expect(body.workspaceConfig).not.toHaveProperty("defaultGuestWorkspacePath");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑项目" })).toBeNull());
    },
  );
});
