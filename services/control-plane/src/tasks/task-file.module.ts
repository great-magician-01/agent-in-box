import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { VmModule } from "../vms/vm.module";
import { TaskFileService } from "./task-file.service";

@Module({
  imports: [PersistenceModule, VmModule],
  providers: [TaskFileService],
  exports: [TaskFileService],
})
export class TaskFileModule {}
