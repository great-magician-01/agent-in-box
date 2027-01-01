// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterPrincipleRecord } from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => {
  class MockApiRequestError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
      readonly details?: unknown,
    ) {
      super(message);
      this.name = "ApiRequestError";
    }
  }
  return {
    ApiRequestError: MockApiRequestError,
    routerPrinciples: vi.fn(),
    createRouterPrinciple: vi.fn(),
    updateRouterPrinciple: vi.fn(),
    deleteRouterPrinciple: vi.fn(),
    approveRouterPrinciple: vi.fn(),
    deprecateRouterPrinciple: vi.fn(),
    settings: vi.fn(),
    updateSettings: vi.fn(),
  };
});

vi.mock("./api", () => ({
  api: {
    routerPrinciples: mocks.routerPrinciples,
    createRouterPrinciple: mocks.createRouterPrinciple,
    updateRouterPrinciple: mocks.updateRouterPrinciple,
    deleteRouterPrinciple: mocks.deleteRouterPrinciple,
    approveRouterPrinciple: mocks.approveRouterPrinciple,
    deprecateRouterPrinciple: mocks.deprecateRouterPrinciple,
    settings: mocks.settings,
    updateSettings: mocks.updateSettings,
  },
  ApiRequestError: mocks.ApiRequestError,
}));

import { DecisionPrinciples } from "./DecisionPrinciples";

function principle(overrides: Partial<RouterPrincipleRecord> = {}): RouterPrincipleRecord {
  return {
    id: "principle-1",
    title: "高风险操作先确认",
    statement: "涉及删除、支付或远程写入前必须先征求确认。",
    scope: "risk",
    priority: 100,
    source: "builtin",
    status: "active",
    version: 2,
    rationale: "来自内置模板",
    evidence: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    approvedAt: "2026-01-01T00:00:00.000Z",
    deprecatedAt: null,
    ...overrides,
  };
}

function proposedPrinciple(): RouterPrincipleRecord {
  return principle({
    id: "p-proposed",
    title: "先规划再执行",
    statement: "复杂任务先拆分步骤再动手。",
    scope: "dispatch",
    priority: 50,
    source: "router",
    status: "proposed",
    version: 1,
    rationale: null,
    approvedAt: null,
  });
}

function userPrinciple(): RouterPrincipleRecord {
  return principle({
    id: "p-user",
    title: "成本优先",
    statement: "同等效果下优先选择低成本模型。",
    scope: "cost",
    priority: 10,
    source: "user",
    status: "active",
    version: 1,
    rationale: null,
  });
}

function deprecatedPrinciple(): RouterPrincipleRecord {
  return principle({
    id: "p-old",
    title: "旧规则",
    statement: "已经不再适用的规则。",
    scope: "general",
    priority: 0,
    source: "user",
    status: "deprecated",
    version: 3,
    rationale: null,
    deprecatedAt: "2026-01-03T00:00:00.000Z",
  });
}

function chooseOption(triggerLabel: string, optionText: string): void {
  fireEvent.click(screen.getByLabelText(triggerLabel));
  const option = screen
    .getAllByRole("option")
    .find((candidate) => candidate.textContent?.includes(optionText));
  expect(option).toBeTruthy();
  fireEvent.click(option as HTMLElement);
}

function cardFor(title: string): HTMLElement {
  return screen.getByText(title).closest(".principle-card") as HTMLElement;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.routerPrinciples.mockResolvedValue([
    principle(),
    proposedPrinciple(),
    userPrinciple(),
    deprecatedPrinciple(),
  ]);
  mocks.settings.mockResolvedValue({
    routerAutonomy: {
      enabled: false,
      maxTurnsPerHour: 6,
      maxConsecutiveNoOps: 2,
      minIntervalMs: 30_000,
    },
  });
  mocks.updateSettings.mockImplementation(async (body: { routerAutonomy?: unknown }) => ({
    routerAutonomy: body.routerAutonomy,
  }));
});

afterEach(() => {
  cleanup();
});

describe("DecisionPrinciples", () => {
  it("groups principles by status and shows their metadata", async () => {
    render(<DecisionPrinciples />);
    await screen.findByText("高风险操作先确认");

    expect(screen.getByRole("heading", { name: /待批准/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /生效中/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /已废弃/ })).toBeTruthy();

    const proposedCard = cardFor("先规划再执行");
    expect(within(proposedCard).getByText("复杂任务先拆分步骤再动手。")).toBeTruthy();
    expect(within(proposedCard).getByText("调度")).toBeTruthy();
    expect(within(proposedCard).getByText("优先级 50")).toBeTruthy();
    expect(within(proposedCard).getByText("来源：Router")).toBeTruthy();
    expect(within(proposedCard).getByText("版本 v1")).toBeTruthy();
    expect(within(proposedCard).getByRole("button", { name: /批准/ })).toBeTruthy();
    expect(within(proposedCard).getByRole("button", { name: /废弃/ })).toBeTruthy();
    expect(within(proposedCard).getByRole("button", { name: /编辑/ })).toBeTruthy();
    expect(within(proposedCard).getByRole("button", { name: /删除/ })).toBeTruthy();

    const builtinCard = cardFor("高风险操作先确认");
    expect(within(builtinCard).getByText("风险")).toBeTruthy();
    expect(within(builtinCard).getByText("优先级 100")).toBeTruthy();
    expect(within(builtinCard).getByText("来源：内置")).toBeTruthy();
    expect(within(builtinCard).getByText("版本 v2")).toBeTruthy();
    expect(within(builtinCard).getByText("依据：来自内置模板")).toBeTruthy();
    expect(within(builtinCard).queryByRole("button", { name: /删除/ })).toBeNull();
    expect(within(builtinCard).getByRole("button", { name: /废弃/ })).toBeTruthy();
    expect(within(builtinCard).getByRole("button", { name: /编辑/ })).toBeTruthy();

    const deprecatedCard = cardFor("旧规则");
    expect(within(deprecatedCard).queryByRole("button", { name: /批准/ })).toBeNull();
    expect(within(deprecatedCard).queryByRole("button", { name: /废弃/ })).toBeNull();
    expect(within(deprecatedCard).getByText("版本 v3")).toBeTruthy();
  });

  it("approves a proposed principle and deprecates an active one via their endpoints", async () => {
    mocks.approveRouterPrinciple.mockResolvedValue(principle({ id: "p-proposed" }));
    mocks.deprecateRouterPrinciple.mockResolvedValue(principle({ id: "builtin-1" }));
    render(<DecisionPrinciples />);
    await screen.findByText("先规划再执行");

    fireEvent.click(within(cardFor("先规划再执行")).getByRole("button", { name: /批准/ }));
    await waitFor(() => expect(mocks.approveRouterPrinciple).toHaveBeenCalledWith("p-proposed"));

    fireEvent.click(within(cardFor("高风险操作先确认")).getByRole("button", { name: /废弃/ }));
    await waitFor(() => expect(mocks.deprecateRouterPrinciple).toHaveBeenCalledWith("principle-1"));
    await waitFor(() => expect(mocks.routerPrinciples).toHaveBeenCalledTimes(3));
  });

  it("creates a principle through the form", async () => {
    mocks.createRouterPrinciple.mockResolvedValue(
      principle({ id: "created", title: "先备份再迁移", source: "user", status: "active" }),
    );
    render(<DecisionPrinciples />);
    await screen.findByText("高风险操作先确认");

    fireEvent.click(screen.getByRole("button", { name: /新建原则/ }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("原则标题"), {
      target: { value: "先备份再迁移" },
    });
    fireEvent.change(within(dialog).getByLabelText("原则表述"), {
      target: { value: "迁移数据前必须先创建快照。" },
    });
    chooseOption("适用范围", "风险");
    fireEvent.change(within(dialog).getByLabelText("优先级（-1000～1000）"), {
      target: { value: "25" },
    });
    fireEvent.change(within(dialog).getByLabelText("依据（可选）"), {
      target: { value: "来自上次事故复盘" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建原则" }));

    await waitFor(() => expect(mocks.createRouterPrinciple).toHaveBeenCalledTimes(1));
    expect(mocks.createRouterPrinciple.mock.calls[0]?.[0]).toEqual({
      title: "先备份再迁移",
      statement: "迁移数据前必须先创建快照。",
      scope: "risk",
      priority: 25,
      rationale: "来自上次事故复盘",
    });
  });

  it("validates the draft before submitting", async () => {
    render(<DecisionPrinciples />);
    await screen.findByText("高风险操作先确认");

    fireEvent.click(screen.getByRole("button", { name: /新建原则/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("原则标题"), { target: { value: "无表述" } });
    // Submit directly so the custom validation message is exercised instead of
    // the browser's native required guard.
    fireEvent.submit(dialog);
    expect(await within(dialog).findByText("请填写原则表述")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText("原则表述"), {
      target: { value: "有表述" },
    });
    fireEvent.change(within(dialog).getByLabelText("优先级（-1000～1000）"), {
      target: { value: "5000" },
    });
    fireEvent.submit(dialog);
    expect(await within(dialog).findByText(`优先级必须是 -1000～1000 之间的整数`)).toBeTruthy();
    expect(mocks.createRouterPrinciple).not.toHaveBeenCalled();
  });

  it("edits a built-in principle but offers no delete action for it", async () => {
    mocks.updateRouterPrinciple.mockResolvedValue(principle({ title: "高风险操作需二次确认" }));
    render(<DecisionPrinciples />);
    await screen.findByText("高风险操作先确认");

    const builtinCard = cardFor("高风险操作先确认");
    expect(within(builtinCard).queryByRole("button", { name: /删除/ })).toBeNull();
    fireEvent.click(within(builtinCard).getByRole("button", { name: /编辑/ }));
    const dialog = await screen.findByRole("dialog");

    expect((within(dialog).getByLabelText("原则标题") as HTMLInputElement).value).toBe(
      "高风险操作先确认",
    );
    fireEvent.change(within(dialog).getByLabelText("原则标题"), {
      target: { value: "高风险操作需二次确认" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存原则" }));

    await waitFor(() => expect(mocks.updateRouterPrinciple).toHaveBeenCalledTimes(1));
    expect(mocks.updateRouterPrinciple.mock.calls[0]?.[0]).toBe("principle-1");
    expect(mocks.updateRouterPrinciple.mock.calls[0]?.[1]).toEqual({
      title: "高风险操作需二次确认",
      statement: "涉及删除、支付或远程写入前必须先征求确认。",
      scope: "risk",
      priority: 100,
      rationale: "来自内置模板",
    });
  });

  it("deletes only non-builtin principles after confirmation", async () => {
    mocks.deleteRouterPrinciple.mockResolvedValue({ deleted: true });
    render(<DecisionPrinciples />);
    await screen.findByText("高风险操作先确认");

    const userCard = cardFor("成本优先");
    fireEvent.click(within(userCard).getByRole("button", { name: /删除/ }));
    expect(mocks.deleteRouterPrinciple).not.toHaveBeenCalled();

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("成本优先");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除原则" }));
    await waitFor(() => expect(mocks.deleteRouterPrinciple).toHaveBeenCalledWith("p-user"));
  });

  it("explains default task responsibility for autonomy and supports manual principle refresh", async () => {
    render(<DecisionPrinciples />);
    await screen.findByText("高风险操作先确认");

    expect(screen.getByText(/基本职责（默认开启）/)).toBeTruthy();
    expect(screen.getByText(/默认关闭（未授权不做开放式探索）/)).toBeTruthy();
    expect(
      (
        await screen.findByRole("switch", { name: "允许 Router 主动自治与额外后台行为" })
      ).getAttribute("aria-checked"),
    ).toBe("false");

    const callsBefore = mocks.routerPrinciples.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "刷新原则" }));
    await waitFor(() =>
      expect(mocks.routerPrinciples.mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });

  it("shows learned-from-human evidence on proposed principles", async () => {
    mocks.routerPrinciples.mockResolvedValue([
      proposedPrinciple(),
      principle({
        id: "p-learned",
        title: "验收标准：不能只看编译通过",
        statement: "以后验收必须核对端到端证据",
        source: "router",
        status: "proposed",
        rationale: "从本人对话中的明确表达识别为验收标准候选，待本人批准后生效。",
        evidence: [
          {
            source: "human_user",
            messageId: "m-1",
            excerpt: "以后验收不能只看编译通过，要核对端到端证据",
          },
        ],
      }),
    ]);
    render(<DecisionPrinciples />);
    await screen.findByText("以后验收必须核对端到端证据");

    const card = cardFor("以后验收必须核对端到端证据");
    expect(within(card).getByText("偏好学习：本人对话")).toBeTruthy();
    expect(within(card).getByText(/以后验收不能只看编译通过，要核对端到端证据/)).toBeTruthy();
  });
});
