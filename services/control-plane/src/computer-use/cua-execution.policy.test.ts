import { describe, expect, it } from "vitest";
import type { CuaPolicy, TaskRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import {
  approvalSummary,
  convertActionForDisplay,
  isHumanRequiredGuestError,
  nextActionStreaks,
  pathAllowed,
  toGuestAction,
  validateActionId,
  validateCompletion,
} from "./cua-execution.policy";

const policy: CuaPolicy = {
  maxSteps: 80,
  maxDurationMs: 900_000,
  noProgressLimit: 4,
  duplicateActionLimit: 3,
  approvalTimeoutMs: 120_000,
  approvalActionTypes: [],
  network: { mode: "unrestricted", allowedHosts: [] },
  fileExchange: { enabled: true, maxBytes: 1024, allowedRoots: ["/tmp", "C:\\Users"] },
  credentials: { allowInGuest: false },
};

const task: TaskRecord = {
  id: "task-1",
  projectId: "project-1",
  vmId: "vm-1",
  originConversationId: "conversation-1",
  assignedWorkerId: "worker-1",
  targetWorkerId: null,
  parentTaskId: null,
  objective: "Verify the desktop",
  status: "running",
  priority: 0,
  attemptCount: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  completedAt: null,
  latestSummary: null,
  result: null,
  errorCode: null,
  errorMessage: null,
};

describe("CUA execution policy", () => {
  it("converts normalized coordinates and strips host-only action metadata", () => {
    const action = {
      type: "drag" as const,
      from: { x: 0.1, y: 0.2 },
      to: { x: 0.6, y: 0.7 },
      coordinateSpace: "normalized" as const,
      screenshotId: "shot-1",
    };
    const converted = convertActionForDisplay(action, { width: 1280, height: 720 });
    expect(converted).toMatchObject({ from: { x: 128, y: 144 }, to: { x: 768, y: 504 } });
    expect(toGuestAction(converted)).not.toHaveProperty("screenshotId");
    expect(toGuestAction(converted)).not.toHaveProperty("coordinateSpace");
    expect(convertActionForDisplay(action, null)).toBe(action);
  });

  it("validates stable action ids and redacts typed content from approval summaries", () => {
    expect(validateActionId("action:1")).toBe("action:1");
    expect(validateActionId("bad/id")).toBeNull();
    expect(validateActionId("x".repeat(129))).toBeNull();
    const summary = approvalSummary(task, { type: "type_text", text: "secret-otp" });
    expect(summary).toContain("10 字符");
    expect(summary).not.toContain("secret-otp");
  });

  it("validates completion evidence and credential/path constraints", () => {
    expect(
      validateCompletion(
        { summary: "done", evidence: [{ type: "file", path: "C:\\Users\\test\\a.txt" }] },
        policy,
      ),
    ).toBeNull();
    expect(
      validateCompletion(
        {
          summary: "password=hunter2",
          evidence: [{ type: "process", name: "agent" }],
        },
        policy,
      ),
    ).toBe("完成摘要不得包含凭据信息");
    expect(
      validateCompletion(
        { summary: "done", evidence: [{ type: "file", path: "../secret" }] },
        policy,
      ),
    ).toContain("绝对");
    expect(validateCompletion({ summary: "done", evidence: [] }, policy)).toContain("1～8");
    expect(
      validateCompletion(
        { summary: "done", evidence: [{ type: "screenshot", screenshotId: "s" }] },
        policy,
      ),
    ).toContain("辅助证据");
    expect(pathAllowed("/tmp/evidence/a.txt", policy.fileExchange.allowedRoots)).toBe(true);
    expect(pathAllowed("/tmp-other/a.txt", policy.fileExchange.allowedRoots)).toBe(false);
    expect(pathAllowed("/tmp/a.txt", [])).toBe(false);
  });

  it("classifies human-required guest errors without inspecting IO", () => {
    const locked = new PersistenceError("unavailable", "locked", { guestCode: "session_locked" });
    expect(isHumanRequiredGuestError(locked)).toBe(true);
    expect(isHumanRequiredGuestError(new PersistenceError("unavailable", "other"))).toBe(false);
    expect(isHumanRequiredGuestError(new Error("session_locked"))).toBe(false);
  });

  it("tracks duplicate/no-progress streaks and excludes waits", () => {
    expect(
      nextActionStreaks({
        actionType: "click",
        unchanged: true,
        previousSignature: "same",
        signature: "same",
        duplicateStreak: 1,
        noProgressStreak: 2,
      }),
    ).toEqual({ duplicate: true, duplicateStreak: 2, noProgressStreak: 3 });
    expect(
      nextActionStreaks({
        actionType: "wait",
        unchanged: true,
        previousSignature: "same",
        signature: "same",
        duplicateStreak: 1,
        noProgressStreak: 2,
      }),
    ).toEqual({ duplicate: false, duplicateStreak: 0, noProgressStreak: 0 });
  });
});
