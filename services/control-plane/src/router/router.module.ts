import { Module } from "@nestjs/common";
import { AgentProfileModule } from "../agents/agent-profile.module";
import { GovernanceModule } from "../governance/governance.module";
import { ModelsModule } from "../models/models.module";
import { PersistenceModule } from "../persistence/persistence.module";
import { SettingsModule } from "../settings/settings.module";
import { WorkerModule } from "../workers/worker.module";
import { RouterController } from "./router.controller";
import { RouterAutonomyService } from "./router-autonomy.service";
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
  ],
  controllers: [RouterController],
  providers: [
    RouterToolService,
    RouterToolBrokerService,
    RouterRuntimeService,
    RouterAutonomyService,
  ],
  exports: [RouterRuntimeService, RouterToolService],
})
export class RouterModule {}
