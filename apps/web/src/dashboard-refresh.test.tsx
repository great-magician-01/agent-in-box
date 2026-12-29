// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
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
      return { tasks: [], projects: [], vms: [], workers: [], snapshotAt: "", eventCursor: 0 };
    },
    vms: async () => {
      state.vmCalls += 1;
      return { items: [], supervisor: { available: true, message: null } };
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
