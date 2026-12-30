import { WorkerRpcClient } from "@agent-in-box/agent-runtime";
import type { WorkerGuestConnection, WorkerGuestTarget, WorkerRuntimeOptions } from "./types";

/** Builds the Guest RPC client factory unless a test injected one. */
export function createConnectionFactory(
  options: WorkerRuntimeOptions,
): (target: WorkerGuestTarget) => WorkerGuestConnection {
  if (options.connectorFactory) return options.connectorFactory;
  return (target) =>
    new WorkerRpcClient({
      baseUrl: `http://${
        target.host ?? process.env.AGENT_IN_BOX_GUEST_LOOPBACK_HOST?.trim() ?? "127.0.0.2"
      }:${target.hostPort}`,
      tokenFile:
        target.tokenFile ??
        process.env.AGENT_IN_BOX_WORKER_TOKEN_FILE?.trim() ??
        `${target.storageRoot}/worker-rpc.token`,
    });
}
