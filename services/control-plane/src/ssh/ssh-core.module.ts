import { Module } from "@nestjs/common";
import { PersistenceModule } from "../persistence/persistence.module";
import { SettingsModule } from "../settings/settings.module";
import { ModelsModule } from "../models/models.module";
import {
  DEFAULT_WORKSPACE_BROKER_PORT,
  SSH_OPTIONS,
  SSH_WORKSPACE_BROKER_OPTIONS,
  type WorkspaceBrokerServerOptions,
} from "./tokens";
import { SshCredentialCipher } from "./ssh-credential-cipher";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshProfileService } from "./ssh-profile.service";
import { SshConnectionManager } from "./ssh-connection-manager";
import { SshFileTransferService } from "./ssh-file-transfer.service";
import { SshRemoteRuntimeInstaller } from "./ssh-remote-runtime-installer";
import { SshTunnelService } from "./ssh-tunnel.service";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";

export function defaultWorkspaceBrokerServerOptions(): WorkspaceBrokerServerOptions {
  const rawPort = Number(process.env.AGENT_IN_BOX_WORKSPACE_BROKER_PORT);
  return {
    host: process.env.AGENT_IN_BOX_WORKSPACE_BROKER_HOST?.trim() || "127.0.0.1",
    port:
      Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535
        ? rawPort
        : DEFAULT_WORKSPACE_BROKER_PORT,
  };
}

@Module({
  imports: [PersistenceModule, SettingsModule, ModelsModule],
  providers: [
    { provide: SSH_OPTIONS, useFactory: (): Record<string, never> => ({}) },
    { provide: SSH_WORKSPACE_BROKER_OPTIONS, useFactory: defaultWorkspaceBrokerServerOptions },
    SshCredentialCipher,
    SshKnownHostService,
    SshProfileService,
    SshConnectionManager,
    SshFileTransferService,
    SshRemoteRuntimeInstaller,
    SshTunnelService,
    SshTargetRuntimeService,
  ],
  exports: [
    SSH_OPTIONS,
    SSH_WORKSPACE_BROKER_OPTIONS,
    SshCredentialCipher,
    SshKnownHostService,
    SshProfileService,
    SshConnectionManager,
    SshFileTransferService,
    SshRemoteRuntimeInstaller,
    SshTunnelService,
    SshTargetRuntimeService,
  ],
})
export class SshCoreModule {}
