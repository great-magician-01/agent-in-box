// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  projects: vi.fn(),
  workers: vi.fn(),
  activeRoster: vi.fn(),
  project: vi.fn(),
  subscriber: null as (() => void) | null,
  subscriberTopics: null as readonly string[] | null,
}));

vi.mock("./api", () => ({
  api: {
    projects: mocks.projects,
    workers: mocks.workers,
    activeRoster: mocks.activeRoster,
    project: mocks.project,
  },
  subscribeTaskEvents: (
    callback: () => void,
    _onState?: unknown,
    options?: { topics?: readonly string[] },
  ) => {
    mocks.subscriber = callback;
    mocks.subscriberTopics = options?.topics ?? null;
    return () => {
      mocks.subscriber = null;
    };
  },
}));

import { WorkspaceSidebar } from "./WorkspaceSidebar";

const projectView = {
  project: { id: "p1", name: "测试项目", archivedAt: null },
  bindings: [],
};

function workerView(id: string, conversationId: string, status: string) {
  return {
    worker: {
      id,
      projectId: "p1",
      vmId: "vm-1",
      conversationId,
      status,
      archivedAt: null,
    },
  };
}

function sidebarElement(overrides: { visible?: boolean } = {}) {
  return (
    <WorkspaceSidebar
      view="session"
      selectedWorkerId={null}
      revision={0}
      modal={false}
      visible={overrides.visible ?? true}
      unreadCount={0}
      version={null}
      canLock={false}
      lockBusy={false}
      onSelectView={() => undefined}
      onSelectProject={() => undefined}
      onSelectWorker={() => undefined}
      onSelectRouter={() => undefined}
      onCollapse={() => undefined}
      onLock={() => undefined}
    />
  );
}

beforeEach(() => {
  mocks.projects.mockResolvedValue([projectView]);
  mocks.workers.mockResolvedValue([
    workerView("w-7f3a9", "conv-1", "running"),
    workerView("w-2b8c1", "conv-2", "failed"),
  ]);
  mocks.project.mockResolvedValue({
    project: { id: "p1", name: "测试项目" },
    conversations: [
      { id: "conv-1", title: "修复登录" },
      { id: "conv-2", title: "" },
    ],
  });
  mocks.activeRoster.mockResolvedValue({
    workers: [
      { workerId: "w-7f3a9", pendingApprovals: 2, pendingInputs: 1 },
      { workerId: "w-2b8c1", pendingApprovals: 0, pendingInputs: 3 },
    ],
    snapshotAt: "",
  });
  mocks.subscriber = null;
  mocks.subscriberTopics = null;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("WorkspaceSidebar worker labels and pending badges", () => {
  it("labels session rows with the conversation title plus muted short id and pending badges", async () => {
    render(sidebarElement());

    const firstRow = await screen.findByRole("button", { name: /修复登录/ });
    expect(firstRow.getAttribute("title")).toBe("修复登录 · w7f3a");
    expect(within(firstRow).getByText("修复登录")).toBeTruthy();
    expect(within(firstRow).getByText("w7f3a")).toBeTruthy();
    expect(within(firstRow).getByText("执行中")).toBeTruthy();
    expect(within(firstRow).getByText("待审批 2")).toBeTruthy();
    expect(within(firstRow).getByText("待处理 1")).toBeTruthy();

    const secondRow = screen.getByRole("button", { name: /w2b8c/ });
    expect(within(secondRow).getByText("新会话")).toBeTruthy();
    expect(within(secondRow).getByText("w2b8c")).toBeTruthy();
    expect(within(secondRow).getByText("异常")).toBeTruthy();
    expect(within(secondRow).getByText("待处理 3")).toBeTruthy();
    expect(within(secondRow).queryByText(/待审批/)).toBeNull();
    expect(mocks.activeRoster).toHaveBeenCalledTimes(1);
  });

  it("does not fetch the roster while hidden and catches up when shown", async () => {
    const view = render(sidebarElement({ visible: false }));
    await waitFor(() => expect(mocks.projects).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.workers).toHaveBeenCalledTimes(1);
    expect(mocks.activeRoster).not.toHaveBeenCalled();

    // Invalidations while hidden keep skipping the roster call.
    await act(async () => {
      mocks.subscriber?.();
    });
    await waitFor(() => expect(mocks.projects).toHaveBeenCalledTimes(2));
    expect(mocks.activeRoster).not.toHaveBeenCalled();

    view.rerender(sidebarElement({ visible: true }));
    await waitFor(() => expect(mocks.activeRoster).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("待审批 2")).toBeTruthy();
  });

  it("refetches the roster on task-family invalidations, coalesced like the project load", async () => {
    render(sidebarElement());
    await waitFor(() => expect(screen.getByText("待审批 2")).toBeTruthy());
    expect(mocks.activeRoster).toHaveBeenCalledTimes(1);
    expect(mocks.subscriberTopics).toEqual(["task", "project", "worker"]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.projects.mockImplementationOnce(async () => {
      await gate;
      return [projectView];
    });
    await act(async () => {
      mocks.subscriber?.();
      mocks.subscriber?.();
      mocks.subscriber?.();
    });
    await waitFor(() => expect(mocks.projects).toHaveBeenCalledTimes(2));
    expect(mocks.activeRoster).toHaveBeenCalledTimes(2);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(mocks.projects).toHaveBeenCalledTimes(3));
    expect(mocks.activeRoster).toHaveBeenCalledTimes(3);
  });
});
