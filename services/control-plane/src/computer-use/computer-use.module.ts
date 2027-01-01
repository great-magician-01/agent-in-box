import { Module } from "@nestjs/common";
import { GovernanceModule } from "../governance/governance.module";
import { HandoffService } from "../governance/handoff.service";
import { PersistenceModule } from "../persistence/persistence.module";
import { SettingsModule } from "../settings/settings.module";
import { VmModule } from "../vms/vm.module";
import { TaskFileModule } from "../tasks/task-file.module";
import { ApprovalService } from "./approval.service";
import { CuaBrokerService } from "./cua-broker.service";
import {
  CuaApprovalController,
  CuaPolicyController,
  CuaTaskController,
  HumanVerificationController,
} from "./cua.controller";
import { CuaExecutionService } from "./cua-execution.service";
import { bindCompletionHandoffs } from "./cua-execution/complete";
import { CuaPolicyService } from "./cua-policy.service";
import { CuaRetentionService } from "./cua-retention.service";
import { CuaTokenService } from "./cua-token.service";

const CUA_COMPLETION_HANDOFFS_BINDING = Symbol("CUA_COMPLETION_HANDOFFS_BINDING");

@Module({
  imports: [PersistenceModule, SettingsModule, VmModule, TaskFileModule, GovernanceModule],
  controllers: [
    CuaTaskController,
    CuaApprovalController,
    CuaPolicyController,
    HumanVerificationController,
  ],
  providers: [
    CuaPolicyService,
    ApprovalService,
    CuaTokenService,
    CuaExecutionService,
    CuaBrokerService,
    CuaRetentionService,
    {
      provide: CUA_COMPLETION_HANDOFFS_BINDING,
      inject: [CuaExecutionService, HandoffService],
      useFactory: (cua: CuaExecutionService, handoffs: HandoffService): boolean => {
        bindCompletionHandoffs(cua.executionDeps(), handoffs);
        return true;
      },
    },
  ],
  exports: [
    CuaPolicyService,
    ApprovalService,
    CuaTokenService,
    CuaExecutionService,
    CuaBrokerService,
  ],
})
export class ComputerUseModule {}
