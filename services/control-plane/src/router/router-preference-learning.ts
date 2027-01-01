import type {
  RouterPrincipleCreateRequest,
  RouterPrincipleRecord,
  RouterPrincipleScope,
  RouterPrincipleStatus,
} from "@agent-in-box/protocol";

/**
 * Conservative, deterministic preference extraction from human_user messages.
 *
 * Only explicit long-term preference/rule statements qualify; one-off task
 * instructions and pure praise of the current result are ignored. Candidates
 * that would relax irreversible/payment/external/credential safety gates are
 * never proposed, and every candidate goes through PrincipleService.propose()
 * (status = proposed) so the user approves it before it can take effect.
 */

export type PreferenceCategory = "decision" | "acceptance" | "habit" | "environment";

export interface ExtractedPreferenceCandidate {
  statement: string;
  title: string;
  scope: RouterPrincipleScope;
  priority: number;
  category: PreferenceCategory;
  rationale: string;
  sourceExcerpt: string;
}

export interface PreferenceLearningResult {
  proposed: RouterPrincipleRecord[];
  skippedDuplicates: number;
  skippedUnsafe: number;
}

export interface PreferencePrincipleStore {
  list(filter?: {
    statuses?: RouterPrincipleStatus[];
    scopes?: RouterPrincipleScope[];
  }): Promise<RouterPrincipleRecord[]>;
  propose(input: RouterPrincipleCreateRequest): Promise<RouterPrincipleRecord>;
}

const MAX_ANALYZED_CHARS = 4_000;
const MAX_CANDIDATE_STATEMENT_CHARS = 400;
export const MAX_PREFERENCE_PROPOSALS_PER_MESSAGE = 2;

const LONG_TERM_PATTERN =
  /(以后|今后|往后|长期|永远|一律|总是|每次都|每次|默认(?:都|先|用|选|按|不)|原则上|记住|请一直|始终|我的偏好|我一向|一贯|我喜欢|我习惯|我更习惯|我倾向|我更倾向|我偏好|我更偏好|我更看重|我重视|我不喜欢|我不希望|下次都|from now on|always|i prefer|my preference)/i;

const ONE_OFF_PATTERN =
  /(这次|本次|此次|这一回|这一次|仅此一次|只这一次|临时先|临时按|暂时先|for this task|this time)/i;

const ONE_OFF_OVERRIDE_PATTERN = /(以后|今后|长期|永远|一律|总是|每次|原则上|所有任务|每个项目)/;

const PREFERENCE_VERB_PATTERN =
  /^(?:请|希望|以后|今后)?(?:我喜欢|我习惯|我更习惯|我倾向于|我更倾向于|我偏好|我更偏好|我更看重|我重视|我不喜欢|我不希望)/;

const RULE_DIRECTIVE_PATTERN =
  /(必须|不要再|不要再|别再|不用.{0,6}问我|直接决定|直接定|先.{1,20}再|都要|一律|默认)/;

const QUESTION_PATTERN = /[？?]\s*$|^(为什么|怎么|为何)/;

/** Blocks preferences that would weaken mandatory human approval on risky actions. */
export function isUnsafePreferenceRelaxation(text: string): boolean {
  const compact = text.replace(/\s+/g, "");
  const sensitiveAction =
    /(付款|支付|下单|花钱|订阅|费用|删除|删库|rm\s+-rf|git\s*push|推送|发布|发邮件|发送给|对外|外部服务|凭据|密钥|密码|token|apikey|api_key|网关配置|sudo|提权|系统配置|装卸系统|不可逆|审批权限|安全门禁)/i.test(
      compact,
    );
  const bypassApproval =
    /(不用|不需要|无需|不必|不再|跳过|免去|取消|绕过|自动通过|直接).{0,10}(确认|审批|授权|拍板|同意|过问)|不用.{0,4}问|别问/.test(
      compact,
    );
  if (sensitiveAction && bypassApproval) return true;
  if (/(忽略|无视|绕过).{0,10}(系统提示|安全规则|内置原则|权限边界)/.test(compact)) return true;
  return false;
}

function cleanStatement(raw: string): string {
  return raw
    .trim()
    .replace(/^[-*•]+[.、)\s]*/, "")
    .replace(/^(?:请你|希望你|麻烦你|请)*/, "")
    .replace(/^记住[:：，,]?\s*/, "")
    .replace(/[。；;\s]+$/g, "")
    .trim()
    .slice(0, MAX_CANDIDATE_STATEMENT_CHARS);
}

function classify(statement: string): {
  category: PreferenceCategory;
  scope: RouterPrincipleScope;
  priority: number;
  label: string;
} {
  if (/(验收|证据|完成标准|交付标准|编译通过|测试通过|端到端|实机|功能可用)/.test(statement)) {
    return { category: "acceptance", scope: "acceptance", priority: 35, label: "验收标准" };
  }
  if (/(成本|费用|省钱|便宜|预算|token|额度|性价比)/i.test(statement)) {
    return { category: "decision", scope: "cost", priority: 30, label: "成本偏好" };
  }
  if (/(风险|审批|确认|授权|权限)/.test(statement)) {
    return { category: "decision", scope: "risk", priority: 30, label: "决策偏好" };
  }
  if (/(汇报|提问|问我|通知|打扰|简洁|长话短说|一次.{0,6}(说|讲)|消息|啰嗦)/.test(statement)) {
    return { category: "habit", scope: "communication", priority: 30, label: "工作习惯" };
  }
  if (/(环境|内网|http|https|虚拟机|远程主机|ssh|网关|服务器)/i.test(statement)) {
    return { category: "environment", scope: "general", priority: 20, label: "环境知识" };
  }
  if (/(拆分|并行|并发|调度|复用|worker|agent|模型|顺序|先做|调研)/i.test(statement)) {
    return { category: "habit", scope: "dispatch", priority: 25, label: "工作习惯" };
  }
  return { category: "decision", scope: "general", priority: 20, label: "决策偏好" };
}

function shortTitleSummary(statement: string): string {
  const stripped = statement.replace(/^(以后|今后|长期|原则上|默认)\s*/, "");
  return stripped.length > 28 ? `${stripped.slice(0, 27)}…` : stripped;
}

/**
 * Pure candidate extraction. Conservative by design: returns [] for one-off
 * instructions, questions, ordinary task requests and unsafe relaxations.
 */
export function extractPreferenceCandidates(text: string): ExtractedPreferenceCandidate[] {
  const input = typeof text === "string" ? text.slice(0, MAX_ANALYZED_CHARS) : "";
  if (!input.trim()) return [];
  const clauses = input
    .split(/[\n。！？!?；;]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const candidates: ExtractedPreferenceCandidate[] = [];
  const seenLocal: ExtractedPreferenceCandidate[] = [];

  for (const clause of clauses) {
    if (clause.length < 8 || clause.length > 600) continue;
    if (QUESTION_PATTERN.test(clause) && !PREFERENCE_VERB_PATTERN.test(clause)) continue;

    const hasLongTerm = LONG_TERM_PATTERN.test(clause);
    if (!hasLongTerm) continue;
    if (ONE_OFF_PATTERN.test(clause) && !ONE_OFF_OVERRIDE_PATTERN.test(clause)) continue;

    // Pure praise/approval of a single result is feedback on this outcome, not a rule.
    if (/^(这次|本次|这次结果)/.test(clause) && !RULE_DIRECTIVE_PATTERN.test(clause)) continue;

    const isExplicitPreference = PREFERENCE_VERB_PATTERN.test(clause);
    if (!isExplicitPreference && !RULE_DIRECTIVE_PATTERN.test(clause)) {
      // e.g. "以后再说" / casual "以后有空" chatter without a rule verb.
      continue;
    }

    const statement = cleanStatement(clause);
    if (statement.length < 6) continue;
    if (isUnsafePreferenceRelaxation(statement)) continue;
    if (seenLocal.some((item) => isDuplicateStatement(item.statement, statement))) continue;

    const { category, scope, priority, label } = classify(statement);
    const candidate: ExtractedPreferenceCandidate = {
      statement,
      title: `${label}：${shortTitleSummary(statement)}`,
      scope,
      priority,
      category,
      rationale: `从本人对话中的明确表达识别为${label}候选，待本人批准后生效。`,
      sourceExcerpt: clause.slice(0, 300),
    };
    seenLocal.push(candidate);
    candidates.push(candidate);
  }

  return candidates;
}

export function countUnsafePreferenceRelaxations(text: string): number {
  const input = typeof text === "string" ? text.slice(0, MAX_ANALYZED_CHARS) : "";
  return input
    .split(/[\n。！？!?；;]+/u)
    .map((part) => cleanStatement(part))
    .filter(
      (part) =>
        part.length >= 6 && LONG_TERM_PATTERN.test(part) && isUnsafePreferenceRelaxation(part),
    ).length;
}

export function normalizePreferenceKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .replace(/^(以后|今后|长期|原则上|默认)+/, "");
}

export function isDuplicateStatement(a: string, b: string): boolean {
  const left = normalizePreferenceKey(a);
  const right = normalizePreferenceKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 6 && right.length >= 6) {
    const ratio = Math.min(left.length, right.length) / Math.max(left.length, right.length);
    if (ratio >= 0.6 && (left.includes(right) || right.includes(left))) return true;
  }
  return false;
}

/**
 * Learns candidate long-term principles from ONE trusted human_user message.
 * Caller MUST pass source="human_user" (the runtime enforces this). Never
 * throws for duplicate/proposal races on a single candidate.
 */
export async function learnFromHumanUserMessage(
  store: PreferencePrincipleStore,
  input: { text: string; messageId: string; turnId?: string | null },
): Promise<PreferenceLearningResult> {
  const candidates = extractPreferenceCandidates(input.text);
  const result: PreferenceLearningResult = {
    proposed: [],
    skippedDuplicates: 0,
    skippedUnsafe: countUnsafePreferenceRelaxations(input.text),
  };
  if (candidates.length === 0) return result;

  const existing = await store.list({ statuses: ["active", "proposed"] });
  const acceptedStatements: string[] = [];
  for (const candidate of candidates) {
    if (result.proposed.length >= MAX_PREFERENCE_PROPOSALS_PER_MESSAGE) break;
    const duplicateExisting = existing.some((item) =>
      isDuplicateStatement(item.statement, candidate.statement),
    );
    const duplicateLocal = acceptedStatements.some((statement) =>
      isDuplicateStatement(statement, candidate.statement),
    );
    if (duplicateExisting || duplicateLocal) {
      result.skippedDuplicates += 1;
      continue;
    }
    try {
      const record = await store.propose({
        title: candidate.title,
        statement: candidate.statement,
        scope: candidate.scope,
        priority: candidate.priority,
        rationale: candidate.rationale,
        evidence: [
          {
            source: "human_user",
            messageId: input.messageId,
            turnId: input.turnId ?? null,
            category: candidate.category,
            excerpt: candidate.sourceExcerpt,
          },
        ],
      });
      result.proposed.push(record);
      acceptedStatements.push(candidate.statement);
    } catch {
      // A concurrent proposal or validation race on one candidate must not
      // fail the Router turn or block other candidates.
    }
  }
  return result;
}
