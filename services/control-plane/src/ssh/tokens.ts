import type { ConnectConfig, Client } from "ssh2";

export const SSH_OPTIONS = Symbol("AGENT_IN_BOX_SSH_OPTIONS");
export const SSH_WORKSPACE_BROKER_OPTIONS = Symbol("AGENT_IN_BOX_WORKSPACE_BROKER_OPTIONS");

export const DEFAULT_WORKSPACE_BROKER_PORT = 6724;

export interface SshCoreOptions {
  /** Explicit master key file path (tests/dev). Defaults to <configDir>/ssh-credentials.key or env override. */
  masterKeyFile?: string;
  /** Override ~/.ssh/known_hosts path (tests/dev), or empty string to disable user known_hosts. */
  knownHostsFile?: string;
  /** Path to remote-worker-linux-x64.tar.gz (tests/packaging). */
  bundlePath?: string;
  /** Override OS user known_hosts lookup (defaults to AGENT_IN_BOX_SSH_KNOWN_HOSTS or ~/.ssh/known_hosts). */
  now?: () => Date;
  clientFactory?: (config: ConnectConfig) => Client;
  lookup?: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<Array<{ address: string; family: number }>>;
  /** Max concurrent ops SSH client slots per target (default 4). */
  maxOpsClients?: number;
  /** Skip remote bundle upload requirement in tests using pre-provisioned remote supervisors. */
  skipBundleInstall?: boolean;
  /** Override local ssh-agent socket / named pipe (defaults to SSH_AUTH_SOCK or OpenSSH pipe on Windows). */
  agentSocket?: string;
}

export interface WorkspaceBrokerServerOptions {
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  approvalTimeoutMs?: number;
}
