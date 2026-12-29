import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { HostInspectionReport } from "@agent-in-box/protocol";
import { DatabaseService } from "../persistence/database.service";
import { diskSpace, readTextIfExists } from "../storage/fs-utils";
import {
  buildHostInspection,
  cpuVirtualizationFromInfo,
  parseWindowsSystemInfoOutput,
  parseWindowsVirtualizationOutput,
  type HostProbeSnapshot,
  type VirtualizationDetection,
} from "./host-inspection";

const execFileAsync = promisify(execFile);

const POWERSHELL_PREFIX = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
];

const WINDOWS_VIRTUALIZATION_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$cs = Get-CimInstance -ClassName Win32_ComputerSystem",
  "$cpu = Get-CimInstance -ClassName Win32_Processor | Select-Object -First 1",
  "Write-Output ('HypervisorPresent=' + $cs.HypervisorPresent)",
  "Write-Output ('VirtualizationFirmwareEnabled=' + $cpu.VirtualizationFirmwareEnabled)",
].join("; ");

const WINDOWS_WMI_FALLBACK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$cs = Get-WmiObject -Class Win32_ComputerSystem",
  "$cpu = Get-WmiObject -Class Win32_Processor | Select-Object -First 1",
  "Write-Output ('HypervisorPresent=' + $cs.HypervisorPresent)",
  "Write-Output ('VirtualizationFirmwareEnabled=' + $cpu.VirtualizationFirmwareEnabled)",
].join("; ");

export type WindowsCommandRunner = (command: string, args: string[]) => Promise<string>;

const runWindowsCommand: WindowsCommandRunner = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, {
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    encoding: "utf8",
  });
  return stdout;
};

function windowsCommandError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
    const message = error instanceof Error ? error.message : String(error);
    return stderr && !message.includes(stderr) ? `${message}: ${stderr}` : message;
  }
  return String(error);
}

interface VirtualizationProbe {
  detection: VirtualizationDetection;
  message: string;
  details?: Record<string, string>;
  isWsl2: boolean;
}

async function probeLinuxVirtualization(): Promise<VirtualizationProbe> {
  const [cpuInfo, procVersion] = await Promise.all([
    readTextIfExists("/proc/cpuinfo"),
    readTextIfExists("/proc/version"),
  ]);
  const isWsl2 = /microsoft/i.test(procVersion ?? "");
  const detection = cpuVirtualizationFromInfo(cpuInfo ?? "");

  if (detection === "detected") {
    return {
      detection,
      isWsl2,
      message: "检测到 CPU 虚拟化标志（VT-x/AMD-V）",
      details: isWsl2 ? { wsl2: "true" } : {},
    };
  }
  if (isWsl2) {
    return {
      detection: "unknown",
      isWsl2,
      message:
        "WSL2 内的 CPU 虚拟化由 Windows 管理，当前无法替代 Windows 宿主机 WHPX 检测；请在目标 Windows 上重新检查。",
      details: { wsl2: "true" },
    };
  }
  return {
    detection: "missing",
    isWsl2,
    message: "未检测到 CPU 虚拟化标志（VT-x/AMD-V）",
  };
}

export async function probeWindowsVirtualization(
  runCommand: WindowsCommandRunner = runWindowsCommand,
): Promise<VirtualizationProbe> {
  // Some Windows runners intermittently reject CIM queries even though WHPX is
  // available. Try the WMI compatibility API and systeminfo before reporting an
  // unknown state; an explicit "missing" answer remains authoritative.
  const attempts = [
    {
      command: "powershell.exe",
      args: [...POWERSHELL_PREFIX, WINDOWS_VIRTUALIZATION_SCRIPT],
      parse: parseWindowsVirtualizationOutput,
    },
    {
      command: "powershell.exe",
      args: [...POWERSHELL_PREFIX, WINDOWS_WMI_FALLBACK_SCRIPT],
      parse: parseWindowsVirtualizationOutput,
    },
    {
      command: "systeminfo.exe",
      args: ["/FO", "LIST"],
      parse: parseWindowsSystemInfoOutput,
    },
  ];
  const failures: string[] = [];

  for (const attempt of attempts) {
    try {
      const stdout = await runCommand(attempt.command, attempt.args);
      const parsed = attempt.parse(stdout);
      if (parsed.detection === "detected") {
        return {
          detection: "detected",
          isWsl2: false,
          message: "检测到 CPU 虚拟化（VT-x/AMD-V）或已启用的 Windows Hypervisor",
          details: parsed.details,
        };
      }
      if (parsed.detection === "missing") {
        return {
          detection: "missing",
          isWsl2: false,
          message:
            "未检测到 CPU 虚拟化。请在 BIOS/UEFI 启用 VT-x/AMD-V，并在 Windows 中启用虚拟机平台/Windows Hypervisor Platform。",
          details: parsed.details,
        };
      }
      failures.push(`${attempt.command}: 未返回可识别的虚拟化状态`);
    } catch (error) {
      failures.push(`${attempt.command}: ${windowsCommandError(error)}`);
    }
  }

  return {
    detection: "unknown",
    isWsl2: false,
    message: `无法执行 Windows 虚拟化检查，请手动确认固件虚拟化与 WHPX 已启用。${failures.join("；")}`,
  };
}

export const HOST_INSPECTION_OPTIONS = Symbol("AGENT_IN_BOX_HOST_INSPECTION_OPTIONS");

const DEFAULT_HOST_INSPECTION_TTL_MS = 5 * 60_000;

export interface HostInspectionOptions {
  ttlMs?: number;
  now?: () => number;
}

interface InFlightInspection {
  promise: Promise<HostInspectionReport>;
  generation: number;
  fresh: boolean;
}

@Injectable()
export class HostInspectionService {
  private readonly inspectInFlight = new Map<string, InFlightInspection>();
  /** Host probes spawn PowerShell/systeminfo processes, so results are reused briefly. */
  private readonly cache = new Map<string, { report: HostInspectionReport; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private generation = 0;

  constructor(
    private readonly database: DatabaseService,
    @Optional() @Inject(HOST_INSPECTION_OPTIONS) options: HostInspectionOptions = {},
  ) {
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_HOST_INSPECTION_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Returns the cached report for a data root until its TTL expires. Explicit
   * user refreshes pass `fresh`; settings and storage changes call invalidate().
   */
  async inspect(
    dataRoot?: string,
    options: { fresh?: boolean } = {},
  ): Promise<HostInspectionReport> {
    const resolvedDataRoot = path.resolve(dataRoot?.trim() || this.database.dataRoot);
    if (!options.fresh) {
      const cached = this.cache.get(resolvedDataRoot);
      if (cached) {
        if (cached.expiresAt > this.now()) return cached.report;
        this.cache.delete(resolvedDataRoot);
      }
    }
    const existing = this.inspectInFlight.get(resolvedDataRoot);
    if (existing && existing.generation === this.generation && (!options.fresh || existing.fresh)) {
      return existing.promise;
    }
    const generation = this.generation;
    const fresh = options.fresh === true;
    const promise = this.inspectOnce(resolvedDataRoot)
      .then((report) => {
        // An invalidate() or a newer explicit refresh supersedes this probe;
        // never let a stale probe repopulate the cache.
        if (
          generation === this.generation &&
          this.inspectInFlight.get(resolvedDataRoot)?.promise === promise &&
          this.ttlMs > 0
        ) {
          this.cache.set(resolvedDataRoot, { report, expiresAt: this.now() + this.ttlMs });
        }
        return report;
      })
      .finally(() => {
        if (this.inspectInFlight.get(resolvedDataRoot)?.promise === promise) {
          this.inspectInFlight.delete(resolvedDataRoot);
        }
      });
    this.inspectInFlight.set(resolvedDataRoot, { promise, generation, fresh });
    return promise;
  }

  /** Drops cached host reports after settings or storage changes. */
  invalidate(): void {
    this.generation += 1;
    this.cache.clear();
  }

  private async inspectOnce(resolvedDataRoot: string): Promise<HostInspectionReport> {
    const platform = process.platform;

    const virtualization: VirtualizationProbe =
      platform === "win32"
        ? await probeWindowsVirtualization()
        : platform === "linux"
          ? await probeLinuxVirtualization()
          : {
              detection: "unknown" as const,
              message: "当前平台未实现 CPU 虚拟化检测",
              isWsl2: false,
            };

    const disk = await diskSpace(resolvedDataRoot);
    const snapshot: HostProbeSnapshot = {
      platform,
      release: os.release(),
      architecture: process.arch,
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      dataRoot: resolvedDataRoot,
      freeDiskBytes: disk.freeBytes,
      virtualization: virtualization.detection,
      virtualizationMessage: virtualization.message,
      ...(virtualization.details ? { virtualizationDetails: virtualization.details } : {}),
      isWsl2: virtualization.isWsl2,
    };

    return buildHostInspection(snapshot);
  }
}
