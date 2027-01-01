import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Res,
} from "@nestjs/common";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Response } from "express";
import type {
  SshHostKeyView,
  SshProfileCreateRequest,
  SshProfileTestResult,
  SshProfileUpdateRequest,
  SshProfileView,
  SshTargetConnectRequest,
  SshTargetCreateRequest,
  SshTargetDisconnectRequest,
  SshTargetInfo,
  SshTargetRebindRequest,
  SshTargetUpdateRequest,
  SshTerminalSession,
  SshTargetEnsureResponse,
  SshWorkspaceCheckRequest,
  SshWorkspaceCheckResult,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { DatabaseService } from "../persistence/database.service";
import { SshProfileService } from "./ssh-profile.service";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshConnectionManager } from "./ssh-connection-manager";
import { SshRemoteRuntimeInstaller } from "./ssh-remote-runtime-installer";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import { WorkspaceExecutionService } from "./workspace-execution.service";
import { SshTerminalService } from "./ssh-terminal.service";
import { VmService } from "../vms/vm.service";

@Controller("/api/v1/ssh")
export class SshController {
  constructor(
    private readonly profiles: SshProfileService,
    private readonly knownHosts: SshKnownHostService,
    private readonly connections: SshConnectionManager,
    private readonly installer: SshRemoteRuntimeInstaller,
    private readonly targets: SshTargetRuntimeService,
    private readonly workspace: WorkspaceExecutionService,
    private readonly vms: VmService,
    private readonly database: DatabaseService,
  ) {}

  @Get("profiles")
  listProfiles(): Promise<SshProfileView[]> {
    return this.profiles.list();
  }

  @Post("profiles")
  createProfile(@Body() body: SshProfileCreateRequest): Promise<SshProfileView> {
    return this.profiles.create(body);
  }

  @Patch("profiles/:id")
  updateProfile(
    @Param("id") id: string,
    @Body() body: SshProfileUpdateRequest,
  ): Promise<SshProfileView> {
    return this.profiles.update(id, body ?? {});
  }

  @Delete("profiles/:id")
  async deleteProfile(@Param("id") id: string): Promise<{ deleted: true; profileId: string }> {
    const view = await this.profiles.get(id);
    if (view.linkedTargetId) {
      await this.targets
        .disconnect(view.linkedTargetId, { stopRemoteWorker: false, markDesired: true })
        .catch(() => undefined);
    }
    return this.profiles.delete(id);
  }

  @Post("profiles/:id/test")
  @HttpCode(HttpStatus.OK)
  async testProfile(@Param("id") id: string): Promise<SshProfileTestResult> {
    const row = await this.profiles.requireRow(id);
    const startedAt = Date.now();
    try {
      const conn = await this.connections.openDedicatedForProfile(row);
      try {
        const info = await this.installer.preflightOnClient(conn.client);
        const workspacePath = row.default_workspace_path ?? info.homeDir;
        const stateRoot = path.posix.join(info.homeDir, ".agent-in-box");
        const checks = await this.installer.runDeploymentChecks(conn.client, info, {
          workspacePath,
          stateRoot,
          createWorkspace: true,
        });
        const base = this.installer.toTestResult(
          id,
          info,
          Date.now() - startedAt,
          conn.keyType,
          conn.fingerprint,
        );
        const supported = checks.ok && base.supported;
        const warning = supported
          ? null
          : [
              ...(!base.supported && base.warning ? [base.warning] : []),
              ...checks.failures.filter((f) => !base.warning || !f.startsWith("系统平台兼容：")),
            ].join("；") || "远端环境暂未满足部署条件";
        const result: SshProfileTestResult = {
          ...base,
          supported,
          warning,
          checks: checks.checks,
          workspacePath: checks.workspacePath,
          sftpOk: checks.sftpOk,
          forwardingOk: checks.forwardingOk,
          localBundleReady: checks.localBundleReady,
        };
        // Never record a green "ok" when the platform/prerequisites are unsupported.
        await this.profiles.recordTestResult(
          id,
          supported,
          supported ? "连接与部署预检全部通过" : warning,
        );
        return result;
      } finally {
        conn.client.end();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.profiles.recordTestResult(id, false, message).catch(() => undefined);
      throw error;
    }
  }

  @Post("profiles/:id/ensure-target")
  @HttpCode(HttpStatus.OK)
  async ensureTarget(@Param("id") id: string): Promise<SshTargetEnsureResponse> {
    return this.targets.ensureTargetForProfile(id);
  }

  @Get("host-keys")
  listHostKeys(): Promise<SshHostKeyView[]> {
    return this.knownHosts.list();
  }

  @Post("host-keys/confirm")
  @HttpCode(HttpStatus.OK)
  confirmHostKey(@Body() body?: { challengeId?: string }): Promise<SshHostKeyView> {
    return this.knownHosts.confirmChallenge(body?.challengeId ?? "");
  }

  @Delete("host-keys/:id")
  deleteHostKey(@Param("id") id: string): Promise<{ deleted: true; id: string }> {
    return this.knownHosts.remove(id);
  }

  @Post("targets")
  @HttpCode(HttpStatus.OK)
  async createTarget(@Body() body: SshTargetCreateRequest): Promise<VmInstanceView> {
    if (!body || typeof body.profileId !== "string" || !body.profileId.trim()) {
      throw new PersistenceError("validation_failed", "必须提供 profileId");
    }
    const ensured = await this.targets.ensureTargetForProfile(body.profileId.trim(), {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.defaultWorkspacePath !== undefined
        ? { defaultWorkspacePath: body.defaultWorkspacePath ?? "" }
        : {}),
    });
    if (!ensured.created) {
      throw new PersistenceError(
        "conflict",
        "该连接档案已经关联执行目标（未修改目标现有名称或目录）；请在目标列表中查看或调整设置",
        { reason: "ssh_target_exists", targetId: ensured.targetId },
      );
    }
    return this.vms.get(ensured.targetId);
  }

  @Get("targets")
  async listTargets(): Promise<SshTargetInfo[]> {
    const ids = await this.targets.listTargetIds();
    return Promise.all(ids.map((id) => this.targets.getInfo(id)));
  }

  @Get("targets/:id")
  async getTarget(@Param("id") id: string): Promise<SshTargetInfo> {
    return this.targets.getInfo(id);
  }

  @Post("targets/:id/connect")
  @HttpCode(HttpStatus.OK)
  async connectTarget(
    @Param("id") id: string,
    @Body() body?: SshTargetConnectRequest,
  ): Promise<SshTargetInfo> {
    if (body !== undefined && (typeof body !== "object" || body === null)) {
      throw new PersistenceError("validation_failed", "连接参数必须是对象");
    }
    if (body?.background === true) {
      return this.targets.requestConnect(id, body.retry === true ? { force: true } : {});
    }
    return this.targets.start(id, body?.retry === true ? { force: true } : {});
  }

  @Post("targets/:id/disconnect")
  @HttpCode(HttpStatus.OK)
  async disconnectTarget(
    @Param("id") id: string,
    @Body() body?: SshTargetDisconnectRequest,
  ): Promise<SshTargetInfo> {
    if (body !== undefined && (typeof body !== "object" || body === null)) {
      throw new PersistenceError("validation_failed", "断开参数必须是对象");
    }
    await this.targets.disconnect(id, {
      stopRemoteWorker: body?.stopRemoteWorker !== false,
      markDesired: true,
    });
    return this.targets.getInfo(id);
  }

  @Post("targets/:id/workspace")
  @HttpCode(HttpStatus.OK)
  async checkTargetWorkspace(
    @Param("id") id: string,
    @Body() body?: SshWorkspaceCheckRequest,
  ): Promise<SshWorkspaceCheckResult> {
    if (body !== undefined && (typeof body !== "object" || body === null)) {
      throw new PersistenceError("validation_failed", "目录检查参数必须是对象");
    }
    return this.targets.ensureWorkspaceReady(id, body?.path, {
      create: body?.create !== false,
    });
  }

  @Patch("targets/:id")
  async updateTarget(
    @Param("id") id: string,
    @Body() body: SshTargetUpdateRequest,
  ): Promise<VmInstanceView> {
    await this.targets.updateConfig(id, body ?? {});
    return this.vms.get(id);
  }

  @Post("targets/:id/rebind")
  @HttpCode(HttpStatus.OK)
  async rebindTarget(
    @Param("id") id: string,
    @Body() body: SshTargetRebindRequest,
  ): Promise<VmInstanceView> {
    if (!body || typeof body.profileId !== "string" || !body.profileId.trim()) {
      throw new PersistenceError("validation_failed", "必须提供新的 profileId");
    }
    await this.targets.rebindProfile(id, body.profileId.trim());
    return this.vms.get(id);
  }

  @Get("downloads/:id/content")
  async downloadPulledFile(@Param("id") id: string, @Res() response: Response): Promise<void> {
    const { row, hostPath } = await this.workspace.listTransferForDownload(id);
    const allowedRoot = path.resolve(this.database.layout.root, "remote-downloads") + path.sep;
    const resolved = path.resolve(hostPath);
    if (!resolved.startsWith(allowedRoot)) {
      throw new PersistenceError("forbidden", "下载文件路径越界");
    }
    const info = await lstat(resolved).catch(() => null);
    const expectedSize = Number(row.size_bytes);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== expectedSize) {
      throw new PersistenceError("not_found", "下载文件已不存在或大小不一致");
    }
    const rawName = String(row.file_name ?? "download.bin");
    const asciiName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "download.bin";
    response.setHeader("Content-Type", "application/octet-stream");
    response.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(rawName)}`,
    );
    response.setHeader("Content-Length", String(info.size));
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    await pipeline(createReadStream(resolved), response);
  }
}

@Controller("/api/v1/vms")
export class SshTerminalController {
  constructor(private readonly terminals: SshTerminalService) {}

  @Post(":id/terminal/sessions")
  @HttpCode(HttpStatus.OK)
  openTerminal(
    @Param("id") id: string,
    @Body() body?: { cols?: number; rows?: number },
  ): Promise<SshTerminalSession> {
    if (body?.cols !== undefined && typeof body.cols !== "number") {
      throw new PersistenceError("validation_failed", "cols 必须是数字");
    }
    if (body?.rows !== undefined && typeof body.rows !== "number") {
      throw new PersistenceError("validation_failed", "rows 必须是数字");
    }
    return this.terminals.openSession(id, {
      ...(body?.cols !== undefined ? { cols: body.cols } : {}),
      ...(body?.rows !== undefined ? { rows: body.rows } : {}),
    });
  }
}
