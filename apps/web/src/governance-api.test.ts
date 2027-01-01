import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";

interface FetchCall {
  path: string;
  method: string;
  body: unknown;
}

let calls: FetchCall[] = [];

function stubFetch(responseBody: unknown): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        path: String(input),
        method: (init?.method ?? "GET").toUpperCase(),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => responseBody,
      } as unknown as Response;
    }),
  );
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("governance API client endpoints", () => {
  it("uses the agent-profile routes", async () => {
    stubFetch([]);
    await api.agentProfiles();
    expect(calls[0]).toMatchObject({ path: "/api/v1/agent-profiles", method: "GET" });

    stubFetch({ id: "a1" });
    await api.createAgentProfile({ name: "默认", engineType: "pi-rpc" });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/agent-profiles",
      method: "POST",
      body: { name: "默认", engineType: "pi-rpc" },
    });

    stubFetch({ id: "a1" });
    await api.updateAgentProfile("a 1", { enabled: false });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/agent-profiles/a%201",
      method: "PATCH",
      body: { enabled: false },
    });

    stubFetch({ deleted: true });
    await api.deleteAgentProfile("a1");
    expect(calls[0]).toMatchObject({ path: "/api/v1/agent-profiles/a1", method: "DELETE" });
  });

  it("uses the decision-principle routes including approve and deprecate", async () => {
    stubFetch([]);
    await api.routerPrinciples();
    expect(calls[0]).toMatchObject({ path: "/api/v1/router/principles", method: "GET" });

    stubFetch([]);
    await api.routerPrinciples({ status: "proposed", scope: "risk" });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/router/principles?status=proposed&scope=risk",
      method: "GET",
    });

    stubFetch({ id: "p1" });
    await api.createRouterPrinciple({ title: "标题", statement: "表述" });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/router/principles",
      method: "POST",
      body: { title: "标题", statement: "表述" },
    });

    stubFetch({ id: "p1" });
    await api.updateRouterPrinciple("p1", { priority: 5 });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/router/principles/p1",
      method: "PATCH",
      body: { priority: 5 },
    });

    stubFetch({ id: "p1" });
    await api.approveRouterPrinciple("p1");
    expect(calls[0]).toMatchObject({
      path: "/api/v1/router/principles/p1/approve",
      method: "POST",
    });

    stubFetch({ id: "p1" });
    await api.deprecateRouterPrinciple("p1");
    expect(calls[0]).toMatchObject({
      path: "/api/v1/router/principles/p1/deprecate",
      method: "POST",
    });

    stubFetch({ deleted: true });
    await api.deleteRouterPrinciple("p1");
    expect(calls[0]).toMatchObject({
      path: "/api/v1/router/principles/p1",
      method: "DELETE",
    });
  });

  it("uses the read-only task acceptance routes", async () => {
    stubFetch([]);
    await api.taskAcceptance("task 1");
    expect(calls[0]).toMatchObject({
      path: "/api/v1/tasks/task%201/acceptance",
      method: "GET",
    });

    stubFetch([]);
    await api.taskReviews("task-1");
    expect(calls[0]).toMatchObject({ path: "/api/v1/tasks/task-1/reviews", method: "GET" });

    stubFetch(null);
    await api.taskHandoff("task-1");
    expect(calls[0]).toMatchObject({ path: "/api/v1/tasks/task-1/handoff", method: "GET" });
  });

  it("submits human acceptance results and review conclusions to task routes", async () => {
    stubFetch([]);
    await api.recordTaskAcceptanceResults("task 1", [
      { id: "c1", status: "passed", evidence: ["human confirmed"] },
    ]);
    expect(calls[0]).toMatchObject({
      path: "/api/v1/tasks/task%201/acceptance/results",
      method: "POST",
      body: [{ id: "c1", status: "passed", evidence: ["human confirmed"] }],
    });

    stubFetch({});
    await api.submitTaskReview("task 1", {
      verdict: "rejected",
      notes: "补充测试",
      reworkInstruction: "补齐测试后重跑",
    });
    expect(calls[0]).toMatchObject({
      path: "/api/v1/tasks/task%201/reviews",
      method: "POST",
      body: {
        verdict: "rejected",
        notes: "补充测试",
        reworkInstruction: "补齐测试后重跑",
      },
    });
  });
});
