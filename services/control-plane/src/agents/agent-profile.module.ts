import { Module } from "@nestjs/common";
import { ModelsModule } from "../models/models.module";
import { PersistenceModule } from "../persistence/persistence.module";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { AgentRoutingDecisionRepository } from "../persistence/repositories/agent-routing-decision-repository";
import { SshCoreModule } from "../ssh/ssh-core.module";
import { VmModule } from "../vms/vm.module";
import { AgentProfileController } from "./agent-profile.controller";
import { AgentProfileService } from "./agent-profile.service";
import { AgentRoutingController } from "./agent-routing.controller";
import { AgentRoutingService } from "./agent-routing.service";

@Module({
  imports: [PersistenceModule, ModelsModule, VmModule, SshCoreModule],
  controllers: [AgentProfileController, AgentRoutingController],
  providers: [
    AgentProfileRepository,
    AgentProfileService,
    AgentRoutingDecisionRepository,
    AgentRoutingService,
  ],
  exports: [AgentProfileService, AgentRoutingService],
})
export class AgentProfileModule {}
