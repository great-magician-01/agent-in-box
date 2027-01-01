import { Module } from "@nestjs/common";
import { AgentProfileModule } from "../agents/agent-profile.module";
import { AgentProfileService } from "../agents/agent-profile.service";
import { GovernanceModule } from "../governance/governance.module";
import { HostModule } from "../host/host.module";
import { HostInspectionService } from "../host/host-inspection.service";
import { ImageModule } from "../images/image.module";
import { ImageService } from "../images/image.service";
import { ModelsModule } from "../models/models.module";
import { PersistenceModule } from "../persistence/persistence.module";
import { ProjectModule } from "../projects/project.module";
import { ProjectService } from "../projects/project.service";
import { ResourceModule } from "../resources/resources.module";
import { ResourceManagerService } from "../resources/resource-manager.service";
import { SettingsModule } from "../settings/settings.module";
import { SshCoreModule } from "../ssh/ssh-core.module";
import { SshFileTransferService } from "../ssh/ssh-file-transfer.service";
import { SshKnownHostService } from "../ssh/ssh-known-hosts";
import { SshProfileService } from "../ssh/ssh-profile.service";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { VmModule } from "../vms/vm.module";
import { GuestService } from "../vms/guest.service";
import { VmService } from "../vms/vm.service";
import { WorkerModule } from "../workers/worker.module";
import { RouterController } from "./router.controller";
import { RouterAutonomyService } from "./router-autonomy.service";
import {
  ROUTER_ENVIRONMENT_TOOL_DEPS,
  type RouterEnvironmentToolDeps,
} from "./router-environment-tools";
import { RouterRuntimeService } from "./router-runtime.service";
import { RouterToolBrokerService } from "./router-tool-broker.service";
import { RouterToolService } from "./router-tool.service";

@Module({
  imports: [
    PersistenceModule,
    ModelsModule,
    WorkerModule,
    SettingsModule,
    GovernanceModule,
    AgentProfileModule,
    VmModule,
    ProjectModule,
    SshCoreModule,
    ResourceModule,
    HostModule,
    ImageModule,
  ],
  controllers: [RouterController],
  providers: [
    {
      provide: ROUTER_ENVIRONMENT_TOOL_DEPS,
      useFactory: (
        vms: VmService,
        guest: GuestService,
        projects: ProjectService,
        sshProfiles: SshProfileService,
        sshTargets: SshTargetRuntimeService,
        knownHosts: SshKnownHostService,
        sshFiles: SshFileTransferService,
        resources: ResourceManagerService,
        host: HostInspectionService,
        images: ImageService,
        agentProfiles: AgentProfileService,
      ): RouterEnvironmentToolDeps => ({
        vms,
        guest,
        projects,
        sshProfiles,
        sshTargets,
        knownHosts,
        sshFiles,
        resources,
        host,
        images,
        agentProfiles,
      }),
      inject: [
        VmService,
        GuestService,
        ProjectService,
        SshProfileService,
        SshTargetRuntimeService,
        SshKnownHostService,
        SshFileTransferService,
        ResourceManagerService,
        HostInspectionService,
        ImageService,
        AgentProfileService,
      ],
    },
    RouterToolService,
    RouterToolBrokerService,
    RouterRuntimeService,
    RouterAutonomyService,
  ],
  exports: [RouterRuntimeService, RouterToolService],
})
export class RouterModule {}
