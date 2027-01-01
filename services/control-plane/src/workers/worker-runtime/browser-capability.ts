import type { WorkerCapability } from "@agent-in-box/agent-runtime";
import { PersistenceError } from "../../persistence/errors";
import type { WorkerRuntimeContext } from "./types";

export const BROWSER_CAPABILITY = "browser" as const;

/** Browser binaries probed on SSH targets, in discovery order. */
export const TARGET_BROWSER_BINARIES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "microsoft-edge",
  "microsoft-edge-stable",
] as const;

export interface BrowserCapabilityProfile {
  capabilities?: readonly string[] | undefined;
}

export interface TargetBrowserProbe {
  available: boolean;
  binary?: string;
  /** Set when the probe command itself failed, as opposed to finding no browser. */
  probeError?: string;
}

/** True when the agent profile's capability list declares browser. */
export function profileWantsBrowser(profile: BrowserCapabilityProfile | null | undefined): boolean {
  return profile?.capabilities?.includes(BROWSER_CAPABILITY) === true;
}

/**
 * Adds the browser capability to a session when the profile declares it. The
 * input list is never mutated and existing capabilities keep their order.
 */
export function withBrowserCapability(
  capabilities: readonly WorkerCapability[],
  profile: BrowserCapabilityProfile | null | undefined,
): WorkerCapability[] {
  const merged = [...capabilities];
  if (profileWantsBrowser(profile) && !merged.includes(BROWSER_CAPABILITY)) {
    merged.push(BROWSER_CAPABILITY);
  }
  return merged;
}

/**
 * Read-only probe for an SSH target's installed browsers. Lightweight bridges
 * without command execution cannot be probed, so they report available and
 * leave the runtime error to the Worker extension.
 */
export async function probeTargetBrowser(
  ctx: Pick<WorkerRuntimeContext, "sshTargets">,
  vmId: string,
): Promise<TargetBrowserProbe> {
  const bridge = ctx.sshTargets;
  if (!bridge?.exec) return { available: true };
  const command =
    "for candidate in " +
    TARGET_BROWSER_BINARIES.join(" ") +
    '; do if found=$(command -v "$candidate" 2>/dev/null) && [ -n "$found" ]; then ' +
    "printf '%s' \"$found\"; exit 0; fi; done; exit 1";
  try {
    const result = await bridge.exec(vmId, command);
    if (result.code !== 0) return { available: false };
    const binary = result.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (!binary) return { available: false, probeError: "浏览器探针命令未返回可执行路径" };
    return { available: true, binary };
  } catch (error) {
    return {
      available: false,
      probeError: error instanceof Error ? error.message : String(error),
    };
  }
}

/** True when a session needs browser support from its profile or prior session. */
export function sessionNeedsBrowser(
  profile: BrowserCapabilityProfile | null | undefined,
  persistedCapabilities?: readonly string[] | undefined,
): boolean {
  return (
    profileWantsBrowser(profile) || persistedCapabilities?.includes(BROWSER_CAPABILITY) === true
  );
}

/**
 * Shared create/resume browser preflight. Only SSH targets are probed; a target
 * without a usable browser fails explicitly instead of silently dropping browser.
 */
export async function assertTargetBrowserAvailable(
  ctx: Pick<WorkerRuntimeContext, "sshTargets">,
  input: {
    vmId: string;
    isSsh: boolean;
    profile?: BrowserCapabilityProfile | null | undefined;
    persistedCapabilities?: readonly string[] | undefined;
  },
): Promise<void> {
  if (!input.isSsh || !sessionNeedsBrowser(input.profile, input.persistedCapabilities)) return;
  const browserProbe = await probeTargetBrowser(ctx, input.vmId);
  if (browserProbe.available) return;
  throw new PersistenceError(
    "unavailable",
    browserProbe.probeError
      ? `无法检测远端目标的浏览器（${String(browserProbe.probeError).slice(0, 200)}）；请确认 SSH 目标可执行命令后重试`
      : "该 agent 档案声明了 browser 能力，但远端目标内没有可用的浏览器（chromium / google-chrome / microsoft-edge 等）；请在目标安装浏览器后重试",
  );
}
