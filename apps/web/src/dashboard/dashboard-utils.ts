import type { ControlPlaneState } from "@agent-in-box/protocol";

export function controlPlaneTone(state: ControlPlaneState): "ok" | "warn" | "bad" {
  if (state === "running" || state === "external") return "ok";
  if (state === "starting" || state === "stopping") return "warn";
  return "bad";
}

export function platformLabel(platform: string): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return "未知系统";
}

export function architectureLabel(architecture: string): string {
  if (architecture === "x64") return "64 位";
  if (architecture === "arm64") return "ARM 64 位";
  if (architecture === "ia32") return "32 位";
  return "未知架构";
}
