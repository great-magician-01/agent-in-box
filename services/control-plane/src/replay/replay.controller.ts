import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import type {
  ReplayExportRequest,
  ReplaySensitiveScan,
  TaskReplayView,
} from "@agent-in-box/protocol";
import { ReplayService } from "./replay.service";

@Controller("/api/v1/tasks")
export class ReplayController {
  constructor(private readonly replay: ReplayService) {}

  /** Read-only replay projection: only SELECTs and file reads occur. */
  @Get(":id/replay")
  view(@Param("id") id: string): Promise<TaskReplayView> {
    return this.replay.view(id);
  }

  /** Sensitive-content preflight used by the export dialog before any download. */
  @Get(":id/replay/export/preflight")
  preflight(@Param("id") id: string): Promise<ReplaySensitiveScan> {
    return this.replay.preflight(id);
  }

  /**
   * Generates the offline bundle (replay.html + replay.json +
   * artifact-manifest.json) in memory and returns it as a ZIP download. It does
   * not execute or mutate any task, action, approval or lease.
   */
  @Post(":id/replay/export")
  @HttpCode(HttpStatus.OK)
  async exportTask(
    @Param("id") id: string,
    @Body() body: ReplayExportRequest | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const bundle = await this.replay.export(id, body ?? {});
    response.setHeader("Content-Type", bundle.mimeType);
    response.setHeader("Content-Disposition", `attachment; filename="${bundle.filename}"`);
    response.setHeader("Content-Length", String(bundle.data.byteLength));
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.end(bundle.data);
  }
}
