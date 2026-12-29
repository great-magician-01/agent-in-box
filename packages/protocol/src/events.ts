// Domain event payload catalog and envelope.

import type { Id, IsoTimestamp, TaskStatus, VmPowerState } from "./common";
// Type-only, so the barrel stays the single source of the version literal.
import type { ProtocolVersion } from "./index";
import type { TaskRecord } from "./records";
import type { WorkerArchiveSource } from "./workers";
import type { RouterStatus } from "./router";
import type { BotIdentityRole, BotPlatform, BotTurnStatus } from "./bots";

export interface DomainEventPayloads {
  "task.created": { task: TaskRecord };
  "task.status_changed": { taskId: Id; from: TaskStatus; to: TaskStatus };
  "task.priority_changed": { taskId: Id; from: number; to: number };
  "task.human_verification_requested": {
    taskId: Id;
    verificationId: Id;
    workerId: Id;
    vmId: Id;
    reason: string;
    screenshotId: Id;
  };
  "task.human_verification_resolved": {
    taskId: Id;
    verificationId: Id;
    resolvedBy: string;
    note: string | null;
  };
  "project.changed": { projectId: Id; action: string };
  "worker.archived": {
    workerId: Id;
    summaryRef: string | null;
    archiveId?: Id;
    source?: WorkerArchiveSource;
  };
  "worker.resumed": {
    workerId: Id;
    restoreMode: "native" | "summary";
    archiveId?: Id;
    notice?: string | null;
  };
  "router.status_changed": {
    conversationId: Id;
    status: RouterStatus;
    error?: string | null;
  };
  "router.message": {
    conversationId: Id;
    messageId: Id;
    role: "user" | "assistant";
  };
  "router.tool_call": {
    conversationId: Id;
    toolName: string;
    status: "ok" | "error";
  };
  "vm.power_changed": { vmId: Id; from: VmPowerState; to: VmPowerState };
  "vm.control_changed": {
    vmId: Id;
    from: "idle" | "ai" | "human";
    to: "idle" | "ai" | "human";
    leaseId: Id | null;
  };
  "bot.connected": { platform: "feishu" | "qq" };
  "bot.disconnected": { platform: "feishu" | "qq"; reason: string };
  "bot.account_changed": { accountId: Id; platform: BotPlatform; action: string };
  "bot.ingress_received": {
    accountId: Id;
    platform: BotPlatform;
    eventId: string;
    conversationId: string;
  };
  "bot.ingress_failed": {
    accountId: Id;
    platform: BotPlatform;
    eventId: string;
    error: string;
  };
  "bot.message_sent": { accountId: Id; platform: BotPlatform; conversationId: string };
  "bot.identity_bound": { platform: BotPlatform; platformUserId: string; role: BotIdentityRole };
  "bot.turn_finished": {
    accountId: Id;
    platform: BotPlatform;
    turnId: Id;
    status: BotTurnStatus;
  };
}

export type DomainEventType = keyof DomainEventPayloads;

export interface DomainEvent<T extends DomainEventType = DomainEventType> {
  id: number;
  type: T;
  eventVersion: 1;
  occurredAt: IsoTimestamp;
  protocolVersion: ProtocolVersion;
  projectId?: Id;
  taskId?: Id;
  workerId?: Id;
  vmId?: Id;
  payload: DomainEventPayloads[T];
}
