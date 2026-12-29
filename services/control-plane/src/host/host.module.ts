import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { HostController } from "./host.controller";
import { HOST_INSPECTION_OPTIONS, HostInspectionService } from "./host-inspection.service";

@Module({
  imports: [PersistenceModule],
  controllers: [HostController],
  providers: [{ provide: HOST_INSPECTION_OPTIONS, useValue: {} }, HostInspectionService],
  exports: [HostInspectionService],
})
export class HostModule {}
