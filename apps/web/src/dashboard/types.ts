export interface RestartRequest {
  targetRoot: string;
  reason: string;
}

export type PendingAction =
  "install" | "rollback" | "rotate" | "cleanup" | "restart" | "stop" | "migrate";
