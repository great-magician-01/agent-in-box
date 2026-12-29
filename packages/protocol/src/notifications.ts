// Notification center and inbox file contracts.

import type { Id, IsoTimestamp } from "./common";

export const NOTIFICATION_KINDS = [
  "task",
  "approval",
  "worker",
  "vm",
  "resource",
  "router",
  "bot",
  "system",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_SEVERITIES = ["info", "success", "warning", "danger"] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

export interface NotificationRecord {
  id: Id;
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  body: string;
  projectId: Id | null;
  taskId: Id | null;
  vmId: Id | null;
  workerId: Id | null;
  createdAt: IsoTimestamp;
  readAt: IsoTimestamp | null;
  dismissedAt: IsoTimestamp | null;
}

export interface NotificationCenterView {
  items: NotificationRecord[];
  unreadCount: number;
  snapshotAt: IsoTimestamp;
}

export interface InboxFileRecord {
  id: Id;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  projectId: Id | null;
  createdAt: IsoTimestamp;
}

export interface InboxFileListResponse {
  items: InboxFileRecord[];
}
