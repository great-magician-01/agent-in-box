/**
 * Pure pre-start gate for local VM Worker entry points. Only blocks known
 * non-ready cloud-init states on a RUNNING local VM; legacy VMs (`provisioning`
 * omitted or `state === "none"`), `ready` guests and all SSH targets pass through.
 */

export interface VmGateInput {
  name?: string;
  targetKind?: string | null;
  powerState?: string | null;
  provisioning?: {
    state?: string | null;
    message?: string | null;
  } | null;
}

export type VmStartGateKind =
  "ok" | "not_running" | "provisioning_in_progress" | "provisioning_failed";

export interface VmWorkerStartGate {
  kind: VmStartGateKind;
  blocked: boolean;
  /** Plain-language full reason + recovery instruction, or null when start is allowed. */
  reason: string | null;
  /** Short row hint for compact action bars, or null when start is allowed. */
  shortHint: string | null;
  /** Suffix for target dropdown options (only non-empty for provisioning blocks). */
  optionSuffix: string;
}

const ALLOW_GATE: VmWorkerStartGate = {
  kind: "ok",
  blocked: false,
  reason: null,
  shortHint: null,
  optionSuffix: "",
};

export function conciseProvisioningMessage(message: string | null | undefined, max = 140): string {
  if (!message) return "";
  const compact = message.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

export function vmWorkerStartGate(vm: VmGateInput | null | undefined): VmWorkerStartGate {
  if (!vm) return ALLOW_GATE;
  // SSH targets auto-connect and run preflight on start; never apply local
  // power/provisioning gates to them.
  if (vm.targetKind === "ssh") return ALLOW_GATE;

  const name = vm.name?.trim() || "所选虚拟机";
  if (vm.powerState !== "running") {
    return {
      kind: "not_running",
      blocked: true,
      reason: `虚拟机「${name}」当前未运行。请先启动虚拟机，等系统启动完成后再启动 Worker。`,
      shortHint: "虚拟机未运行（需先启动）",
      optionSuffix: "",
    };
  }

  const state = vm.provisioning?.state;
  if (state === "failed") {
    const cause = conciseProvisioningMessage(vm.provisioning?.message);
    return {
      kind: "provisioning_failed",
      blocked: true,
      reason: `虚拟机「${name}」系统初始化失败，暂时不能启动 Worker。请点「重试初始化」在这台虚拟机上重新初始化（不会新建虚拟机），等初始化完成后再启动 Worker。${
        cause ? `失败原因：${cause}` : ""
      }`,
      shortHint: "系统初始化失败，请先点「重试初始化」恢复",
      optionSuffix: "（初始化失败，需先恢复）",
    };
  }

  if (state === "waiting" || state === "installing") {
    const progress = conciseProvisioningMessage(vm.provisioning?.message, 100);
    return {
      kind: "provisioning_in_progress",
      blocked: true,
      reason: `虚拟机「${name}」正在自动安装系统与 Agent，初始化完成前不能启动 Worker。请稍候点「刷新状态」确认就绪后再启动，无需重复点击。${
        progress ? `当前进度：${progress}` : ""
      }`,
      shortHint: "系统与 Agent 初始化中，就绪后再启动",
      optionSuffix: "（初始化中）",
    };
  }

  // "ready", "none" (plain image / manual seed / Windows golden) and legacy
  // missing/unknown provisioning fields all keep previous start behavior.
  return ALLOW_GATE;
}
