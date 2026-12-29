// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelAnalyticsResponse } from "@agent-in-box/protocol";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ dimension: string; range: string }>,
  responses: new Map<string, ModelAnalyticsResponse>(),
  failNext: false,
}));

vi.mock("./api", () => ({
  api: {
    modelAnalytics: async (dimension: string, range: string) => {
      state.calls.push({ dimension, range });
      if (state.failNext) {
        state.failNext = false;
        throw new Error("network down");
      }
      const response = state.responses.get(dimension + ":" + range);
      if (!response) throw new Error("missing fixture " + dimension + ":" + range);
      return response;
    },
  },
}));

import { ModelAnalytics } from "./ModelAnalytics";

function response(
  dimension: ModelAnalyticsResponse["dimension"],
  range: ModelAnalyticsResponse["range"],
  groups: ModelAnalyticsResponse["groups"],
  totals: ModelAnalyticsResponse["totals"],
): ModelAnalyticsResponse {
  return {
    dimension,
    range,
    generatedAt: "2026-12-29T12:00:00.000Z",
    totals,
    groups,
  };
}

const projectMetrics = {
  requestCount: 3,
  completedRequests: 2,
  failedRequests: 1,
  cancelledRequests: 0,
  activeRequests: 0,
  requestSuccessRate: 2 / 3,
  inputTokens: 1500,
  outputTokens: 300,
  cacheReadInputTokens: 200,
  cacheCreationInputTokens: 50,
  totalTokens: 1800,
  timedRequests: 3,
  totalDurationMs: 4500,
  avgDurationMs: 1500,
  taskCount: 2,
  completedTasks: 1,
  failedTasks: 1,
  cancelledTasks: 0,
  taskSuccessRate: 0.5,
  tasksWithSteps: 2,
  totalSteps: 7,
  avgSteps: 3.5,
  tasksWithHumanTakeover: 1,
  humanVerificationCount: 2,
  humanTakeoverRate: 0.5,
};

function installFixtures(): void {
  state.responses.set(
    "project:all",
    response(
      "project",
      "all",
      [{ key: "project-1", label: "Test project", detail: "project-1", metrics: projectMetrics }],
      projectMetrics,
    ),
  );
  state.responses.set(
    "model:all",
    response(
      "model",
      "all",
      [
        {
          key: '["openai","gpt-test"]',
          label: "gpt-test",
          detail: "openai",
          metrics: { ...projectMetrics, requestCount: 5, totalTokens: 2000 },
        },
      ],
      { ...projectMetrics, requestCount: 5, totalTokens: 2000 },
    ),
  );
  state.responses.set(
    "model:7d",
    response("model", "7d", [], {
      ...projectMetrics,
      requestCount: 0,
      completedRequests: 0,
      failedRequests: 0,
      cancelledRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalTokens: 0,
      timedRequests: 0,
      totalDurationMs: 0,
      avgDurationMs: null,
      requestSuccessRate: null,
      taskCount: 0,
      completedTasks: 0,
      failedTasks: 0,
      cancelledTasks: 0,
      taskSuccessRate: null,
      tasksWithSteps: 0,
      totalSteps: 0,
      avgSteps: null,
      tasksWithHumanTakeover: 0,
      humanVerificationCount: 0,
      humanTakeoverRate: null,
    }),
  );
}

beforeEach(() => {
  state.calls.length = 0;
  state.responses.clear();
  state.failNext = false;
  installFixtures();
});

afterEach(() => {
  cleanup();
});

describe("ModelAnalytics page", () => {
  it("renders summary metrics and project rows from the API", async () => {
    render(<ModelAnalytics />);
    const row = (await screen.findByText("Test project")).closest("tr")!;
    expect(row).not.toBeNull();
    const rowScope = within(row);
    expect(rowScope.getByText("3 次 · 66.7%")).toBeTruthy();
    expect(rowScope.getByText("1,500 / 300")).toBeTruthy();
    expect(rowScope.getByText("缓存读/写 200 / 50 · 合计 1,800")).toBeTruthy();
    expect(rowScope.getByText("1.5 s")).toBeTruthy();
    expect(rowScope.getByText("2 个 · 50.0%")).toBeTruthy();
    expect(rowScope.getByText("3.5")).toBeTruthy();
    expect(rowScope.getByText("接管 1 / 2 个任务 · 2 次请求")).toBeTruthy();
    expect(screen.getByText("合计 1,800（不含缓存）", { selector: ".stat-sub" })).toBeTruthy();
    expect(state.calls).toEqual([{ dimension: "project", range: "all" }]);
  });

  it("switches dimensions and time ranges, and shows an empty state", async () => {
    render(<ModelAnalytics />);
    await screen.findByText("Test project");

    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    await waitFor(() => expect(state.calls).toContainEqual({ dimension: "model", range: "all" }));
    const modelRow = (await screen.findByText("gpt-test")).closest("tr")!;
    expect(within(modelRow).getByText("openai")).toBeTruthy();
    expect(within(modelRow).getByText("5 次 · 66.7%")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "近 7 天" }));
    await waitFor(() => expect(state.calls).toContainEqual({ dimension: "model", range: "7d" }));
    expect(await screen.findByText("暂无模型请求记录")).toBeTruthy();
    expect(screen.queryByText("gpt-test")).toBeNull();
  });

  it("shows an error state and retries the failed query", async () => {
    state.failNext = true;
    render(<ModelAnalytics />);
    expect(await screen.findByText("读取用量分析失败")).toBeTruthy();
    expect(screen.getByText("network down")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Test project")).toBeTruthy();
    expect(state.calls).toHaveLength(2);
  });
});
