/**
 * The decision-principles block injected into the Router system prompt is
 * bounded so a long principle list cannot crowd out the base instructions.
 * Later entries are lower priority and are dropped first.
 */
import { buildLoadedSkillsSection, buildSkillCatalogSection } from "./skills";
import type { RouterSkillDefinition } from "./skills";

export const PRINCIPLES_PROMPT_MAX_CHARS = 4000;

/** Pending decision requests are bounded so a long backlog cannot crowd out the prompt. */
export const PENDING_DECISIONS_PROMPT_LIMIT = 20;

export interface RouterPromptInput {
  base: string;
  principles: readonly { id: string; title: string; statement: string }[];
  pendingAcceptance?: readonly { id: string; objective: string }[];
  pendingDecisions?: readonly { id: string; taskId: string; what: string; impact: string }[];
  /** Compact catalog of trusted built-in skills; external host skills stay disabled. */
  includeSkillCatalog?: boolean;
  /** Optional session-initial skill bodies (per-turn skills may also be injected per message). */
  skills?: readonly RouterSkillDefinition[];
  recovered?: string | null;
}

/**
 * Pure assembly of the Router system prompt: base role contract, compact
 * trusted-skill catalog (optional), active decision principles in priority
 * order, lifecycle checklists, optional session skills, and (on recovery) the
 * bounded prior conversation transcript unchanged.
 */
export const AGENT_SELECTION_SECTION = [
  "## 选择 agent",
  "派任务前若不确定用哪个 agent，先用 recommend_agents（可传 requiredCapabilities、vmId）查看候选、打分与理由。",
  "选定后在 create_worker 中指定 agentProfileId。",
].join("\n");

export function buildRouterSystemPrompt(input: RouterPromptInput): string {
  const sections: string[] = [input.base, AGENT_SELECTION_SECTION];
  if (input.principles.length > 0) {
    const lines: string[] = [];
    let used = 0;
    let included = 0;
    for (const principle of input.principles) {
      const line = `- [${principle.id}] ${principle.title}：${principle.statement}`;
      const cost = line.length + (lines.length > 0 ? 1 : 0);
      if (used + cost > PRINCIPLES_PROMPT_MAX_CHARS) break;
      lines.push(line);
      used += cost;
      included += 1;
    }
    const dropped = input.principles.length - included;
    if (dropped > 0) {
      lines.push(`- （其余 ${dropped} 条原则未注入，可用 list_principles 查看）`);
    }
    sections.push(`## 决策原则\n${lines.join("\n")}`);
  }
  if (input.pendingAcceptance && input.pendingAcceptance.length > 0) {
    const lines = input.pendingAcceptance.map((task) => `- [${task.id}] ${task.objective}`);
    sections.push(
      [
        "## 待验收任务",
        "以下任务已由 Worker 提交完成并通过基础证据核验，等待你按验收标准审查（Worker 自报完成不等于任务完成）：",
        ...lines,
        "请逐个调用 get_task_acceptance 查看验收标准与证据，先用 record_acceptance_results 记录每条标准的核验结果，再调用 review_task 给出 accepted，或给出 rejected 并列出具体缺口（附 reworkInstruction 返工）。",
        "不可达硬规则：证据暂时不可达不等于工作未完成或验收失败。若 completion/result 中 unreachable=true、证据仍在退避核验或目标暂时不可达，必须保持待验收等待恢复，不得给出 rejected，也不得触发 retry_task / follow_up_task / 重派等返工。",
      ].join("\n"),
    );
  }
  if (input.pendingDecisions && input.pendingDecisions.length > 0) {
    const included = input.pendingDecisions.slice(0, PENDING_DECISIONS_PROMPT_LIMIT);
    const lines = included.map(
      (decision) =>
        `- [${decision.id}] 任务 ${decision.taskId}：${decision.what}（影响：${decision.impact}）`,
    );
    const dropped = input.pendingDecisions.length - included.length;
    if (dropped > 0) {
      lines.push(`- （其余 ${dropped} 条待决策事项未注入，可用 list_decisions 查看）`);
    }
    sections.push(
      [
        "## 待决策事项",
        "以下是离线 Worker 暂停下来等待宿主决定的危险动作：",
        ...lines,
        "请调用 list_decisions 查看细节，并用 resolve_decision 批准或拒绝。",
      ].join("\n"),
    );
  }
  if (input.includeSkillCatalog) {
    sections.push(buildSkillCatalogSection());
  }
  if (input.skills && input.skills.length > 0) {
    sections.push(buildLoadedSkillsSection(input.skills));
  }
  if (typeof input.recovered === "string" && input.recovered.length > 0) {
    sections.push(`## Recovered Router conversation\n${input.recovered}`);
  }
  return sections.join("\n\n");
}
