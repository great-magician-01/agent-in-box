import { Module } from "@nestjs/common";
import { InboxModule } from "../inbox/inbox.module";
import { PersistenceModule } from "../persistence/persistence.module";
import { SshCoreModule } from "../ssh/ssh-core.module";
import { TaskFileModule } from "../tasks/task-file.module";
import { VmModule } from "../vms/vm.module";
import { ProjectBackupService } from "./project-backup.service";
import { ProjectLocalFilesService } from "./project-local-files.service";
import { ProjectController } from "./project.controller";
import { ProjectService } from "./project.service";
import { TargetWorkspaceService } from "./target-workspace.service";

@Module({
  imports: [PersistenceModule, VmModule, SshCoreModule, InboxModule, TaskFileModule],
  controllers: [ProjectController],
  providers: [
    ProjectService,
    ProjectBackupService,
    TargetWorkspaceService,
    ProjectLocalFilesService,
  ],
  exports: [ProjectService, ProjectBackupService],
})
export class ProjectModule {}
