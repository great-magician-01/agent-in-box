// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OsFamily, WorkspaceDirectoryBrowseResult } from "@agent-in-box/protocol";
import { WorkspacePathField } from "./WorkspacePathField";

const apiMocks = vi.hoisted(() => ({
  browseProjectTargetDirectories: vi.fn(),
  prepareProjectTargetDirectory: vi.fn(),
  createProjectTargetDirectory: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      browseProjectTargetDirectories: apiMocks.browseProjectTargetDirectories,
      prepareProjectTargetDirectory: apiMocks.prepareProjectTargetDirectory,
      createProjectTargetDirectory: apiMocks.createProjectTargetDirectory,
    },
  };
});

const VM_TARGET = {
  id: "vm-1",
  name: "开发虚拟机",
  targetKind: "vm",
  osFamily: "linux" as OsFamily,
};
const SSH_TARGET = {
  id: "ssh-1",
  name: "远程主机",
  targetKind: "ssh",
  osFamily: "linux" as OsFamily,
};

function browseResult(
  overrides: Partial<WorkspaceDirectoryBrowseResult> = {},
): WorkspaceDirectoryBrowseResult {
  return {
    targetId: "vm-1",
    targetKind: "vm",
    path: "/srv/work",
    parent: "/srv",
    homePath: "/home/ubuntu",
    defaultPath: "/srv/work/projects/proj-1",
    selectionRoot: "/srv/work",
    writable: true,
    canSelect: true,
    selectDisabledReason: null,
    entries: [{ name: "子目录甲", path: "/srv/work/child-a" }],
    truncated: false,
    browseSupported: true,
    message: null,
    ...overrides,
  };
}

function StatefulPath({
  initial = "",
  defaultPath = "",
  target = VM_TARGET,
  onChangeSpy,
}: {
  initial?: string;
  defaultPath?: string;
  target?: typeof VM_TARGET;
  onChangeSpy?: (value: string) => void;
}): React.JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <WorkspacePathField
      projectId="proj-1"
      target={target}
      value={value}
      defaultPath={defaultPath}
      onChange={(next) => {
        onChangeSpy?.(next);
        setValue(next);
      }}
      inputId="workspace-path-input"
    />
  );
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("测试中禁止发起真实网络请求");
    }),
  );
  vi.clearAllMocks();
  apiMocks.browseProjectTargetDirectories.mockResolvedValue(browseResult());
  apiMocks.prepareProjectTargetDirectory.mockImplementation(
    async (_projectId: string, _targetId: string, body: { path: string }) => ({
      path: body.path,
      writable: true,
      created: false,
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkspacePathField 默认与手动输入", () => {
  it("默认为自动隔离模式并展示预计目录，留空时不显示「恢复自动」", () => {
    render(<StatefulPath defaultPath="/srv/work/projects/alpha-proj-1" />);

    const input = screen.getByRole("textbox", { name: "虚拟机工作目录路径" }) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("留空自动创建按项目隔离目录");
    expect(screen.getByText("自动按项目隔离目录：")).toBeTruthy();
    expect(screen.getByText("/srv/work/projects/alpha-proj-1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "恢复自动" })).toBeNull();
  });

  it("无预计目录时给出自动隔离说明；SSH 目标使用远端目录标签；可直接手动输入", () => {
    const onChangeSpy = vi.fn();
    render(<StatefulPath target={SSH_TARGET} onChangeSpy={onChangeSpy} />);

    expect(screen.getByText(/留空将自动在目标工作区内创建本项目专属隔离目录/)).toBeTruthy();
    const input = screen.getByRole("textbox", {
      name: "远端工作目录路径",
    }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "/srv/manual/dir" } });
    expect(onChangeSpy).toHaveBeenLastCalledWith("/srv/manual/dir");
    expect(input.value).toBe("/srv/manual/dir");
    expect(screen.getByText(/自定义目录；保存时会校验路径与写权限/)).toBeTruthy();
  });

  it("「恢复自动」清空自定义路径并恢复显示隔离默认目录", () => {
    const onChangeSpy = vi.fn();
    render(
      <StatefulPath
        initial="/custom/existing-dir"
        defaultPath="/srv/work/projects/alpha-proj-1"
        onChangeSpy={onChangeSpy}
      />,
    );

    const input = screen.getByRole("textbox", { name: "虚拟机工作目录路径" }) as HTMLInputElement;
    expect(input.value).toBe("/custom/existing-dir");
    fireEvent.click(screen.getByRole("button", { name: "恢复自动" }));

    expect(onChangeSpy).toHaveBeenLastCalledWith("");
    expect(input.value).toBe("");
    expect(screen.queryByRole("button", { name: "恢复自动" })).toBeNull();
    expect(screen.getByText("/srv/work/projects/alpha-proj-1")).toBeTruthy();
  });

  it("服务端已持久化为默认隔离路径的绑定仍显示为自动隔离，不显示「恢复自动」", () => {
    render(
      <StatefulPath
        initial="/srv/work/projects/alpha-proj-1"
        defaultPath="/srv/work/projects/alpha-proj-1"
      />,
    );

    const input = screen.getByRole("textbox", { name: "虚拟机工作目录路径" }) as HTMLInputElement;
    expect(input.value).toBe("/srv/work/projects/alpha-proj-1");
    expect(screen.getByText("自动按项目隔离目录：")).toBeTruthy();
    expect(screen.queryByText(/自定义目录/)).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复自动" })).toBeNull();
  });
});

describe("WorkspacePathField 浏览选择器", () => {
  it("点「浏览…」打开选择器，进入子文件夹后回填服务端真实路径并关闭", async () => {
    const onChangeSpy = vi.fn();
    apiMocks.browseProjectTargetDirectories.mockImplementation(
      async (_projectId: string, _targetId: string, body: { path?: string }) => {
        if (body.path === "/srv/work/child-a") {
          return browseResult({ path: "/real/resolved/child-a", entries: [] });
        }
        return browseResult();
      },
    );
    apiMocks.prepareProjectTargetDirectory.mockResolvedValue({
      path: "/real/resolved/child-a",
      writable: true,
      created: false,
    });

    render(<StatefulPath onChangeSpy={onChangeSpy} />);
    fireEvent.click(screen.getByRole("button", { name: /浏览…/ }));

    const dialog = await screen.findByRole("dialog", { name: "选择工作目录 · 开发虚拟机" });
    await waitFor(() =>
      expect(
        (within(dialog).getByLabelText("要浏览或使用的目录路径") as HTMLInputElement).value,
      ).toBe("/srv/work"),
    );
    expect(apiMocks.browseProjectTargetDirectories).toHaveBeenNthCalledWith(
      1,
      "proj-1",
      "vm-1",
      {},
    );

    fireEvent.click(within(dialog).getByRole("button", { name: /子目录甲/ }));
    await waitFor(() =>
      expect(
        (within(dialog).getByLabelText("要浏览或使用的目录路径") as HTMLInputElement).value,
      ).toBe("/real/resolved/child-a"),
    );
    expect(apiMocks.browseProjectTargetDirectories).toHaveBeenNthCalledWith(2, "proj-1", "vm-1", {
      path: "/srv/work/child-a",
      includeHidden: false,
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "使用此文件夹" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.prepareProjectTargetDirectory).toHaveBeenCalledWith("proj-1", "vm-1", {
      path: "/real/resolved/child-a",
      create: true,
    });
    expect(onChangeSpy).toHaveBeenLastCalledWith("/real/resolved/child-a");
    expect(
      (screen.getByRole("textbox", { name: "虚拟机工作目录路径" }) as HTMLInputElement).value,
    ).toBe("/real/resolved/child-a");
  });

  it("选择器内可一键「使用此隔离目录」，先 prepare 再回填服务端路径", async () => {
    const onChangeSpy = vi.fn();
    apiMocks.browseProjectTargetDirectories.mockResolvedValue(
      browseResult({ defaultPath: "/srv/work/projects/server-proj-1" }),
    );
    apiMocks.prepareProjectTargetDirectory.mockResolvedValue({
      path: "/srv/work/projects/server-proj-1",
      writable: true,
      created: true,
    });
    render(<StatefulPath onChangeSpy={onChangeSpy} />);

    fireEvent.click(screen.getByRole("button", { name: /浏览…/ }));
    const dialog = await screen.findByRole("dialog", { name: "选择工作目录 · 开发虚拟机" });
    const useAuto = await within(dialog).findByRole("button", { name: "使用此隔离目录" });
    fireEvent.click(useAuto);

    await waitFor(() =>
      expect(onChangeSpy).toHaveBeenCalledWith("/srv/work/projects/server-proj-1"),
    );
    expect(apiMocks.prepareProjectTargetDirectory).toHaveBeenCalledWith("proj-1", "vm-1", {
      path: "/srv/work/projects/server-proj-1",
      create: true,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("browseSupported:false 时显示旧运行时提示、不显示文件夹列表，仍可手动输入并选择", async () => {
    const onChangeSpy = vi.fn();
    apiMocks.browseProjectTargetDirectories.mockResolvedValue(
      browseResult({
        browseSupported: false,
        canSelect: false,
        message: "Guest 运行时不支持目录浏览，请升级运行时或手动输入路径。",
      }),
    );
    apiMocks.prepareProjectTargetDirectory.mockResolvedValue({
      path: "/srv/manual/legacy-dir",
      writable: true,
      created: true,
    });

    render(<StatefulPath onChangeSpy={onChangeSpy} />);
    fireEvent.click(screen.getByRole("button", { name: /浏览…/ }));
    const dialog = await screen.findByRole("dialog", { name: "选择工作目录 · 开发虚拟机" });

    await within(dialog).findByText("旧版运行时：支持自动隔离目录与手动输入");
    expect(within(dialog).getByText(/Guest 运行时不支持目录浏览/)).toBeTruthy();
    expect(within(dialog).queryByRole("group", { name: "子文件夹列表" })).toBeNull();

    const pathInput = within(dialog).getByLabelText("要浏览或使用的目录路径") as HTMLInputElement;
    expect(pathInput.disabled).toBe(false);
    fireEvent.change(pathInput, { target: { value: " /srv/manual/legacy-dir " } });

    const useButton = within(dialog).getByRole("button", { name: "使用此文件夹" });
    expect(useButton).toHaveProperty("disabled", false);
    fireEvent.click(useButton);

    await waitFor(() => expect(onChangeSpy).toHaveBeenCalledWith("/srv/manual/legacy-dir"));
    expect(apiMocks.prepareProjectTargetDirectory).toHaveBeenCalledWith("proj-1", "vm-1", {
      path: "/srv/manual/legacy-dir",
      create: true,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("回填前必须 prepare 成功：失败时保留弹窗和原路径、显示错误且可重试", async () => {
    const onChangeSpy = vi.fn();
    apiMocks.prepareProjectTargetDirectory
      .mockRejectedValueOnce(new Error("目录不存在且无法创建"))
      .mockResolvedValueOnce({ path: "/srv/work/manual", writable: true, created: true });
    render(<StatefulPath initial="/srv/original" onChangeSpy={onChangeSpy} />);

    fireEvent.click(screen.getByRole("button", { name: /浏览…/ }));
    const dialog = await screen.findByRole("dialog", { name: "选择工作目录 · 开发虚拟机" });
    const pathInput = (await within(dialog).findByLabelText(
      "要浏览或使用的目录路径",
    )) as HTMLInputElement;
    await waitFor(() => expect(pathInput.value).toBe("/srv/work"));
    fireEvent.change(pathInput, { target: { value: " /srv/work/manual " } });

    fireEvent.click(within(dialog).getByRole("button", { name: "使用此文件夹" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toBe("目录不存在且无法创建"),
    );
    expect(apiMocks.prepareProjectTargetDirectory).toHaveBeenNthCalledWith(1, "proj-1", "vm-1", {
      path: "/srv/work/manual",
      create: true,
    });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("textbox", { name: "虚拟机工作目录路径" }) as HTMLInputElement).value,
    ).toBe("/srv/original");

    fireEvent.click(within(dialog).getByRole("button", { name: "使用此文件夹" }));
    await waitFor(() => expect(onChangeSpy).toHaveBeenCalledWith("/srv/work/manual"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("支持在浏览选择器内新建文件夹并进入新目录", async () => {
    apiMocks.createProjectTargetDirectory.mockResolvedValue({
      path: "/srv/work/new-folder",
      created: true,
      writable: true,
    });
    apiMocks.browseProjectTargetDirectories.mockImplementation(
      async (_p: string, _t: string, body: { path?: string }) =>
        browseResult({
          path: body.path ?? "/srv/work",
          entries: body.path ? [] : [{ name: "子目录甲", path: "/srv/work/child-a" }],
        }),
    );

    render(<StatefulPath />);
    fireEvent.click(screen.getByRole("button", { name: /浏览…/ }));
    const dialog = await screen.findByRole("dialog", { name: "选择工作目录 · 开发虚拟机" });
    const nameInput = (await within(dialog).findByLabelText("新文件夹名称")) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "new-folder" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /新建文件夹/ }));

    await waitFor(() =>
      expect(within(dialog).getByRole("status").textContent).toContain("已新建并进入该文件夹"),
    );
    expect(apiMocks.createProjectTargetDirectory).toHaveBeenCalledWith("proj-1", "vm-1", {
      parentPath: "/srv/work",
      name: "new-folder",
    });
    expect(
      (within(dialog).getByLabelText("要浏览或使用的目录路径") as HTMLInputElement).value,
    ).toBe("/srv/work/new-folder");
  });

  it("浏览读取失败时展示错误与「重试读取」，重试后恢复列表", async () => {
    apiMocks.browseProjectTargetDirectories
      .mockRejectedValueOnce(new Error("虚拟机未连接"))
      .mockResolvedValueOnce(browseResult());

    render(<StatefulPath />);
    fireEvent.click(screen.getByRole("button", { name: /浏览…/ }));
    const dialog = await screen.findByRole("dialog", { name: "选择工作目录 · 开发虚拟机" });

    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain("虚拟机未连接"),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "重试读取" }));

    await waitFor(() => expect(within(dialog).queryByRole("alert")).toBeNull());
    expect(within(dialog).getByRole("group", { name: "子文件夹列表" })).toBeTruthy();
  });
});
