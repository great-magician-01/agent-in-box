import type { HostCheck } from "@agent-in-box/protocol";
import { AlertTriangle, CircleCheck, XCircle } from "lucide-react";

export function HostCheckIcon({ status }: { status: HostCheck["status"] }): React.JSX.Element {
  if (status === "ok") return <CircleCheck />;
  if (status === "error") return <XCircle />;
  return <AlertTriangle />;
}
