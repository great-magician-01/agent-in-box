import { Injectable, Optional } from "@nestjs/common";
import type {
  GuestActionRequest,
  GuestActionResult,
  GuestAgentCapabilities,
  GuestDesktopInfo,
  GuestHeartbeat,
  GuestScreenshot,
  GuestVerifyRequest,
  GuestVerifyResult,
  GuestVersionHandshake,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { LeaseService } from "../persistence/services/lease-service";
import { GuestClient, type GuestTarget } from "./guest.client";
import { SupervisorClient } from "./supervisor.client";
import { VmService } from "./vm.service";
import { SshFileTransferService } from "../ssh/ssh-file-transfer.service";

@Injectable()
export class GuestService {
  constructor(
    private readonly vms: VmService,
    private readonly supervisor: SupervisorClient,
    private readonly leases: LeaseService,
    private readonly guest: GuestClient,
    @Optional() private readonly sshFiles?: SshFileTransferService,
  ) {}

  async heartbeat(id: string): Promise<GuestHeartbeat> {
    return this.guest.heartbeat(await this.target(id));
  }

  async capabilities(id: string): Promise<GuestAgentCapabilities> {
    return this.guest.capabilities(await this.target(id));
  }

  async version(id: string): Promise<GuestVersionHandshake> {
    const handshake = await this.guest.version(await this.target(id));
    if (!handshake.compatible) {
      throw new PersistenceError(
        "unavailable",
        handshake.compatibilityError ?? "Guest Agent 协议版本不兼容",
      );
    }
    return handshake;
  }

  async desktop(id: string): Promise<GuestDesktopInfo> {
    return this.guest.desktop(await this.target(id));
  }

  async screenshot(id: string): Promise<GuestScreenshot> {
    return this.guest.screenshot(await this.target(id));
  }

  /** Capture display metadata together with pixels for a Computer Use observation. */
  async observe(id: string): Promise<{ desktop: GuestDesktopInfo; screenshot: GuestScreenshot }> {
    const target = await this.target(id);
    const [desktop, screenshot] = await Promise.all([
      this.guest.desktop(target),
      this.guest.screenshot(target),
    ]);
    if (desktop.width !== screenshot.width || desktop.height !== screenshot.height) {
      throw new PersistenceError("unavailable", "Guest 显示信息与截图分辨率不一致");
    }
    return { desktop, screenshot };
  }

  async verify(id: string, request: GuestVerifyRequest): Promise<GuestVerifyResult> {
    if (!request || !Array.isArray(request.checks) || request.checks.length === 0) {
      throw new PersistenceError("validation_failed", "完成校验必须包含至少一项证据");
    }
    return this.guest.verify(await this.target(id), request);
  }

  async input(id: string, request: GuestActionRequest): Promise<GuestActionResult> {
    if (
      !request ||
      typeof request.leaseId !== "string" ||
      !request.leaseId ||
      typeof request.action !== "object" ||
      request.action === null ||
      typeof request.action.type !== "string"
    ) {
      throw new PersistenceError("validation_failed", "Guest 动作必须包含 leaseId 和 action");
    }
    if (
      request.actionId !== undefined &&
      (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(request.actionId) ||
        request.actionId.length > 128)
    ) {
      throw new PersistenceError("validation_failed", "actionId 格式无效");
    }
    if (
      request.timeoutMs !== undefined &&
      (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 30_000)
    ) {
      throw new PersistenceError("validation_failed", "Guest 动作超时必须为 1～30000 ms");
    }
    const target = await this.target(id);
    return this.leases.executeWithLease(id, request.leaseId, "worker", async () =>
      this.guest.input(target, request.action, request.actionId, request.timeoutMs),
    );
  }

  async uploadFile(
    id: string,
    input: {
      sourcePath: string;
      guestPath: string;
      sha256: string;
      sizeBytes: number;
      maxBytes?: number;
      projectId?: string;
    },
  ): Promise<{ path: string; sizeBytes: number; sha256: string }> {
    if ((await this.vms.getRecord(id)).targetKind === "ssh") {
      if (!this.sshFiles) throw new PersistenceError("unavailable", "SSH 文件传输服务未配置");
      const ctx = await this.sshFiles.contextForFileTransfer(id, input.projectId);
      return this.sshFiles.uploadLocalFile(id, {
        sourcePath: input.sourcePath,
        guestPath: input.guestPath,
        workspaceRoot: ctx.workspaceRoot,
        allowedRoots: ctx.allowedRoots,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      });
    }
    const target = await this.target(id);
    await this.requireFileTransfer(target);
    return this.guest.uploadFile(target, input);
  }

  async downloadFile(
    id: string,
    input: {
      guestPath: string;
      destination: string;
      sha256: string;
      sizeBytes: number;
      maxBytes: number;
      projectId?: string;
    },
  ): Promise<{ sizeBytes: number; sha256: string }> {
    if ((await this.vms.getRecord(id)).targetKind === "ssh") {
      if (!this.sshFiles) throw new PersistenceError("unavailable", "SSH 文件传输服务未配置");
      const ctx = await this.sshFiles.contextForFileTransfer(id, input.projectId);
      return this.sshFiles.downloadRemoteFile(id, {
        guestPath: input.guestPath,
        destination: input.destination,
        workspaceRoot: ctx.workspaceRoot,
        allowedRoots: ctx.allowedRoots,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        maxBytes: input.maxBytes,
      });
    }
    const target = await this.target(id);
    await this.requireFileTransfer(target);
    return this.guest.downloadFile(target, input);
  }

  /**
   * Task file exchange was added without changing the 0.1.0 wire protocol.
   * Old Guest Agents answer /v1/files/* with 404, so check the capability bit
   * first and fail with an actionable upgrade message instead of a bare HTTP
   * error that would only surface as an opaque Worker failure.
   */
  private async requireFileTransfer(target: GuestTarget): Promise<void> {
    let capabilities: GuestAgentCapabilities;
    try {
      capabilities = await this.guest.capabilities(target);
    } catch (error) {
      if (error instanceof PersistenceError && /HTTP 404\b/.test(error.message)) {
        throw fileTransferUnsupportedError();
      }
      throw error;
    }
    if (capabilities?.fileTransfer !== true) {
      throw fileTransferUnsupportedError();
    }
  }

  private async target(id: string): Promise<GuestTarget> {
    const vm = await this.vms.getRecord(id);
    if (vm.targetKind === "ssh") {
      throw new PersistenceError(
        "validation_failed",
        "SSH 远程主机不使用 Guest Agent 或图形桌面通道，请使用远程工作区或终端",
      );
    }
    const runtime = await this.supervisor.get(id);
    if (runtime.powerState !== "running") {
      throw new PersistenceError("conflict", "只有运行中的 VM 可以使用 Guest Agent");
    }
    return { hostPort: runtime.guestHostPort, storageRoot: vm.storageRoot };
  }
}

function fileTransferUnsupportedError(): PersistenceError {
  return new PersistenceError(
    "unavailable",
    "Guest Agent 版本过旧，不支持任务文件交换（缺少文件传输能力）；请升级该 VM 的 Guest Agent 或重建使用新版 Guest Agent 的 VM 镜像后重试",
  );
}
