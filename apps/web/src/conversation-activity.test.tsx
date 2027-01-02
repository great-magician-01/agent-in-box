// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapState, TurnActivityView, WorkerView } from "@agent-in-box/protocol";

const state = vi.hoisted(() => ({
  routerView: null as Record<string, unknown> | null,
  routerMessages: [] as Array<Record<string, unknown>>,
  routerToolCalls: [] as Array<Record<string, unknown>>,
  providers: [
    {
      id: "provider-1",
      name: "Provider",
      enabled: true,
      models: [{ id: "model-1", name: "Model" }],
    },
  ] as Array<Record<string, unknown>>,
  sendOk: true,
  routerCalls: 0,
  workerCalls: 0,
  lastInvalidate: null as null | (() => void),
  lastStateChange: null as null | ((next: string) => void),
  workerStatus: "idle" as string,
  workerActivity: null as TurnActivityView | null,
  workerMessages: [] as Array<Record<string, unknown>>,
  bootstrapState: { status: "running", stage: "checking_host" } as Record<string, unknown>,
}));

function routerView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: "conversation-1",
    status: "idle",
    providerId: "provider-1",
    modelId: "model-1",
    selectedProviderId: "provider-1",
    selectedModelId: "model-1",
    selectionLockedByEnv: false,
    engineVersion: null,
    sessionVersion: null,
    lastError: null,
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    tools: [],
    messageCount: 0,
    ...overrides,
  };
}

function workerView(id: string): WorkerView {
  return {
    worker: {
      id,
      projectId: "project-1",
      vmId: "vm-1",
      conversationId: "conv-1",
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      status: state.workerStatus,
      currentTaskId: null,
      currentExecutionAttempt: null,
      capabilitySet: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
      agentSessionRef: null,
      sessionVersion: null,
      lastHeartbeatAt: null,
      archiveSummary: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      providerId: "mock",
      modelId: "mock-model",
    },
    runtime: {
      connected: true,
      protocolVersion: "0.1.0",
      engineVersion: "1.5.1",
      sessionVersion: null,
      lastError: null,
      restoreMode: null,
      restoredAt: null,
    },
    activity: state.workerActivity,
  } as unknown as WorkerView;
}

vi.mock("./api", () => ({
  api: {
    router: async () => {
      state.routerCalls += 1;
      return state.routerView;
    },
    routerMessages: async () => state.routerMessages,
    routerToolCalls: async () => state.routerToolCalls,
    modelConfiguration: async () => ({
      providers: state.providers,
      selection: { router: { providerId: "provider-1", model: "model-1" }, worker: null },
    }),
    routerSend: vi.fn(async () => {
      if (!state.sendOk) throw new Error("发送失败了");
      return {};
    }),
    routerAbort: vi.fn(async () => state.routerView),
    startBootstrap: vi.fn(async () => state.bootstrapState),
    routerConfigure: vi.fn(async () => ({})),
    worker: vi.fn(async (id: string) => {
      state.workerCalls += 1;
      return workerView(id);
    }),
    workerMessages: async () => state.workerMessages,
    vm: async () => null,
    taskDetail: async () => null,
    taskDecisions: async () => [],
    approvals: async () => [],
    workerPrompt: vi.fn(async () => ({ taskId: "task-new" })),
    workerSteer: vi.fn(async () => ({ disposition: "queued", taskId: "task-1" })),
    workerFollowUp: vi.fn(async () => ({ disposition: "started", taskId: "task-1" })),
    workerAbort: vi.fn(async () => workerView("w-1")),
    workerResume: vi.fn(async () => ({ restoreMode: "native", notice: null })),
  },
  subscribeTaskEvents: (onInvalidate: () => void, onStateChange?: (next: string) => void) => {
    state.lastInvalidate = onInvalidate;
    state.lastStateChange = onStateChange ?? null;
    return () => {
      state.lastInvalidate = null;
      state.lastStateChange = null;
    };
  },
}));

import { api } from "./api";
import { BOOTSTRAP_STATE_EVENT } from "./bootstrapEvents";
import { clearComposerDraft, ROUTER_DRAFT_KEY } from "./composerDraft";
import { RouterPanel } from "./RouterPanel";
import { WorkerConversation } from "./WorkerConversation";

function reconnectingNotice(): HTMLElement | null {
  return screen.queryByText("实时连接中断，数据可能过期");
}

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
});

beforeEach(() => {
  state.routerView = routerView();
  state.routerMessages = [];
  state.routerToolCalls = [];
  state.sendOk = true;
  state.routerCalls = 0;
  state.workerCalls = 0;
  state.lastInvalidate = null;
  state.lastStateChange = null;
  state.workerStatus = "idle";
  state.workerActivity = null;
  state.workerMessages = [];
  state.providers = [
    {
      id: "provider-1",
      name: "Provider",
      enabled: true,
      models: [{ id: "model-1", name: "Model" }],
    },
  ];
  clearComposerDraft(ROUTER_DRAFT_KEY);
  clearComposerDraft("w-1");
  clearComposerDraft("w-2");
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RouterPanel live activity", () => {
  it("shows elapsed time, tool label and partial text, then drops it when persisted", async () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    const activity: TurnActivityView = {
      turnId: "turn-1",
      startedAt,
      lastTool: "list_projects",
      partialText: "正在整理项目清单",
      partialTextTruncated: true,
    };
    state.routerView = routerView({ status: "running", activity });
    state.routerMessages = [
      {
        id: "m-user",
        role: "user",
        content: "帮我看看有哪些项目",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    render(<RouterPanel revision={0} onChanged={() => undefined} />);

    const status = await screen.findByRole("status");
    await waitFor(() => expect(status.textContent).toMatch(/^正在执行任务 · 已用时 1:0[56]$/));
    expect(screen.getByText("正在调用工具：")).toBeTruthy();
    expect(screen.getByText("查询项目")).toBeTruthy();
    expect(screen.getByText("生成中")).toBeTruthy();
    expect(screen.getByText("…（前面内容已省略）")).toBeTruthy();
    expect(await screen.findByText("正在整理项目清单")).toBeTruthy();
    expect(status.textContent).not.toContain("正在整理项目清单");
    const elapsedTimers = setIntervalSpy.mock.calls
      .map((call, index) => ({ delay: call[1], id: setIntervalSpy.mock.results[index]?.value }))
      .filter((item) => item.delay === 1000);
    expect(elapsedTimers).toHaveLength(1);

    state.routerView = routerView({ status: "idle", activity: null });
    state.routerMessages = [
      ...state.routerMessages,
      {
        id: "m-assistant",
        role: "assistant",
        content: "一共三个项目",
        createdAt: "2026-01-01T00:00:05.000Z",
      },
    ];
    await act(async () => {
      state.lastInvalidate?.();
    });

    await waitFor(() => expect(screen.queryByText("生成中")).toBeNull());
    expect(screen.getAllByText("一共三个项目")).toHaveLength(1);
    expect(screen.queryByText("正在整理项目清单")).toBeNull();
    expect(clearIntervalSpy).toHaveBeenCalledWith(elapsedTimers[0]?.id);
  });

  it("keeps the static running line when the backend has no activity field", async () => {
    state.routerView = routerView({ status: "running" });
    state.routerMessages = [
      { id: "m-1", role: "user", content: "开始", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    const status = await screen.findByRole("status");
    expect(status.textContent).toBe("正在执行任务");
    expect(screen.queryByText(/已用时/)).toBeNull();
  });

  it("opens the abort confirmation from the visible stop button", async () => {
    state.routerView = routerView({
      status: "running",
      activity: {
        turnId: "turn-1",
        startedAt: new Date().toISOString(),
        lastTool: null,
        partialText: "",
        partialTextTruncated: false,
      },
    });
    state.routerMessages = [
      { id: "m-1", role: "user", content: "开始", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "停止" }));
    expect(await screen.findByText("停止当前执行？")).toBeTruthy();
  });
});

describe("RouterPanel drafts, suggestions and stream state", () => {
  it("keeps the draft across remounts, keeps it on failed send and clears it on success", async () => {
    const first = render(<RouterPanel revision={0} onChanged={() => undefined} />);
    const textarea = (await screen.findByLabelText("消息")) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.disabled).toBe(false));
    fireEvent.change(textarea, { target: { value: "还没写完的草稿" } });
    first.unmount();

    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    const restored = (await screen.findByLabelText("消息")) as HTMLTextAreaElement;
    expect(restored.value).toBe("还没写完的草稿");

    state.sendOk = false;
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByText("发送失败了");
    expect(restored.value).toBe("还没写完的草稿");

    state.sendOk = true;
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(restored.value).toBe(""));
    expect(screen.queryByText("发送失败了")).toBeNull();
  });

  it("offers suggestion buttons only in the ready empty state and fills the composer", async () => {
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    const suggestion = await screen.findByRole("button", { name: "整理下载目录" });
    fireEvent.click(suggestion);
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(textarea.value).toBe("帮我整理下载目录：按文件类型分类，重复文件先列出来给我确认。");
    expect(document.activeElement).toBe(textarea);
  });

  it("has no suggestion chips in the no-model welcome checklist", async () => {
    state.providers = [];
    state.routerView = routerView({ selectedProviderId: null, selectedModelId: null });
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    await screen.findByText("连接模型");
    expect(screen.queryByText("之后可以试试：")).toBeNull();
    expect(screen.queryByRole("button", { name: "整理下载目录" })).toBeNull();
  });

  it("shows the reconnect notice only after a live connection was seen", async () => {
    state.routerMessages = [
      { id: "m-1", role: "user", content: "你好", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    await screen.findByText("你好");

    await act(async () => {
      state.lastStateChange?.("reconnecting");
    });
    expect(reconnectingNotice()).toBeNull();

    await act(async () => {
      state.lastStateChange?.("live");
    });
    expect(reconnectingNotice()).toBeNull();

    await act(async () => {
      state.lastStateChange?.("reconnecting");
    });
    expect(reconnectingNotice()).not.toBeNull();
    const callsBeforeRefresh = state.routerCalls;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(state.routerCalls).toBeGreaterThan(callsBeforeRefresh));

    await act(async () => {
      state.lastStateChange?.("live");
    });
    expect(reconnectingNotice()).toBeNull();
  });

  it("announces a newly arrived assistant reply in a polite live region", async () => {
    state.routerMessages = [
      { id: "m-1", role: "user", content: "你好", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    await screen.findByText("你好");
    expect(screen.queryByText(/Router 回复了一条消息/)).toBeNull();

    state.routerMessages = [
      ...state.routerMessages,
      {
        id: "m-2",
        role: "assistant",
        content: "你好，有什么需要？",
        createdAt: "2026-01-01T00:00:05.000Z",
      },
    ];
    await act(async () => {
      state.lastInvalidate?.();
    });
    const region = await screen.findByText(/Router 回复了一条消息/);
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.className).toContain("sr-only");
  });
});

describe("WorkerConversation live activity, drafts and stream state", () => {
  it("renders live activity with a plain tool name and a conversation heading", async () => {
    state.workerStatus = "running";
    state.workerActivity = {
      turnId: "turn-w",
      startedAt: new Date(Date.now() - 5_000).toISOString(),
      lastTool: "bash",
      partialText: "正在执行脚本",
      partialTextTruncated: false,
    };
    render(<WorkerConversation workerId="w-1" revision={0} />);

    expect(await screen.findByText(/正在执行任务 · 已用时 0:0[56]/)).toBeTruthy();
    expect(screen.getByText("运行命令")).toBeTruthy();
    expect(screen.queryByText("bash")).toBeNull();
    expect(screen.getByText("生成中")).toBeTruthy();
    expect(await screen.findByText("正在执行脚本")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("新会话 · w1");

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(await screen.findByText("停止当前执行？")).toBeTruthy();
  });

  it("keeps each Worker draft when switching conversations", async () => {
    const view = render(<WorkerConversation workerId="w-1" revision={0} />);
    const first = (await screen.findByLabelText("消息")) as HTMLTextAreaElement;
    await waitFor(() => expect(first.disabled).toBe(false));
    fireEvent.change(first, { target: { value: "给 w-1 的草稿" } });

    view.rerender(<WorkerConversation workerId="w-2" revision={0} />);
    await waitFor(() => {
      const second = screen.getByLabelText("消息") as HTMLTextAreaElement;
      expect(second.value).toBe("");
      expect(second.disabled).toBe(false);
    });

    view.rerender(<WorkerConversation workerId="w-1" revision={0} />);
    await waitFor(() => {
      const restored = screen.getByLabelText("消息") as HTMLTextAreaElement;
      expect(restored.value).toBe("给 w-1 的草稿");
    });
  });

  it("shows the reconnect notice and announces new Worker replies after loading", async () => {
    render(<WorkerConversation workerId="w-1" revision={0} />);
    await screen.findByRole("heading", { level: 1 });

    await act(async () => {
      state.lastStateChange?.("reconnecting");
    });
    expect(reconnectingNotice()).toBeNull();
    await act(async () => {
      state.lastStateChange?.("live");
    });
    await act(async () => {
      state.lastStateChange?.("reconnecting");
    });
    expect(reconnectingNotice()).not.toBeNull();

    state.workerMessages = [
      {
        id: "msg-w1",
        role: "assistant",
        mode: "prompt",
        content: "Worker 好了",
        createdAt: "2026-01-02T00:00:00.000Z",
      },
    ];
    await act(async () => {
      state.lastInvalidate?.();
    });
    const region = await screen.findByText(/Worker 回复了一条消息/);
    expect(region.getAttribute("aria-live")).toBe("polite");
  });
});

describe("RouterPanel welcome checklist", () => {
  it("starts the server-side preparation from step 2 and announces the new state", async () => {
    state.routerView = routerView({ selectedProviderId: null, selectedModelId: null });
    state.providers = [];
    const announced: BootstrapState[] = [];
    const listener = (event: Event): void => {
      announced.push((event as CustomEvent<BootstrapState>).detail);
    };
    window.addEventListener(BOOTSTRAP_STATE_EVENT, listener);

    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    const prepare = await screen.findByRole("button", { name: "一键准备默认工作环境" });
    expect(screen.queryByRole("link", { name: "一键准备" })).toBeNull();
    fireEvent.click(prepare);

    await waitFor(() => expect(vi.mocked(api.startBootstrap)).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(announced).toHaveLength(1));
    expect(announced[0]?.status).toBe("running");
    window.removeEventListener(BOOTSTRAP_STATE_EVENT, listener);
  });
});
