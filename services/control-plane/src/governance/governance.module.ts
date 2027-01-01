import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { RouterDecisionRepository } from "../persistence/repositories/router-decision-repository";
import { RouterEventRepository } from "../persistence/repositories/router-event-repository";
import { RouterPrincipleRepository } from "../persistence/repositories/router-principle-repository";
import { TaskAcceptanceRepository } from "../persistence/repositories/task-acceptance-repository";
import { TaskDecisionRequestRepository } from "../persistence/repositories/task-decision-request-repository";
import { TaskHandoffRepository } from "../persistence/repositories/task-handoff-repository";
import { AcceptanceService } from "./acceptance.service";
import { DecisionRequestService } from "./decision-request.service";
import { DecisionService } from "./decision.service";
import {
  RouterDecisionController,
  RouterEventController,
  RouterPrincipleController,
  TaskDecisionController,
  TaskGovernanceController,
} from "./governance.controller";
import { HandoffService } from "./handoff.service";
import { PrincipleService } from "./principle.service";
import { RouterEventService } from "./router-event.service";

@Module({
  imports: [PersistenceModule],
  controllers: [
    RouterPrincipleController,
    RouterDecisionController,
    RouterEventController,
    TaskGovernanceController,
    TaskDecisionController,
  ],
  providers: [
    RouterPrincipleRepository,
    RouterDecisionRepository,
    TaskAcceptanceRepository,
    TaskDecisionRequestRepository,
    TaskHandoffRepository,
    RouterEventRepository,
    PrincipleService,
    DecisionService,
    DecisionRequestService,
    AcceptanceService,
    HandoffService,
    RouterEventService,
  ],
  exports: [
    PrincipleService,
    DecisionService,
    DecisionRequestService,
    AcceptanceService,
    HandoffService,
    RouterEventService,
  ],
})
export class GovernanceModule {}
