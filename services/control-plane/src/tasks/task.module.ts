import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { ResourceModule } from "../resources/resources.module";
import { TaskController } from "./task.controller";
import { TaskFileModule } from "./task-file.module";

@Module({
  imports: [PersistenceModule, ResourceModule, TaskFileModule],
  controllers: [TaskController],
})
export class TaskModule {}
