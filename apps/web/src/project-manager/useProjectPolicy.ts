/* eslint-disable react-hooks/set-state-in-effect -- selected server records initialize edit forms */
import { useEffect, useRef, useState } from "react";
import type { ComputerActionType, CuaPolicyView, ProjectDetail } from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";

interface UseProjectPolicyInput {
  detail: ProjectDetail | null;
  run<T>(
    action: () => Promise<T>,
    reportError?: (message: string | null) => void,
  ): Promise<T | null>;
  setErrorMessage(message: string | null): void;
}

/** Loads the project's Computer Use policy and owns its edit form. */
export function useProjectPolicy({ detail, run, setErrorMessage }: UseProjectPolicyInput) {
  const [policyView, setPolicyView] = useState<CuaPolicyView | null>(null);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyMaxSteps, setPolicyMaxSteps] = useState("80");
  const [policyMinutes, setPolicyMinutes] = useState("15");
  const [policyApproval, setPolicyApproval] = useState<ComputerActionType[]>([]);
  const [policyHosts, setPolicyHosts] = useState("");
  const [policyRoots, setPolicyRoots] = useState("/home, /tmp, C:\\Users");
  const loadedPolicyProjectId = useRef<string | null>(null);

  useEffect(() => {
    if (!detail) {
      loadedPolicyProjectId.current = null;
      setPolicyView(null);
      setPolicyLoading(false);
      return;
    }
    if (loadedPolicyProjectId.current === detail.project.id) return;
    loadedPolicyProjectId.current = detail.project.id;
    let active = true;
    setPolicyLoading(true);
    void api
      .projectPolicy(detail.project.id)
      .then((view) => {
        if (!active) return;
        setPolicyView(view);
        setPolicyMaxSteps(String(view.policy.maxSteps));
        setPolicyMinutes(String(Math.round(view.policy.maxDurationMs / 60_000)));
        setPolicyApproval(view.policy.approvalActionTypes);
        setPolicyHosts(view.policy.network.allowedHosts.join(", "));
        setPolicyRoots(view.policy.fileExchange.allowedRoots.join(", "));
      })
      .catch((cause: unknown) => {
        if (active) {
          loadedPolicyProjectId.current = null;
          setErrorMessage(errorMessage(cause));
        }
      })
      .finally(() => {
        if (active) setPolicyLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setErrorMessage is the stable useState dispatcher
  }, [detail]);

  async function savePolicy(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail) return;
    const updated = await run(() =>
      api.updateProjectPolicy(detail.project.id, {
        maxSteps: Number(policyMaxSteps),
        maxDurationMs: Number(policyMinutes) * 60_000,
        approvalActionTypes: policyApproval,
        network: {
          allowedHosts: policyHosts
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        },
        fileExchange: {
          allowedRoots: policyRoots
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        },
      }),
    );
    if (updated) setPolicyView(updated);
  }

  function toggleApproval(action: ComputerActionType): void {
    setPolicyApproval((current) =>
      current.includes(action) ? current.filter((value) => value !== action) : [...current, action],
    );
  }

  return {
    policyView,
    policyLoading,
    policyMaxSteps,
    setPolicyMaxSteps,
    policyMinutes,
    setPolicyMinutes,
    policyApproval,
    policyHosts,
    setPolicyHosts,
    policyRoots,
    setPolicyRoots,
    savePolicy,
    toggleApproval,
  };
}
