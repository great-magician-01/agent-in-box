import { describe, expect, it } from "vitest";
import type { TaskTraceView } from "@agent-in-box/protocol";
import { mergeRecords, mergeTracePages } from "./TaskBoard";

function item(id: string): { id: string } {
  return { id };
}

function trace(overrides: Partial<TaskTraceView>): TaskTraceView {
  return {
    taskId: "task-1",
    execution: null,
    actions: [],
    screenshots: [],
    approvals: [],
    humanVerifications: [],
    truncated: false,
    nextOffset: null,
    ...overrides,
  } as TaskTraceView;
}

describe("trace pagination merge", () => {
  it("prepends older pages and keeps ascending order", () => {
    const older = trace({
      actions: [item("a1"), item("a2")] as unknown as TaskTraceView["actions"],
      approvals: [item("ap1")] as unknown as TaskTraceView["approvals"],
      truncated: false,
      nextOffset: null,
    });
    const current = trace({
      actions: [item("a3"), item("a4")] as unknown as TaskTraceView["actions"],
      approvals: [item("ap2")] as unknown as TaskTraceView["approvals"],
      truncated: true,
      nextOffset: 200,
    });

    const merged = mergeTracePages(older, current);
    expect(merged.actions.map((action) => action.id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(merged.approvals.map((approval) => approval.id)).toEqual(["ap1", "ap2"]);
    expect(merged.truncated).toBe(false);
    expect(merged.nextOffset).toBeNull();
  });

  it("keeps the newer execution window and de-duplicates records across pages", () => {
    const older = trace({
      actions: [item("a1"), item("a2")] as unknown as TaskTraceView["actions"],
      execution: { stepCount: 1 } as unknown as TaskTraceView["execution"],
    });
    const current = trace({
      actions: [item("a2"), item("a3")] as unknown as TaskTraceView["actions"],
      execution: { stepCount: 9 } as unknown as TaskTraceView["execution"],
    });

    const merged = mergeTracePages(older, current);
    expect(merged.actions.map((action) => action.id)).toEqual(["a1", "a2", "a3"]);
    expect(merged.execution).toBe(current.execution);
  });

  it("treats missing truncation fields from older servers as not truncated", () => {
    const legacyOlder = {
      ...trace({}),
      truncated: undefined,
      nextOffset: undefined,
    } as unknown as TaskTraceView;

    const merged = mergeTracePages(legacyOlder, trace({ truncated: true, nextOffset: 200 }));
    expect(merged.truncated).toBe(false);
    expect(merged.nextOffset).toBeNull();
  });
});

describe("event page merge", () => {
  it("prepends older events and removes duplicates", () => {
    const older = [item("e1"), item("e2")];
    const current = [item("e2"), item("e3")];
    expect(mergeRecords(older, current).map((event) => event.id)).toEqual(["e1", "e2", "e3"]);
  });
});
