import { describe, expect, it, vi } from "vitest";
import type { WorkerCapability } from "@agent-in-box/agent-runtime";
import {
  TARGET_BROWSER_BINARIES,
  assertTargetBrowserAvailable,
  probeTargetBrowser,
  profileWantsBrowser,
  sessionNeedsBrowser,
  withBrowserCapability,
} from "./browser-capability";
import type { WorkerSshBridge } from "./types";

describe("profileWantsBrowser", () => {
  it("is true only when the profile declares browser", () => {
    expect(profileWantsBrowser({ capabilities: ["browser"] })).toBe(true);
    expect(profileWantsBrowser({ capabilities: ["computer_use", "browser", "shell"] })).toBe(true);
    expect(profileWantsBrowser({ capabilities: ["computer_use", "shell"] })).toBe(false);
    expect(profileWantsBrowser({ capabilities: [] })).toBe(false);
    expect(profileWantsBrowser({})).toBe(false);
    expect(profileWantsBrowser(undefined)).toBe(false);
    expect(profileWantsBrowser(null)).toBe(false);
  });
});

describe("withBrowserCapability", () => {
  it("merges browser into the session capabilities without mutating the input", () => {
    const base: WorkerCapability[] = ["remote_workspace"];
    const merged = withBrowserCapability(base, { capabilities: ["browser"] });
    expect(merged).toEqual(["remote_workspace", "browser"]);
    expect(base).toEqual(["remote_workspace"]);
  });

  it("keeps capabilities unchanged when the profile does not declare browser", () => {
    expect(withBrowserCapability(["computer_use"], { capabilities: ["shell"] })).toEqual([
      "computer_use",
    ]);
    expect(withBrowserCapability(["computer_use"], undefined)).toEqual(["computer_use"]);
  });

  it("does not duplicate an existing browser capability", () => {
    expect(withBrowserCapability(["browser", "shell"], { capabilities: ["browser"] })).toEqual([
      "browser",
      "shell",
    ]);
  });
});

describe("probeTargetBrowser", () => {
  it("assumes availability when the bridge cannot execute commands", async () => {
    const bridge: WorkerSshBridge = {
      ensureRunning: vi.fn(),
      getWorkerBridgeInfo: vi.fn(),
    };
    await expect(probeTargetBrowser({ sshTargets: bridge }, "vm-1")).resolves.toEqual({
      available: true,
    });
    await expect(probeTargetBrowser({}, "vm-1")).resolves.toEqual({ available: true });
  });

  it("runs one read-only command checking every candidate and returns the found binary", async () => {
    const exec = vi.fn(async (targetId: string, command: string) => {
      // The parameters are only declared so the recorded call is typed.
      void targetId;
      void command;
      return { code: 0, stdout: "/usr/bin/google-chrome-stable\n", stderr: "" };
    });
    const bridge = { ensureRunning: vi.fn(), getWorkerBridgeInfo: vi.fn(), exec };
    const probe = await probeTargetBrowser({ sshTargets: bridge }, "vm-7");
    expect(probe).toEqual({ available: true, binary: "/usr/bin/google-chrome-stable" });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("vm-7", expect.any(String));
    const command = exec.mock.calls[0]![1];
    for (const candidate of TARGET_BROWSER_BINARIES) {
      expect(command).toContain(candidate);
    }
    expect(command).toContain("command -v");
    expect(command).not.toMatch(/\b(rm|mv|cp|chmod|sudo|apt|dnf|yum)\b/);
  });

  it("reports unavailable without a probe error when no candidate exists", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "" }));
    const bridge = { ensureRunning: vi.fn(), getWorkerBridgeInfo: vi.fn(), exec };
    const probe = await probeTargetBrowser({ sshTargets: bridge }, "vm-1");
    expect(probe).toEqual({ available: false });
    expect(probe.probeError).toBeUndefined();
  });

  it("classifies a failed probe command separately from a missing browser", async () => {
    const exec = vi.fn(async () => {
      throw new Error("ssh tunnel closed");
    });
    const bridge = { ensureRunning: vi.fn(), getWorkerBridgeInfo: vi.fn(), exec };
    const probe = await probeTargetBrowser({ sshTargets: bridge }, "vm-1");
    expect(probe).toEqual({ available: false, probeError: "ssh tunnel closed" });
    expect(probe.probeError).toBeTruthy();
  });

  it("treats a successful probe with an empty result as a probe error", async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: "\n", stderr: "" }));
    const bridge = { ensureRunning: vi.fn(), getWorkerBridgeInfo: vi.fn(), exec };
    const probe = await probeTargetBrowser({ sshTargets: bridge }, "vm-1");
    expect(probe.available).toBe(false);
    expect(probe.probeError).toBeTruthy();
  });
});

describe("sessionNeedsBrowser / assertTargetBrowserAvailable", () => {
  it("detects browser need from either the profile or persisted capabilities", () => {
    expect(sessionNeedsBrowser({ capabilities: ["browser"] })).toBe(true);
    expect(sessionNeedsBrowser(undefined, ["remote_workspace", "browser"])).toBe(true);
    expect(sessionNeedsBrowser({ capabilities: ["shell"] }, ["remote_workspace"])).toBe(false);
  });

  it("probes only SSH targets that need browser", async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: "/usr/bin/chromium\n", stderr: "" }));
    const ctx = { sshTargets: { ensureRunning: vi.fn(), getWorkerBridgeInfo: vi.fn(), exec } };
    await assertTargetBrowserAvailable(ctx, {
      vmId: "vm-1",
      isSsh: false,
      profile: { capabilities: ["browser"] },
    });
    await assertTargetBrowserAvailable(ctx, {
      vmId: "vm-1",
      isSsh: true,
      profile: { capabilities: [] },
    });
    expect(exec).not.toHaveBeenCalled();

    await assertTargetBrowserAvailable(ctx, {
      vmId: "vm-1",
      isSsh: true,
      persistedCapabilities: ["browser"],
    });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("throws an explicit unavailable error when an SSH target has no browser", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "" }));
    const ctx = { sshTargets: { ensureRunning: vi.fn(), getWorkerBridgeInfo: vi.fn(), exec } };
    await expect(
      assertTargetBrowserAvailable(ctx, {
        vmId: "vm-1",
        isSsh: true,
        persistedCapabilities: ["browser"],
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("没有可用的浏览器"),
    });
  });
});
