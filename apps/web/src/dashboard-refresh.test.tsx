// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HealthResponse,
  LocalAuthSessionView,
  OnboardingState,
  RuntimeInfo,
} from "@agent-in-box/protocol";

const state = vi.hoisted(() => ({
  boardCalls: 0,
  vmCalls: 0,
  settingsCalls: 0,
  boardGate: null as Promise<void> | null,
  boardError: null as Error | null,
  vmError: null as Error | null,
  supervisorAvailable: true,
  subscribers: new Map<() => void, readonly string[] | undefined>(),
}));

const resourcePolicy = {
  hostReserveBytes: 1024,
  softMemoryBudgetBytes: 2048,
  autoStartPolicy: "when_needed" as const,
  idleSuspendEnabled: false,
  idleSuspendTimeoutMs: 600_000,
};
const security = { requireApprovalForSensitiveActions: false };
const workerLifecycle = { autoArchiveEnabled: true, idleTimeoutMs: 1_800_000 };
const retention = { chatRetentionDays: 365 };

const settingsView = {
  resourcePolicy,
  security,
  workerLifecycle,
  retention,
  dataRoot: "/data",
  dataRootSource: "default" as const,
  onboarding: {} as OnboardingState,
};

vi.mock("./api", () => ({
  ApiRequestError: class ApiRequestError extends Error {},
  subscribeTaskEvents: (
    callback: () => void,
    _onState?: unknown,
    options?: { topics?: readonly string[] },
  ) => {
    state.subscribers.set(callback, options?.topics);
    return () => state.subscribers.delete(callback);
  },
  api: {
    hostInspection: async () => ({
      checks: [],
      totalMemoryBytes: 0,
      freeMemoryBytes: 0,
    }),
    storage: async () => ({ totalBytes: 0, freeBytes: 0 }),
    settings: async () => {
      state.settingsCalls += 1;
      return settingsView;
    },
    taskBoard: async () => {
      state.boardCalls += 1;
      if (state.boardGate) await state.boardGate;
      if (state.boardError) throw state.boardError;
      return { tasks: [], projects: [], vms: [], workers: [], snapshotAt: "", eventCursor: 0 };
    },
    vms: async () => {
      state.vmCalls += 1;
      if (state.vmError) throw state.vmError;
      return { items: [], supervisor: { available: state.supervisorAvailable, message: null } };
    },
  },
}));

import { Dashboard } from "./Dashboard";

const onboarding: OnboardingState = {
  required: false,
  completedAt: null,
  dataRoot: "/data",
  dataRootSource: "default",
  restartRequired: false,
  configuredDataRoot: null,
  resourcePolicy,
  security,
  localUser: null,
  preferredModelProvider: null,
  credentialsConfigured: false,
};

const runtime = {
  platform: "win32",
  architecture: "x64",
  dataRoot: "/data",
  dataRootSource: "default",
  configPath: "",
  databasePath: "",
  storage: {
    images: "",
    downloads: "",
    vms: "",
    snapshots: "",
    artifacts: "",
    archives: "",
    inbox: "",
    backups: "",
  },
} as RuntimeInfo;

function renderDashboard(view: "overview" | "settings") {
  return render(
    <Dashboard
      view={view}
      onboarding={onboarding}
      runtime={runtime}
      health={{ status: "ok" } as unknown as HealthResponse}
      bridge={null}
      authInfo={{} as LocalAuthSessionView}
      controlPlaneState={"running" as never}
      onNavigate={() => undefined}
      onChanged={async () => undefined}
      onRestartRequired={() => undefined}
      settingsSection="general"
      onSettingsSectionChange={() => undefined}
      onProjectSelected={() => undefined}
    />,
  );
}

beforeEach(() => {
  state.boardCalls = 0;
  state.vmCalls = 0;
  state.settingsCalls = 0;
  state.boardGate = null;
  state.boardError = null;
  state.vmError = null;
  state.supervisorAvailable = true;
  state.subscribers.clear();
});

afterEach(() => {
  cleanup();
});

function fireTopic(topic: string): void {
  for (const [callback, topics] of [...state.subscribers]) {
    if (!topics || topics.includes(topic)) callback();
  }
}

describe("dashboard overview refresh", () => {
  it("refreshes only board and VM totals for task-family invalidations", async () => {
    const view = renderDashboard("overview");
    await waitFor(() => expect(state.boardCalls).toBe(1));
    expect(state.vmCalls).toBe(1);
    expect(state.settingsCalls).toBe(1);
    expect(state.subscribers.size).toBe(2);

    await act(async () => {
      fireTopic("task");
    });
    await waitFor(() => expect(state.boardCalls).toBe(2));
    expect(state.vmCalls).toBe(2);
    // Host probing, storage scans and settings were not repeated.
    expect(state.settingsCalls).toBe(1);

    await act(async () => {
      fireTopic("resource");
    });
    await waitFor(() => expect(state.settingsCalls).toBe(2));
    expect(state.boardCalls).toBe(3);
    expect(state.vmCalls).toBe(3);
    view.unmount();
  });

  it("coalesces invalidations that arrive while a refresh is in flight", async () => {
    const view = renderDashboard("overview");
    await waitFor(() => expect(state.boardCalls).toBe(1));

    let releaseBoard!: () => void;
    state.boardGate = new Promise<void>((resolve) => {
      releaseBoard = resolve;
    });
    await act(async () => {
      fireTopic("task");
      fireTopic("task");
      fireTopic("task");
    });
    await waitFor(() => expect(state.boardCalls).toBe(2));

    await act(async () => {
      releaseBoard();
    });
    state.boardGate = null;
    await waitFor(() => expect(state.boardCalls).toBe(3));
    expect(state.vmCalls).toBe(3);
    view.unmount();
  });

  it("does not fetch board or VMs on the settings view", async () => {
    const view = renderDashboard("overview");
    await waitFor(() => expect(state.boardCalls).toBe(1));

    view.rerender(
      <Dashboard
        view="settings"
        onboarding={onboarding}
        runtime={runtime}
        health={{ status: "ok" } as unknown as HealthResponse}
        bridge={null}
        authInfo={{} as LocalAuthSessionView}
        controlPlaneState={"running" as never}
        onNavigate={() => undefined}
        onChanged={async () => undefined}
        onRestartRequired={() => undefined}
        settingsSection="general"
        onSettingsSectionChange={() => undefined}
        onProjectSelected={() => undefined}
      />,
    );

    await waitFor(() => expect(state.subscribers.size).toBe(0));
    const boards = state.boardCalls;
    const vms = state.vmCalls;
    await waitFor(() => expect(state.settingsCalls).toBeGreaterThan(1));
    expect(state.boardCalls).toBe(boards);
    expect(state.vmCalls).toBe(vms);
    view.unmount();
  });
});

async function flushWithFakeTimers(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("dashboard overview aggregate failures", () => {
  it("shows tile errors, a retry row and an activity error state instead of latching 暂不可用", async () => {
    state.boardError = new Error("任务服务超时");
    state.vmError = new Error("虚拟机服务未响应");
    const view = renderDashboard("overview");

    await waitFor(() => expect(screen.getAllByText("读取失败")).toHaveLength(2));
    const taskTile = screen.getByRole("button", { name: /^任务/ });
    expect(within(taskTile).getByText("读取失败")).toBeTruthy();
    expect(within(taskTile).getByText("任务服务超时")).toBeTruthy();
    const vmTile = screen.getByRole("button", { name: /^虚拟机/ });
    expect(within(vmTile).getByText("读取失败")).toBeTruthy();
    expect(within(vmTile).getByText("虚拟机服务未响应")).toBeTruthy();

    expect(screen.getByText("部分状态读取失败：任务服务超时；虚拟机服务未响应")).toBeTruthy();
    expect(screen.queryByText("点击任意磁贴可直达对应页面。")).toBeNull();

    // The activity card stays visible with its own ErrorState instead of disappearing.
    expect(screen.getByRole("heading", { name: "最近活动" })).toBeTruthy();
    expect(screen.getByText("读取最近活动失败")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "重试" })).toHaveLength(2);
    view.unmount();
  });

  it("keeps the supervisor-unavailable case separate from aggregate errors", async () => {
    state.supervisorAvailable = false;
    const view = renderDashboard("overview");
    await waitFor(() => expect(state.vmCalls).toBe(1));
    await waitFor(() => expect(screen.getByText("虚拟机服务暂不可用")).toBeTruthy());
    const vmTile = screen.getByRole("button", { name: /^虚拟机/ });
    expect(within(vmTile).getByText("暂不可用")).toBeTruthy();
    expect(screen.queryByText(/部分状态读取失败/)).toBeNull();
    view.unmount();
  });

  it("retries a failed aggregate from the retry buttons and clears the errors", async () => {
    state.boardError = new Error("任务服务超时");
    const view = renderDashboard("overview");
    await waitFor(() => expect(screen.getByText("部分状态读取失败：任务服务超时")).toBeTruthy());
    const boardCalls = state.boardCalls;
    state.boardError = null;

    fireEvent.click(screen.getAllByRole("button", { name: "重试" })[0]!);
    await waitFor(() => expect(state.boardCalls).toBe(boardCalls + 1));
    await waitFor(() => expect(screen.queryByText(/部分状态读取失败/)).toBeNull());
    expect(screen.queryByText("读取失败")).toBeNull();
    expect(screen.getByText("0 进行中")).toBeTruthy();
    view.unmount();
  });

  it("auto-retries with 2s, 5s, 10s and 20s backoff and stops after the last attempt", async () => {
    vi.useFakeTimers();
    try {
      state.boardError = new Error("任务服务超时");
      const view = renderDashboard("overview");
      await flushWithFakeTimers();
      await flushWithFakeTimers();
      expect(state.boardCalls).toBe(1);
      expect(screen.getByText("部分状态读取失败：任务服务超时")).toBeTruthy();

      await flushWithFakeTimers(1_999);
      expect(state.boardCalls).toBe(1);
      await flushWithFakeTimers(1);
      expect(state.boardCalls).toBe(2);

      await flushWithFakeTimers(4_999);
      expect(state.boardCalls).toBe(2);
      await flushWithFakeTimers(1);
      expect(state.boardCalls).toBe(3);

      await flushWithFakeTimers(9_999);
      expect(state.boardCalls).toBe(3);
      await flushWithFakeTimers(1);
      expect(state.boardCalls).toBe(4);

      await flushWithFakeTimers(19_999);
      expect(state.boardCalls).toBe(4);
      await flushWithFakeTimers(1);
      expect(state.boardCalls).toBe(5);

      // The four retries are exhausted; a continuing failure does not loop.
      await flushWithFakeTimers(60_000);
      expect(state.boardCalls).toBe(5);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops auto-retrying once a retry succeeds and clears the pending timer on unmount", async () => {
    vi.useFakeTimers();
    try {
      state.boardError = new Error("任务服务超时");
      const view = renderDashboard("overview");
      await flushWithFakeTimers();
      await flushWithFakeTimers();
      expect(state.boardCalls).toBe(1);

      state.boardError = null;
      await flushWithFakeTimers(2_000);
      expect(state.boardCalls).toBe(2);
      await flushWithFakeTimers();
      expect(screen.queryByText(/部分状态读取失败/)).toBeNull();
      expect(screen.getByText("0 进行中")).toBeTruthy();

      await flushWithFakeTimers(60_000);
      expect(state.boardCalls).toBe(2);
      view.unmount();

      state.boardError = new Error("任务服务超时");
      const second = renderDashboard("overview");
      await flushWithFakeTimers();
      await flushWithFakeTimers();
      const calls = state.boardCalls;
      second.unmount();
      await flushWithFakeTimers(60_000);
      expect(state.boardCalls).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});
