import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { SshPrecheckCheck } from "@agent-in-box/protocol";
import type { SshPrepareFlowStep } from "./sshConnectFlow";

export function SshPrepareStepsChecklist({
  steps,
}: {
  steps: SshPrepareFlowStep[];
}): React.JSX.Element {
  return (
    <ul className="ssh-prepare-steps stack" data-testid="ssh-prepare-steps">
      {steps.map((step) => (
        <li key={step.id} className="flex wrap" style={{ alignItems: "center", gap: 6 }}>
          <CheckCircle2 className="ok-line" aria-hidden="true" />
          <strong>{step.label}</strong>
          {step.detail ? <span className="muted xs">· {step.detail}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function SshPrecheckChecksList({
  checks,
}: {
  checks: SshPrecheckCheck[];
}): React.JSX.Element {
  return (
    <ul className="ssh-precheck-list stack" aria-label="部署预检结果">
      {checks.map((check) => (
        <li key={check.id} className="small">
          <span className={check.ok ? "ok-line" : "error-line"}>
            {check.ok ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
            {` ${check.label}（${check.ok ? "通过" : "未通过"}）`}
          </span>
          <div className="muted xs">{check.detail}</div>
        </li>
      ))}
    </ul>
  );
}
