// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, ProjectDetail } from "@agent-in-box/protocol";
import { LocalDirectoryField } from "./LocalDirectoryField";
import { OverviewPanel } from "./OverviewPanel";
import {
  openLocalProjectDirectory,
  pickLocalDirectory,
  supportsLocalDirectoryOpen,
  supportsLocalDirectoryPicker,
} from "./localDirectoryBridge";

function setDesktopDialog(dialog?: Partial<DesktopBridge["dialog"]>): void {
  if (!dialog) {
    window.agentInBox = { dialog: {} } as unknown as DesktopBridge;
    return;
  }
  window.agentInBox = {
    dialog: {
      chooseDirectory: vi.fn(async () => null),
      ...dialog,
    },
  } as unknown as DesktopBridge;
}

function StatefulField({
  initial = "",
  onChangeSpy,
  showOpen = true,
}: {
  initial?: string;
  onChangeSpy?: (value: string) => void;
  showOpen?: boolean;
}): React.JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <LocalDirectoryField
      value={value}
      onChange={(next) => {
        onChangeSpy?.(next);
        setValue(next);
      }}
      showOpen={showOpen}
    />
  );
}

function localInput(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "本机资料与交付目录路径" });
}

function projectDetail(localDirectoryPath: string | null): ProjectDetail {
  return {
    project: {
      id: "proj-1",
      name: "示例项目",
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
    artifacts: [],
  };
}

beforeEach(() => {
  delete window.agentInBox;
});

afterEach(() => {
  cleanup();
  delete window.agentInBox;
  vi.restoreAllMocks();
});

describe("localDirectoryBridge", () => {
  it("优先使用新版 chooseProjectDirectory，不带参数调用且不回退旧接口", async () => {
    const chooseProjectDirectory = vi.fn(async () => "D:\\资料\\甲项目");
    const chooseDirectory = vi.fn(async () => "D:\\不应使用");
    setDesktopDialog({ chooseProjectDirectory, chooseDirectory });

    expect(supportsLocalDirectoryPicker()).toBe(true);
    expect(await pickLocalDirectory("自定义标题")).toBe("D:\\资料\\甲项目");
    expect(chooseProjectDirectory).toHaveBeenCalledWith();
    expect(chooseDirectory).not.toHaveBeenCalled();
  });

  it("旧桌面壳只有 chooseDirectory 时回退调用并传入默认或自定义标题", async () => {
    const chooseDirectory = vi.fn(async (input?: { title?: string; defaultPath?: string }) =>
      input?.title ? `D:\\${input.title}` : "D:\\默认",
    );
    setDesktopDialog({ chooseDirectory });

    expect(supportsLocalDirectoryPicker()).toBe(true);
    expect(await pickLocalDirectory()).toBe("D:\\选择项目资料与交付文件夹");
    expect(await pickLocalDirectory("自定义选择")).toBe("D:\\自定义选择");
    expect(chooseDirectory).toHaveBeenNthCalledWith(1, {
      title: "选择项目资料与交付文件夹",
    });
    expect(chooseDirectory).toHaveBeenNthCalledWith(2, { title: "自定义选择" });
  });

  it("无桌面桥或 dialog 无选择方法时不支持原生选择并返回 null", async () => {
    expect(supportsLocalDirectoryPicker()).toBe(false);
    expect(await pickLocalDirectory()).toBeNull();

    setDesktopDialog();
    expect(supportsLocalDirectoryPicker()).toBe(false);
    expect(supportsLocalDirectoryOpen()).toBe(false);
    expect(await pickLocalDirectory()).toBeNull();
  });

  it("openLocalProjectDirectory 去除首尾空白后调用桌面打开接口", async () => {
    const openProjectDirectory = vi.fn(async () => undefined);
    setDesktopDialog({ openProjectDirectory });

    expect(supportsLocalDirectoryOpen()).toBe(true);
    await openLocalProjectDirectory("  D:\\交付目录  ");
    expect(openProjectDirectory).toHaveBeenCalledWith("D:\\交付目录");
  });

  it("路径为空时不调用桌面接口直接报错；纯网页环境给出中文降级说明错误", async () => {
    const openProjectDirectory = vi.fn(async () => undefined);
    setDesktopDialog({ openProjectDirectory });
    await expect(openLocalProjectDirectory("   ")).rejects.toThrow("请先设置本机目录路径再打开");
    expect(openProjectDirectory).not.toHaveBeenCalled();

    delete window.agentInBox;
    expect(supportsLocalDirectoryOpen()).toBe(false);
    await expect(openLocalProjectDirectory("D:\\交付目录")).rejects.toThrow(
      "当前环境不支持直接打开文件夹（纯网页模式请在系统文件管理器中打开该路径）",
    );
  });
});

describe("LocalDirectoryField", () => {
  it("Electron 下显示「选择文件夹…」并在选择后回填路径", async () => {
    const chooseProjectDirectory = vi.fn(async () => "D:\\项目资料\\选中目录");
    setDesktopDialog({
      chooseProjectDirectory,
      openProjectDirectory: vi.fn(async () => undefined),
    });
    const onChangeSpy = vi.fn();

    render(<StatefulField initial="D:\\原目录" onChangeSpy={onChangeSpy} />);

    const pickButton = screen.getByRole("button", { name: /选择文件夹/ });
    fireEvent.click(pickButton);

    await waitFor(() => expect(localInput().value).toBe("D:\\项目资料\\选中目录"));
    expect(chooseProjectDirectory).toHaveBeenCalledTimes(1);
    expect(onChangeSpy).toHaveBeenCalledWith("D:\\项目资料\\选中目录");
    expect(screen.getByText(/不会自动共享或挂载给虚拟机\/SSH/)).toBeTruthy();
  });

  it("用户取消选择（返回 null 或空字符串）时保持原值不变", async () => {
    const chooseProjectDirectory = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("");
    setDesktopDialog({ chooseProjectDirectory });
    const onChangeSpy = vi.fn();

    render(<StatefulField initial={"D:\\原有目录"} onChangeSpy={onChangeSpy} />);

    fireEvent.click(screen.getByRole("button", { name: /选择文件夹/ }));
    await waitFor(() => expect(chooseProjectDirectory).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /选择文件夹/ }));
    await waitFor(() => expect(chooseProjectDirectory).toHaveBeenCalledTimes(2));

    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(localInput().value).toBe("D:\\原有目录");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("选择过程中显示忙碌文案并禁用输入，选择失败时展示错误且保留原路径", async () => {
    let rejectPick: ((cause: unknown) => void) | undefined;
    const pending = new Promise<string | null>((_resolve, reject) => {
      rejectPick = reject;
    });
    setDesktopDialog({ chooseProjectDirectory: vi.fn(() => pending) });
    render(<StatefulField initial={"D:\\保留我"} />);

    fireEvent.click(screen.getByRole("button", { name: /选择文件夹/ }));
    expect(screen.getByRole("button", { name: "正在选择…" })).toHaveProperty("disabled", true);
    expect(localInput().disabled).toBe(true);

    rejectPick?.(new Error("系统选择器不可用"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("系统选择器不可用"));
    expect(localInput().value).toBe("D:\\保留我");
    expect(localInput().disabled).toBe(false);
  });

  it("旧桌面壳只有 chooseDirectory 时也显示「选择文件夹…」并回填", async () => {
    const chooseDirectory = vi.fn(async () => "/Users/me/project-files");
    setDesktopDialog({ chooseDirectory });
    render(<StatefulField initial="" />);

    fireEvent.click(screen.getByRole("button", { name: /选择文件夹/ }));
    await waitFor(() => expect(localInput().value).toBe("/Users/me/project-files"));
    expect(chooseDirectory).toHaveBeenCalledWith({
      title: "选择项目资料与交付文件夹",
    });
    // 旧壳没有 openProjectDirectory 时不显示「打开」按钮。
    expect(screen.queryByRole("button", { name: "打开" })).toBeNull();
  });

  it("纯网页模式隐藏原生选择/打开按钮、展示中文降级说明，可粘贴路径也可留空", () => {
    const onChangeSpy = vi.fn();
    render(<StatefulField initial="" onChangeSpy={onChangeSpy} />);

    expect(screen.queryByRole("button", { name: /选择文件夹/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开" })).toBeNull();
    expect(screen.getByText(/纯网页模式，无法弹出系统文件夹窗口/)).toBeTruthy();
    expect(localInput().placeholder).toContain("可选：粘贴本机绝对路径");
    expect(localInput().value).toBe("");

    fireEvent.change(localInput(), { target: { value: "/home/you/资料/项目A" } });
    expect(localInput().value).toBe("/home/you/资料/项目A");
    expect(onChangeSpy).toHaveBeenLastCalledWith("/home/you/资料/项目A");

    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(localInput().value).toBe("");
    expect(onChangeSpy).toHaveBeenLastCalledWith("");
  });

  it("「打开」按钮调用 openProjectDirectory，空路径禁用，失败显示错误且可重试", async () => {
    const openProjectDirectory = vi
      .fn()
      .mockRejectedValueOnce(new Error("文件夹不存在或已被移动"))
      .mockResolvedValueOnce(undefined);
    setDesktopDialog({
      chooseProjectDirectory: vi.fn(async () => null),
      openProjectDirectory,
    });
    const { rerender } = render(<LocalDirectoryField value="   " onChange={() => undefined} />);
    expect(screen.getByRole("button", { name: "打开" })).toHaveProperty("disabled", true);

    rerender(<LocalDirectoryField value={"  D:\\资料\\交付  "} onChange={() => undefined} />);
    const openButton = screen.getByRole("button", { name: "打开" });
    expect(openButton).toHaveProperty("disabled", false);
    fireEvent.click(openButton);

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("文件夹不存在或已被移动"),
    );
    expect(openProjectDirectory).toHaveBeenNthCalledWith(1, "D:\\资料\\交付");

    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(openProjectDirectory).toHaveBeenCalledTimes(2);
  });
});

describe("OverviewPanel 本机资料与交付目录卡片", () => {
  it("已设置本机目录时展示路径，Electron 下可点击「打开文件夹」调用系统文件管理器", async () => {
    const openProjectDirectory = vi.fn(async () => undefined);
    setDesktopDialog({ openProjectDirectory });
    const onOpenFiles = vi.fn();
    const detail = projectDetail("D:\\本机\\示例项目资料");

    render(
      <OverviewPanel
        detail={detail}
        onManageBindings={() => undefined}
        onOpenConversation={() => undefined}
        onOpenSessions={() => undefined}
        onOpenFiles={onOpenFiles}
      />,
    );

    expect(screen.getByRole("heading", { name: "本机资料与交付目录" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
    await waitFor(() =>
      expect(openProjectDirectory).toHaveBeenCalledWith("D:\\本机\\示例项目资料"),
    );

    fireEvent.click(screen.getByRole("button", { name: "资料与交付" }));
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
  });

  it("纯网页或未设置目录时隐藏「打开文件夹」，展示友好说明与按项目自动隔离工作目录", () => {
    const onOpenFiles = vi.fn();
    render(
      <OverviewPanel
        detail={projectDetail(null)}
        onManageBindings={() => undefined}
        onOpenConversation={() => undefined}
        onOpenSessions={() => undefined}
        onOpenFiles={onOpenFiles}
      />,
    );

    expect(screen.queryByRole("button", { name: "打开文件夹" })).toBeNull();
    expect(screen.getByText(/尚未设置本机资料与交付目录/)).toBeTruthy();
    expect(screen.getByText("各执行目标按项目自动隔离（见上方绑定目录）")).toBeTruthy();
    expect(screen.getByText("未设置")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "资料与交付" }));
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
  });
});
