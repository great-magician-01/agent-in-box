import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from "@nestjs/common";
import type {
  ConversationRecord,
  CreateProjectBackupRequest,
  ImportProjectLocalFilesRequest,
  ImportProjectLocalFilesResult,
  ProjectBackupImpact,
  ProjectBackupRecord,
  ProjectBackupVerifyResult,
  ProjectBindingRequest,
  ProjectBindingUpdateRequest,
  ProjectCreateRequest,
  ProjectDetail,
  ProjectLocalFilesResponse,
  ProjectUpdateRequest,
  ProjectView,
  RestoreProjectBackupRequest,
  SaveProjectDeliverablesRequest,
  SaveProjectDeliverablesResult,
  WorkspaceDirectoryBrowseRequest,
  WorkspaceDirectoryBrowseResult,
  WorkspaceDirectoryCreateRequest,
  WorkspaceDirectoryCreateResult,
  WorkspaceDirectoryPrepareRequest,
  WorkspaceDirectoryPrepareResult,
} from "@agent-in-box/protocol";
import { ProjectBackupService } from "./project-backup.service";
import { ProjectLocalFilesService } from "./project-local-files.service";
import { ProjectService } from "./project.service";
import { TargetWorkspaceService } from "./target-workspace.service";

@Controller("/api/v1/projects")
export class ProjectController {
  constructor(
    private readonly projects: ProjectService,
    private readonly backups: ProjectBackupService,
    private readonly workspace: TargetWorkspaceService,
    private readonly localFiles: ProjectLocalFilesService,
  ) {}

  @Get()
  list(@Query("includeArchived") includeArchived?: string): Promise<ProjectView[]> {
    return this.projects.list(includeArchived === "true");
  }

  @Post()
  create(@Body() input: ProjectCreateRequest): Promise<ProjectDetail> {
    return this.projects.create(input);
  }

  @Get(":id")
  get(@Param("id") id: string): Promise<ProjectDetail> {
    return this.projects.get(id);
  }

  @Patch(":id")
  update(@Param("id") id: string, @Body() input: ProjectUpdateRequest): Promise<ProjectDetail> {
    return this.projects.update(id, input ?? {});
  }

  @Post(":id/archive")
  archive(@Param("id") id: string): Promise<ProjectDetail> {
    return this.projects.setArchived(id, true);
  }

  @Post(":id/restore")
  restore(@Param("id") id: string): Promise<ProjectDetail> {
    return this.projects.setArchived(id, false);
  }

  @Delete(":id")
  delete(@Param("id") id: string): Promise<{ deleted: true; projectId: string }> {
    return this.projects.delete(id);
  }

  @Post(":id/bindings")
  bind(@Param("id") id: string, @Body() input: ProjectBindingRequest): Promise<ProjectDetail> {
    return this.projects.bind(id, input);
  }

  @Patch(":id/bindings/:bindingId")
  updateBinding(
    @Param("id") id: string,
    @Param("bindingId") bindingId: string,
    @Body() input: ProjectBindingUpdateRequest,
  ): Promise<ProjectDetail> {
    return this.projects.updateBinding(id, bindingId, input ?? {});
  }

  @Delete(":id/bindings/:bindingId")
  unbind(@Param("id") id: string, @Param("bindingId") bindingId: string): Promise<ProjectDetail> {
    return this.projects.unbind(id, bindingId);
  }

  @Post(":id/conversations")
  conversation(
    @Param("id") id: string,
    @Body() body: { title?: string },
  ): Promise<ConversationRecord> {
    return this.projects.createConversation(id, body?.title ?? "");
  }

  @Post(":id/targets/:targetId/directories/browse")
  browseTargetDirectories(
    @Param("id") id: string,
    @Param("targetId") targetId: string,
    @Body() body: WorkspaceDirectoryBrowseRequest,
  ): Promise<WorkspaceDirectoryBrowseResult> {
    return this.workspace.browse(id, targetId, body ?? {});
  }

  @Post(":id/targets/:targetId/directories")
  createTargetDirectory(
    @Param("id") id: string,
    @Param("targetId") targetId: string,
    @Body() body: WorkspaceDirectoryCreateRequest,
  ): Promise<WorkspaceDirectoryCreateResult> {
    return this.workspace.createDirectory(id, targetId, body ?? { parentPath: "", name: "" });
  }

  @Post(":id/targets/:targetId/directories/prepare")
  prepareTargetDirectory(
    @Param("id") id: string,
    @Param("targetId") targetId: string,
    @Body() body: WorkspaceDirectoryPrepareRequest,
  ): Promise<WorkspaceDirectoryPrepareResult> {
    return this.workspace.prepareSelected(id, targetId, body ?? { path: "" });
  }

  @Get(":id/local-files")
  listLocalFiles(@Param("id") id: string): Promise<ProjectLocalFilesResponse> {
    return this.localFiles.listLocalFiles(id);
  }

  @Post(":id/local-files/import")
  importLocalFiles(
    @Param("id") id: string,
    @Body() body: ImportProjectLocalFilesRequest,
  ): Promise<ImportProjectLocalFilesResult> {
    return this.localFiles.importLocalFiles(id, body ?? { names: [] });
  }

  @Post(":id/deliverables/save")
  saveDeliverables(
    @Param("id") id: string,
    @Body() body: SaveProjectDeliverablesRequest,
  ): Promise<SaveProjectDeliverablesResult> {
    return this.localFiles.saveDeliverables(id, body ?? { items: [] });
  }

  @Get(":id/backups")
  listBackups(@Param("id") id: string): Promise<ProjectBackupRecord[]> {
    return this.backups.list(id);
  }

  @Post(":id/backups")
  createBackup(
    @Param("id") id: string,
    @Body() body: CreateProjectBackupRequest,
  ): Promise<ProjectBackupRecord> {
    return this.backups.create(id, body ?? {});
  }

  @Get(":id/backups/:backupId/impact")
  backupImpact(
    @Param("id") id: string,
    @Param("backupId") backupId: string,
  ): Promise<ProjectBackupImpact> {
    return this.backups.impact(id, backupId);
  }

  @Post(":id/backups/:backupId/restore")
  restoreBackup(
    @Param("id") id: string,
    @Param("backupId") backupId: string,
    @Body() body: RestoreProjectBackupRequest,
  ): Promise<ProjectBackupRecord> {
    return this.backups.restore(id, backupId, body ?? { confirm: false });
  }

  @Post(":id/backups/:backupId/verify")
  verifyBackup(
    @Param("id") id: string,
    @Param("backupId") backupId: string,
  ): Promise<ProjectBackupVerifyResult> {
    return this.backups.verify(id, backupId);
  }

  @Delete(":id/backups/:backupId")
  deleteBackup(
    @Param("id") id: string,
    @Param("backupId") backupId: string,
  ): Promise<{ deleted: true; backupId: string }> {
    return this.backups.delete(id, backupId);
  }
}
