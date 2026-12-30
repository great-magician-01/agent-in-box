// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectView,
  TaskRuleCreateRequest,
  TaskRuleDetail,
  TaskRuleRecord,
} from "@agent-in-box/protocol";

const state = vi.hoisted(() => ({
  rules: [] as TaskRuleRecord[],
  detail: null as TaskRuleDetail | null,
  createdBodies: [] as TaskRuleCreateRequest[],
  pauseCalls: 0,
  resumeCalls: 0,
  ruleListCalls: 0,
}));

vi.mock("./api", () => ({
  subscribeTaskEvents: () => () => undefined,
  api: {
    projects: async (): Promise<ProjectView[]> => [
      {
        project: {
          id: "p1",
          name: "巡检项目",
          description: "",
          defaultVmBindingId: "b1",
          workspaceConfig: { defaultGuestWorkspacePath: "/home/worker/workspace" },
          agentConfig: { mcpEnabled: false },
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          archivedAt: null,
        } as ProjectView["project"],
        bindings: [
          {
            binding: {
              id: "b1",
              projectId: "p1",
              vmId: "vm1",
              guestWorkspacePath: "/home/worker/workspace",
              isPrimary: true,
              createdAt: "2026-12-01T00:00:00.000Z",
            },
            vm: {
              id: "vm1",
              name: "Linux 工作机",
              imageId: "img1",
              osFamily: "linux",
              cpuCount: 2,
              memoryBytes: 1024,
              diskBytes: 1024,
              storageRoot: "/tmp",
              powerState: "running",
              guestHealth: "healthy",
              createdAt: "2026-12-01T00:00:00.000Z",
              lastStartedAt: null,
            } as unknown as ProjectView["bindings"][number]["vm"],
            sharedProjects: [],
            sharedActiveTaskCount: 0,
            activeWorkers: [],
            queueDepth: 0,
          },
        ],
        conversationCount: 1,
        activeTaskCount: 0,
        activeWorkerCount: 0,
      },
    ],
    taskRules: async () => {
      state.ruleListCalls += 1;
      return state.rules;
    },
    taskRuleDetail: async () => {
      if (!state.detail) throw new Error("not found");
      return state.detail;
    },
    createTaskRule: async (body: TaskRuleCreateRequest) => {
      state.createdBodies.push(body);
      const rule: TaskRuleRecord = {
        id: "rule-1",
        name: body.name ?? body.objective,
        projectId: body.projectId,
        vmId: body.vmId,
        objective: body.objective,
        priority: 0,
        targetWorkerId: null,
        originConversationId: "c1",
        trigger: {
          type: "schedule",
          mode: "once",
          timezone: body.trigger.timezone ?? "UTC",
          runAt: body.trigger.runAt ?? null,
          cronExpression: null,
          missedRunPolicy: "skip",
        },
        status: "active",
        nextRunAt: body.trigger.runAt ?? null,
        lastRunAt: null,
        pausedAt: null,
        completedAt: null,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      };
      state.rules = [rule];
      state.detail = { rule, runs: [] };
      return rule;
    },
    pauseTaskRule: async () => {
      state.pauseCalls += 1;
      const rule = { ...state.rules[0]!, status: "paused" as const, nextRunAt: null };
      state.rules = [rule];
      state.detail = { rule, runs: state.detail?.runs ?? [] };
      return rule;
    },
    resumeTaskRule: async () => {
      state.resumeCalls += 1;
      const rule = { ...state.rules[0]!, status: "active" as const };
      state.rules = [rule];
      state.detail = { rule, runs: state.detail?.runs ?? [] };
      return rule;
    },
    deleteTaskRule: async () => ({ deleted: true as const }),
  },
}));

import { SchedulePanel } from "./SchedulePanel";
import { ToastProvider } from "./ui";

beforeEach(() => {
  state.rules = [];
  state.detail = null;
  state.createdBodies = [];
  state.pauseCalls = 0;
  state.resumeCalls = 0;
  state.ruleListCalls = 0;
});

afterEach(() => {
  cleanup();
});

function renderPanel() {
  return render(
    <ToastProvider>
      <SchedulePanel />
    </ToastProvider>,
  );
}

describe("SchedulePanel", () => {
  it("creates a one-time rule with the selected project, VM and timezone", async () => {
    renderPanel();
    await screen.findByText("还没有定时规则");
    fireEvent.click(screen.getAllByRole("button", { name: /新建规则/ })[0]!);
    await screen.findByText("新建定时规则");

    const timezone = screen.getByLabelText(/时区（IANA）/) as HTMLInputElement;
    fireEvent.change(timezone, { target: { value: "Asia/Shanghai" } });
    fireEvent.change(screen.getByLabelText(/任务目标/), {
      target: { value: "检查每日备份" },
    });
    fireEvent.change(screen.getByLabelText(/执行时间（所选时区）/), {
      target: { value: "2030-05-01T09:30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建规则" }));

    await waitFor(() => expect(state.createdBodies).toHaveLength(1));
    expect(state.createdBodies[0]).toMatchObject({
      projectId: "p1",
      vmId: "vm1",
      objective: "检查每日备份",
      trigger: {
        type: "schedule",
        mode: "once",
        timezone: "Asia/Shanghai",
        runAt: "2030-05-01T01:30:00.000Z",
        missedRunPolicy: "skip",
      },
    });
    // The newly created rule is selected and its detail is shown.
    await screen.findByRole("heading", { name: "检查每日备份" });
    expect(await screen.findByText("还没有执行记录。")).toBeTruthy();
  });

  it("creates a cron rule and toggles pause/resume", async () => {
    renderPanel();
    await screen.findByText("还没有定时规则");
    fireEvent.click(screen.getAllByRole("button", { name: /新建规则/ })[0]!);
    await screen.findByText("新建定时规则");
    fireEvent.click(screen.getByRole("button", { name: "周期任务（Cron）" }));
    fireEvent.change(screen.getByLabelText(/任务目标/), {
      target: { value: "工作日巡检" },
    });
    fireEvent.change(screen.getByLabelText(/Cron 表达式/), {
      target: { value: "0 9 * * 1-5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建规则" }));

    await waitFor(() => expect(state.createdBodies).toHaveLength(1));
    expect(state.createdBodies[0]?.trigger).toMatchObject({
      mode: "cron",
      cronExpression: "0 9 * * 1-5",
      missedRunPolicy: "skip",
    });
    // Mocked rule uses once shape; keep pause/resume clickable regardless.
    const pauseButton = await screen.findByRole("button", { name: "暂停" });
    fireEvent.click(pauseButton);
    await waitFor(() => expect(state.pauseCalls).toBe(1));
    const resumeButton = await screen.findByRole("button", { name: "恢复" });
    fireEvent.click(resumeButton);
    await waitFor(() => expect(state.resumeCalls).toBe(1));
  });
});
