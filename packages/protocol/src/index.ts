/**
 * Wire contracts shared by the control plane, web UI, desktop shell and workers.
 * These types describe serialized data only; business rules live in @agent-in-box/domain.
 */

export const PROTOCOL_VERSION = "0.1.0" as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

/**
 * Guest Agent RPC. The transport is a loopback or host-only channel; the payloads
 * intentionally contain no host paths or credentials.
 */
export const GUEST_PROTOCOL_VERSION = "0.1.0" as const;

export * from "./common";
export * from "./records";
export * from "./events";
export * from "./api";
export * from "./guest";
export * from "./vm-lifecycle";
export * from "./host";
export * from "./settings";
export * from "./diagnostics";
export * from "./storage";
export * from "./desktop";
export * from "./project-backups";
export * from "./projects";
export * from "./computer-use";
export * from "./workers";
export * from "./router";
export * from "./bots";
export * from "./models";
export * from "./local-auth";
export * from "./notifications";
export * from "./task-rules";
export * from "./replay";
export * from "./ssh";
export * from "./agent-profiles";
export * from "./offline-completion";
export * from "./agent-routing";
export * from "./router-governance";
