import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { ComputerUseModule } from "../computer-use/computer-use.module";
import { GovernanceModule } from "../governance/governance.module";
import { TaskFileModule } from "../tasks/task-file.module";
import { VmModule } from "../vms/vm.module";
import { SshCoreModule } from "./ssh-core.module";
import { WorkspaceExecutionService } from "./workspace-execution.service";
import { WorkspaceBrokerService } from "./workspace-broker.service";
import { SshTerminalService } from "./ssh-terminal.service";
import { SshController, SshTerminalController } from "./ssh.controller";

@Module({
  imports: [
    PersistenceModule,
    SshCoreModule,
    ComputerUseModule,
    GovernanceModule,
    TaskFileModule,
    VmModule,
  ],
  controllers: [SshController, SshTerminalController],
  providers: [WorkspaceExecutionService, WorkspaceBrokerService, SshTerminalService],
  exports: [WorkspaceExecutionService, WorkspaceBrokerService, SshTerminalService, SshCoreModule],
})
export class SshModule {}
