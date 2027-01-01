import { Module } from "@nestjs/common";
import { ComputerUseModule } from "../computer-use/computer-use.module";
import { ModelsModule } from "../models/models.module";
import { PersistenceModule } from "../persistence/persistence.module";
import { SettingsModule } from "../settings/settings.module";
import { VmModule } from "../vms/vm.module";
import { PluginModule } from "../plugins/plugin.module";
import { TaskFileModule } from "../tasks/task-file.module";
import { WorkerController } from "./worker.controller";
import { WorkerRegistryController } from "./worker-registry.controller";
import { WorkerRegistryService } from "./worker-registry.service";
import { WorkerRuntimeService } from "./worker-runtime.service";
import { SshCoreModule } from "../ssh/ssh-core.module";
import { AgentProfileModule } from "../agents/agent-profile.module";
import { GovernanceModule } from "../governance/governance.module";
import { ResourceModule } from "../resources/resources.module";
import { WorkerTaskProvisioningService } from "./worker-provisioning.service";

@Module({
  imports: [
    PersistenceModule,
    VmModule,
    ModelsModule,
    ComputerUseModule,
    TaskFileModule,
    SettingsModule,
    PluginModule,
    SshCoreModule,
    AgentProfileModule,
    GovernanceModule,
    ResourceModule,
  ],
  controllers: [WorkerController, WorkerRegistryController],
  providers: [WorkerRuntimeService, WorkerRegistryService, WorkerTaskProvisioningService],
  exports: [WorkerRuntimeService, WorkerRegistryService, WorkerTaskProvisioningService],
})
export class WorkerModule {}
