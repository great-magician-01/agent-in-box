import { describe, expect, it } from "vitest";
import type { TaskRecord } from "@agent-in-box/protocol";
import { InvalidTransitionError, PersistenceError } from "../errors";
import {
  buildTaskBoardItems,
  compareQueueTasks,
  createTaskTransitionPatch,
  filterTaskBoardTasks,
  isSingleExecutionConflict,
  normalizeDependencyIds,
} from "./task-service.policy";

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    projectId: "project-1",
    vmId: "vm-1",
    originConversationId: "conversation-1",
    assignedWorkerId: null,
    targetWorkerId: null,
    parentTaskId: null,
    objective: "objective",
    status: "queued",
    priority: 0,
    attemptCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    latestSummary: null,
    result: null,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

describe("task service policy", () => {
  it("normalizes, deduplicates and sorts dependency ids", () => {
    expect(normalizeDependencyIds([" b ", "a", "b"])).toEqual(["a", "b"]);
    expect(normalizeDependencyIds(undefined)).toEqual([]);
    expect(() => normalizeDependencyIds([""])).toThrow(PersistenceError);
    expect(() => normalizeDependencyIds(Array.from({ length: 51 }, (_, i) => String(i)))).toThrow(
      "最多 50",
    );
  });

  it("orders queues by priority, creation time and stable id", () => {
    const first = task({ id: "a", priority: 1 });
    const higher = task({ id: "b", priority: 2 });
    const later = task({ id: "c", priority: 1, createdAt: "2026-01-02T00:00:00.000Z" });
    expect([first, later, higher].sort(compareQueueTasks).map((item) => item.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(compareQueueTasks(task({ id: "b" }), task({ id: "a" }))).toBeGreaterThan(0);
  });

  it("recognizes only the single-execution SQLite conflict", () => {
    expect(
      isSingleExecutionConflict({ code: "SQLITE_CONSTRAINT_TRIGGER", message: "tasks.vm_id" }),
    ).toBe(true);
    expect(isSingleExecutionConflict({ code: "SQLITE_CONSTRAINT", message: "other" })).toBe(false);
    expect(isSingleExecutionConflict(null)).toBe(false);
  });

  it("builds transition patches with first-start and terminal timestamps", () => {
    const now = "2026-01-03T00:00:00.000Z";
    expect(
      createTaskTransitionPatch(
        task(),
        "running",
        { summary: "started" },
        { attemptCount: 1 },
        now,
      ),
    ).toMatchObject({
      status: "running",
      startedAt: now,
      updatedAt: now,
      latestSummary: "started",
      attemptCount: 1,
    });
    const terminalPatch = createTaskTransitionPatch(
      task({ status: "running", startedAt: "before" }),
      "completed",
      {},
      {},
      now,
    );
    expect(terminalPatch).toMatchObject({ status: "completed", completedAt: now });
    expect(terminalPatch.startedAt).toBeUndefined();
    expect(() =>
      createTaskTransitionPatch(task({ status: "completed" }), "running", {}, {}, now),
    ).toThrow(InvalidTransitionError);
  });
  it("filters board tasks and computes dependency-aware queue positions", () => {
    const allTasks = [
      task({ id: "dependency", status: "completed" }),
      task({ id: "queued-low", status: "queued", priority: 1 }),
      task({ id: "queued-high", status: "queued", priority: 2 }),
      task({ id: "waiting-dependency", status: "queued", vmId: "vm-2" }),
    ];
    const dependencyRows = [
      { taskId: "queued-low", dependencyTaskId: "dependency" },
      { taskId: "waiting-dependency", dependencyTaskId: "missing" },
    ];
    const items = buildTaskBoardItems({
      tasks: allTasks,
      queued: allTasks.filter((item) => item.status === "queued"),
      dependencyRows,
      dependencyStatuses: new Map([["dependency", "completed" as const]]),
      vms: [{ id: "vm-1", power_state: "running", os_family: "linux" }],
    });
    expect(items.find((item) => item.id === "queued-high")?.queuePosition).toBe(1);
    expect(items.find((item) => item.id === "queued-low")?.queuePosition).toBe(2);
    expect(items.find((item) => item.id === "waiting-dependency")?.queuePosition).toBeNull();
    expect(items.find((item) => item.id === "waiting-dependency")?.vmPowerState).toBe("error");
    expect(filterTaskBoardTasks(allTasks, { statuses: ["queued"], vmId: "vm-1" })).toHaveLength(2);
  });
});
