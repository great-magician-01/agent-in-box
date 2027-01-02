// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDetail,
  ProjectView,
  TaskBoardItem,
  TaskBoardSnapshot,
  WorkerView,
} from "@agent-in-box/protocol";

const state = vi.hoisted(() => ({
  workersCalls: 0,
  workerIdsRequested: [] as string[],
  projectUpdatedAt: "2026-01-01T00:00:00.000Z",
  listeners: new Set<() => void>(),
}));

vi.mock("./api", () => ({
  api: {
    projects: async () => [projectView(state.projectUpdatedAt)],
    project: async (id: string) => projectDetail(id),
    projectPolicy: async () => ({
      source: "default",
      policy: {
        maxSteps: 80,
        maxDurationMs: 900_000,
        approvalActionTypes: [],
        network: { allowedHosts: [] },
        fileExchange: { allowedRoots: [] },
      },
    }),
    taskBoard: async () => taskBoardSnapshot(),
    taskDetail: async () => ({
      task: taskItem(),
      dependencies: [],
      events: [],
      artifacts: [],
      eventsTruncated: false,
      eventsNextOffset: null,
    }),
    workers: async () => {
      state.workersCalls += 1;
      return workerList();
    },
    modelConfiguration: async () => ({ providers: [], selection: {} }),
    workerMessages: async (workerId: string) => {
      state.workerIdsRequested.push(workerId);
      if (workerId === "w-target") {
        return [
          {
            id: "msg-target",
            role: "assistant",
            mode: "prompt",
            content: "目标会话的聊天内容",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
        ];
      }
      return [
        {
          id: "msg-other",
          role: "assistant",
          mode: "prompt",
          content: "其他会话的聊天内容",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ];
    },
  },
  subscribeTaskEvents: (callback: () => void) => {
    state.listeners.add(callback);
    return () => {
      state.listeners.delete(callback);
    };
  },
}));

import { WorkManager } from "./WorkManager";

function projectRecord(updatedAt: string) {
  return {
    id: "p1",
    name: "示例项目",
    description: "",
    defaultVmBindingId: "b1",
    workspaceConfig: { defaultGuestWorkspacePath: "/workspace" },
    agentConfig: { mcpEnabled: false },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
    archivedAt: null,
  };
}

function vmRecord() {
  return {
    id: "vm-1",
    name: "测试虚拟机",
    powerState: "running",
    osFamily: "linux",
  };
}

function projectView(updatedAt: string): ProjectView {
  return {
    project: projectRecord(updatedAt),
    bindings: [
      {
        binding: {
          id: "b1",
          projectId: "p1",
          vmId: "vm-1",
          guestWorkspacePath: "/workspace",
          isPrimary: true,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        vm: vmRecord(),
        sharedProjects: [],
        sharedActiveTaskCount: 0,
        activeWorkers: [],
        queueDepth: 0,
      },
    ],
    conversationCount: 2,
    activeTaskCount: 1,
    activeWorkerCount: 2,
  } as unknown as ProjectView;
}

function projectDetail(id: string): ProjectDetail {
  return {
    ...projectView(state.projectUpdatedAt),
    project: { ...projectRecord(state.projectUpdatedAt), id },
    conversations: [
      {
        id: "conv-other",
        kind: "worker",
        projectId: id,
        title: "其他会话",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastMessageAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "conv-1",
        kind: "worker",
        projectId: id,
        title: "来源会话",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastMessageAt: "2026-01-02T00:00:00.000Z",
      },
    ],
    activities: [],
    artifacts: [],
  } as unknown as ProjectDetail;
}

function workerView(id: string, conversationId: string, createdAt: string): WorkerView {
  return {
    worker: {
      id,
      projectId: "p1",
      vmId: "vm-1",
      conversationId,
      status: "idle",
      createdAt,
      providerId: null,
      modelId: null,
      agentSessionRef: null,
      archivedAt: null,
      lastErrorMessage: null,
      engineVersion: "1.0.0",
    },
    runtime: { connected: true, restoreMode: null },
  } as unknown as WorkerView;
}

function workerList(): WorkerView[] {
  // w-other comes first so a plain default selection would land on it.
  return [
    workerView("w-other", "conv-other", "2026-01-01T00:00:00.000Z"),
    workerView("w-target", "conv-1", "2026-01-02T00:00:00.000Z"),
  ];
}

function taskItem(): TaskBoardItem {
  return {
    id: "t1",
    projectId: "p1",
    vmId: "vm-1",
    originConversationId: "conv-1",
    assignedWorkerId: "w-other",
    objective: "整理资料",
    status: "running",
    priority: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    latestSummary: null,
    result: null,
    errorCode: null,
    errorMessage: null,
    dependencyIds: [],
    queuePosition: null,
    vmPowerState: "running",
    vmOsFamily: "linux",
  } as unknown as TaskBoardItem;
}

function taskBoardSnapshot(): TaskBoardSnapshot {
  return {
    tasks: [taskItem()],
    projects: [projectRecord(state.projectUpdatedAt)],
    vms: [vmRecord()],
    workers: [],
    snapshotAt: "2026-01-02T00:00:00.000Z",
    eventCursor: 1,
  } as unknown as TaskBoardSnapshot;
}

function renderProjectPage() {
  return render(
    <WorkManager
      view="projects"
      onTaskSelected={() => undefined}
      onProjectSelected={() => undefined}
    />,
  );
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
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
  state.workersCalls = 0;
  state.workerIdsRequested = [];
  state.projectUpdatedAt = "2026-01-01T00:00:00.000Z";
  state.listeners.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("project Worker list sharing", () => {
  it(
    "fetches the Worker list once per refresh and shares it with WorkerPanel",
    // Renders the project page, its session rows and WorkerPanel; under the
    // full suite's parallel workers it needs more than the default 5 s.
    { timeout: 15_000 },
    async () => {
      const view = renderProjectPage();
      await screen.findByRole("tab", { name: /概览/ });
      // Overview tab does not mount WorkerPanel and needs no Worker roster request.
      expect(state.workersCalls).toBe(0);

      fireEvent.click(screen.getByRole("tab", { name: /会话/ }));
      // Both the session rows ("打开对话") and WorkerPanel consume the one list.
      const openButtons = await screen.findAllByRole("button", { name: "打开对话" });
      expect(openButtons).toHaveLength(2);
      await waitFor(() => expect(state.workersCalls).toBe(1));
      await waitFor(() => expect(state.workerIdsRequested).toContain("w-other"));

      // A project change invalidates revision: exactly one more roster request.
      state.projectUpdatedAt = "2026-01-03T00:00:00.000Z";
      await act(async () => {
        for (const listener of [...state.listeners]) listener();
      });
      await waitFor(() => expect(state.workersCalls).toBe(2));
      // Give any accidental secondary effect a chance to fire before asserting.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(state.workersCalls).toBe(2);
      view.unmount();
    },
  );
});

describe("TaskBoard 打开项目会话", () => {
  function Harness(): React.JSX.Element {
    const [view, setView] = useState<"tasks" | "projects">("tasks");
    const [projectId, setProjectId] = useState<string | null>(null);
    return (
      <WorkManager
        view={view}
        focusTaskId="t1"
        {...(projectId ? { focusProjectId: projectId } : {})}
        onTaskSelected={() => undefined}
        onProjectSelected={(nextProjectId) => {
          setProjectId(nextProjectId);
          setView("projects");
        }}
      />
    );
  }

  it("opens the task's origin conversation chat directly instead of its row", async () => {
    render(<Harness />);
    const openButton = await screen.findByRole("button", { name: "打开项目会话" });
    fireEvent.click(openButton);

    // Lands straight in the target conversation's chat in WorkerPanel.
    await screen.findByText("目标会话的聊天内容");
    const targetCard = screen.getByRole("button", { name: "来源会话 · wtarg" });
    expect(targetCard.getAttribute("aria-pressed")).toBe("true");
    expect(targetCard.getAttribute("title")).toBe("来源会话 · wtarg");
    expect(screen.getAllByText("来源会话").length).toBeGreaterThan(0);
    // Selecting the chat reuses the already-fetched roster (one fetch total).
    expect(state.workersCalls).toBe(1);
  });
});
