import { useState } from "react";
import { api } from "../api";
import { errorMessage } from "../errorMessage";

export function useDashboardDiagnosticsSettings() {
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [diagnosticsMessage, setDiagnosticsMessage] = useState<string | null>(null);

  async function exportDiagnostics(): Promise<void> {
    setDiagnosticsBusy(true);
    setDiagnosticsMessage(null);
    try {
      const report = await api.diagnostics();
      const blob = new Blob([`${JSON.stringify(report, null, 2)}\n`], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `agent-in-box-diagnostics-${report.generatedAt.replace(/[:.]/g, "-")}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setDiagnosticsMessage("诊断报告已导出。报告可能包含路径和日志片段，请检查后再分享。");
    } catch (error) {
      setDiagnosticsMessage(errorMessage(error));
    } finally {
      setDiagnosticsBusy(false);
    }
  }

  return { diagnosticsBusy, diagnosticsMessage, exportDiagnostics };
}
