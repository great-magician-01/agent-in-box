import type { HealthResponse, IsoTimestamp } from "@agent-in-box/protocol";
import { PROTOCOL_VERSION } from "@agent-in-box/protocol";

export interface HealthIdentity {
  instanceNonce?: string;
  instanceId?: string;
  instanceProof?: string;
}

export function buildHealthResponse(
  startedAt: Date = new Date(),
  now: Date = new Date(),
  identity: string | HealthIdentity = {},
): HealthResponse {
  const value: HealthIdentity =
    typeof identity === "string" ? { instanceNonce: identity } : identity;
  return {
    status: "ok",
    service: "control-plane",
    protocolVersion: PROTOCOL_VERSION,
    startedAt: startedAt.toISOString() as IsoTimestamp,
    now: now.toISOString() as IsoTimestamp,
    ...(value.instanceNonce ? { instanceNonce: value.instanceNonce } : {}),
    ...(value.instanceId ? { instanceId: value.instanceId } : {}),
    ...(value.instanceProof ? { instanceProof: value.instanceProof } : {}),
  };
}
