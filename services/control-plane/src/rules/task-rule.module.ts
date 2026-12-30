import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { TaskRuleRepository } from "../persistence/repositories/task-rule-repository";
import { TaskRuleController } from "./task-rule.controller";
import { TaskRuleService } from "./task-rule.service";

@Module({
  imports: [PersistenceModule],
  controllers: [TaskRuleController],
  providers: [TaskRuleRepository, TaskRuleService],
  exports: [TaskRuleService],
})
export class TaskRuleModule {}
