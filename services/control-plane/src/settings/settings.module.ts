import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { PersistenceModule } from "../persistence/persistence.module";
import { SettingsService } from "./settings.service";

@Module({
  imports: [PersistenceModule, AuthModule],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}
