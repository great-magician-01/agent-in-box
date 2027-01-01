import { describe, expect, it } from "vitest";
import type { WorkerResumeEnvironment } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import {
  DEFAULT_SYSTEM_PROMPT,
  assertImageCapableWorkerModel,
  combineWorkerArchiveSummary,
  createWorkerResumeEnvironment,
  developmentSystemPrompt,
  modelInputs,
  normalizeResumeMode,
  offlineNativeSystemPrompt,
  headlessSystemPrompt,
  remoteWorkspaceSystemPrompt,
  resumeBrief,
  summarySystemPrompt,
  systemPromptForOs,
  validatePromptText,
} from "./worker-runtime.policy";

const environment: WorkerResumeEnvironment = {
  vmId: "vm-1",
  vmName: "Builder",
  powerState: "running",
  guestHealth: "healthy",
  workspacePath: "/workspace",
  activeTaskIds: ["task-1"],
  recentTasks: [],
  archivedAt: "2026-01-01T00:00:00.000Z",
  archivedForMs: 120_000,
  sharedVm: true,
  sharedProjects: [{ id: "p2", name: "Shared", archived: false, activeTaskCount: 2 }],
  changesSinceArchive: ["VM power changed"],
  capturedAt: "2026-01-01T00:02:00.000Z",
};

describe("worker runtime policy", () => {
  it("specializes prompts for the guest OS and development mode", () => {
    const base = "Worker inside the guest VM";
    expect(systemPromptForOs(base, "windows")).toBe("Worker inside the Windows VM");
    expect(systemPromptForOs(base, "linux")).toBe("Worker inside the Linux VM");
    expect(systemPromptForOs("custom", "windows")).toBe("custom");
    expect(developmentSystemPrompt("base", false)).toBe("base");
    expect(developmentSystemPrompt("base", true)).toContain("plugin_development_scaffold");
  });

  it("keeps desktop tools out of headless prompts and requires vm_task_complete file/process evidence", () => {
    const prompt = headlessSystemPrompt("Worker inside the guest VM", "linux");
    expect(prompt).toContain("server edition guest");
    expect(prompt).toContain("filesystem and shell tools");
    expect(prompt).toContain("Linux VM");
    expect(prompt).toContain("vm_task_complete");
    expect(prompt).toContain("CRITICAL completion rule");
    expect(prompt).toContain("file");
    expect(prompt).toContain("process");
    expect(prompt).toContain("handoff");
    for (const desktop of [
      "vm_screenshot",
      "vm_click",
      "vm_type_text",
      "vm_keypress",
      "vm_request_human_verification",
      "Operate the guest desktop",
      "Computer Use tools when",
      "call the human verification tool",
    ]) {
      expect(prompt).not.toContain(desktop);
    }

    const summary = summarySystemPrompt("base", "did work", false, true);
    expect(summary).toContain("filesystem and shell tools");
    expect(summary).toContain("vm_task_complete");
    expect(summary).not.toContain("vm_screenshot");

    const brief = resumeBrief("native", environment, null, false, true);
    expect(brief).toContain("server-edition VM without a desktop");
    expect(brief).not.toContain("screenshot");
    expect(brief).not.toContain("The attached image");
  });

  it("tells remote Workspace Workers to attach a handoff on completion", () => {
    const prompt = remoteWorkspaceSystemPrompt("/workspace", "/bin/bash");
    expect(prompt).toContain("successor");
    expect(prompt).toContain("handoff");
    expect(prompt).toContain("task_complete");
    expect(prompt).toContain("Approvals and rejections");
  });

  it("states the vm_task_complete evidence contract, summary hygiene and approval handling on desktop VMs", () => {
    const prompt = systemPromptForOs(DEFAULT_SYSTEM_PROMPT, "linux");
    expect(prompt).toContain("Linux VM");
    expect(prompt).toContain("vm_task_complete");
    expect(prompt).toContain("CRITICAL completion rule");
    expect(prompt).toContain("Screenshots are auxiliary only");
    expect(prompt).toContain("password, secret or api_key");
    expect(prompt).toContain("vm_screenshot");
    expect(prompt).toContain("handoff");
  });

  it("describes workspace freedom and dangerous-action pause rules for offline Workers", () => {
    const prompt = offlineNativeSystemPrompt("/srv/workspace");
    expect(prompt).toContain("/srv/workspace");
    expect(prompt).toContain("dedicated unprivileged user");
    expect(prompt).toContain("request_decision");
    expect(prompt).toContain("git push");
    expect(prompt).toContain("sudo");
    expect(prompt).toContain("SSH keys");
    expect(prompt).toContain("task_complete");
    expect(prompt).toContain("handoff");
    expect(prompt).toContain("time budget");
    expect(prompt).toContain("aborted");
    expect(prompt).toContain("permission gate");
    expect(prompt).toContain("subagents are never allowed");
    expect(prompt).toContain("immediately stops your turn");
  });

  it("preserves legacy multimodal defaults and rejects text-only models", () => {
    const legacy = { provider: { id: "p" }, model: { id: "m" } };
    expect(modelInputs(legacy)).toEqual(["text", "image"]);
    expect(() => assertImageCapableWorkerModel(legacy)).not.toThrow();
    expect(() =>
      assertImageCapableWorkerModel({ provider: { id: "p" }, model: { id: "m", input: ["text"] } }),
    ).toThrow(PersistenceError);
  });

  it("validates resume modes and prompt text at the boundary", () => {
    expect(normalizeResumeMode(undefined)).toBe("auto");
    expect(normalizeResumeMode("native")).toBe("native");
    expect(() => normalizeResumeMode("unknown")).toThrow("恢复模式");
    expect(validatePromptText("  hello  ")).toBe("hello");
    expect(() => validatePromptText("  ")).toThrow("1～100000");
    expect(() => validatePromptText("x".repeat(100_001))).toThrow(PersistenceError);
  });

  it("bounds archive summaries and renders restored environment context", () => {
    const prompt = summarySystemPrompt("base", "x".repeat(5000));
    expect(prompt).toContain("semantic restore");
    expect(prompt.length).toBeLessThan(4300);
    const brief = resumeBrief("summary", environment, "native unavailable");
    expect(brief).toContain("native unavailable");
    expect(brief).toContain("Archived for 2 minutes");
    expect(brief).toContain("Shared (2 active tasks)");
    expect(brief).toContain("- VM power changed");
  });
  it("builds resume environment changes from loaded rows", () => {
    const resume = createWorkerResumeEnvironment({
      worker: { projectId: "p1", vmId: "vm-1", archivedAt: null },
      workspacePath: "/workspace",
      archive: {
        createdAt: "2026-01-01T00:00:00.000Z",
        restorePoint: {
          vmPowerState: "stopped",
          guestHealth: "unknown",
          workspacePath: "/workspace",
          taskIds: ["old"],
          taskCount: 1,
          latestTaskStatus: "completed",
          lastMessageAt: null,
          capturedAt: "2025-12-31T00:00:00.000Z",
        },
      },
      vm: { name: "Builder", power_state: "running", guest_health: "healthy" },
      tasks: [
        {
          id: "new-task",
          status: "running",
          created_at: "2026-01-02T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
          objective: "New objective",
          latest_summary: null,
        },
      ],
      sharedBindings: [{ id: "p2", name: "Shared", archived_at: null }],
      sharedTasks: [
        {
          project_id: "p2",
          status: "queued",
          updated_at: "2026-01-02T00:00:00.000Z",
          objective: "Shared task",
        },
      ],
      ownActivities: [{ type: "task.status_changed", created_at: "2026-01-02T00:00:00.000Z" }],
      sharedActivities: [],
      now: new Date("2026-01-03T00:00:00.000Z"),
      capturedAt: "2026-01-03T00:00:00.000Z",
    });
    expect(resume.activeTaskIds).toEqual(["new-task"]);
    expect(resume.archivedForMs).toBe(2 * 24 * 60 * 60_000);
    expect(resume.sharedProjects[0]?.activeTaskCount).toBe(1);
    expect(resume.changesSinceArchive.join("\n")).toContain("电源状态从 stopped 变为 running");
    expect(resume.changesSinceArchive.join("\n")).toContain("新增 1 个任务");
    expect(resume.changesSinceArchive.join("\n")).toContain("task.status_changed×1");
  });

  it("combines archive summary sections in chronological conversation order", () => {
    const summary = combineWorkerArchiveSummary({
      guestSummary: " Guest state ",
      restorePoint: null,
      messages: [
        { role: "assistant", content: "newest" },
        { role: "user", content: "older" },
      ],
      tasks: [{ objective: "Verify", status: "completed", latest_summary: "done" }],
    });
    expect(summary).toContain("Guest state");
    expect(summary).toContain("- [completed] Verify — done");
    expect(summary.indexOf("User: older")).toBeLessThan(summary.indexOf("Worker: newest"));
  });
});
