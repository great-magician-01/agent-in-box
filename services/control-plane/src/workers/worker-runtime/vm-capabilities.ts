import type { WorkerCapability } from "@agent-in-box/agent-runtime";
import type { VmEdition } from "@agent-in-box/protocol";
import { assertImageCapableWorkerModel, type WorkerModelPolicy } from "../worker-runtime.policy";
import {
  BROWSER_CAPABILITY,
  withBrowserCapability,
  type BrowserCapabilityProfile,
} from "./browser-capability";

/**
 * Capabilities granted to a Worker bound to a local VM. Desktop VMs keep the
 * Computer Use toolset (and gain filesystem/shell in plugin development mode);
 * server-edition VMs are headless and only ever receive filesystem/shell, in
 * both normal and development mode.
 */
export function vmWorkerCapabilities(
  edition: VmEdition | undefined,
  developmentMode: boolean,
): readonly WorkerCapability[] {
  if (edition === "server") return ["filesystem", "shell"];
  return developmentMode ? ["computer_use", "filesystem", "shell"] : ["computer_use"];
}

/**
 * Desktop Workers drive the screen and therefore require an image-capable
 * model. Server-edition Workers only use filesystem/shell tools and may run a
 * text-only model, so the image-input check does not apply to them.
 */
export function assertWorkerModelForVm(
  edition: VmEdition | undefined,
  model: WorkerModelPolicy,
): void {
  if (edition === "server") return;
  assertImageCapableWorkerModel(model);
}

const OFFLINE_CAPABILITIES = ["remote_workspace", "shell", "filesystem", "offline"] as const;

export function offlineCapabilities(): WorkerCapability[] {
  // The runtime supports the "offline" capability; the shared capability union
  // is extended in the runtime package, so bridge it through a single cast.
  return [...OFFLINE_CAPABILITIES] as unknown as WorkerCapability[];
}

export interface WorkerSessionCapabilitiesInput {
  offline?: boolean;
  isRemote: boolean;
  edition: VmEdition | undefined;
  developmentMode: boolean;
  profile?: BrowserCapabilityProfile | null | undefined;
  /** Capabilities persisted on the Worker; used by resume to keep browser. */
  persistedCapabilities?: readonly string[] | undefined;
}

/**
 * Single capability policy for create and native/summary resume. Base tools come
 * from the target kind/edition (or offline mode); browser comes from the profile
 * or, on resume, from the Worker's persisted capability set.
 */
export function workerSessionCapabilities(
  input: WorkerSessionCapabilitiesInput,
): WorkerCapability[] {
  const base: readonly WorkerCapability[] = input.offline
    ? offlineCapabilities()
    : input.isRemote
      ? ["remote_workspace"]
      : vmWorkerCapabilities(input.edition, input.developmentMode);
  const merged = withBrowserCapability(base, input.profile);
  if (
    input.persistedCapabilities?.includes(BROWSER_CAPABILITY) &&
    !merged.includes(BROWSER_CAPABILITY)
  ) {
    merged.push(BROWSER_CAPABILITY);
  }
  return merged;
}
