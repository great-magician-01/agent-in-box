import { Module } from "@nestjs/common";
import { DatabaseService } from "../persistence/database.service";
import { PersistenceModule } from "../persistence/persistence.module";
import { ReplayController } from "./replay.controller";
import { REPLAY_OPTIONS, ReplayService } from "./replay.service";

@Module({
  imports: [PersistenceModule],
  controllers: [ReplayController],
  providers: [
    ReplayService,
    {
      provide: REPLAY_OPTIONS,
      useFactory: (database: DatabaseService) => ({ artifactRoot: database.layout.artifacts }),
      inject: [DatabaseService],
    },
  ],
  exports: [ReplayService],
})
export class ReplayModule {}
