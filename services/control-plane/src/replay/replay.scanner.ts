import type {
  ReplaySensitiveCategory,
  ReplaySensitiveFinding,
  ReplaySensitiveScan,
  ReplaySensitiveSeverity,
  TaskReplayView,
} from "@agent-in-box/protocol";

/**
 * Read-only preflight scanner for replay export. Patterns are intentionally
 * conservative: false positives are safer than leaking a credential into a
 * file the user may share. Matches are never echoed back in scan output.
 */
export const REPLAY_SCANNER_VERSION = "replay-sensitive-scan-v1";
export const REPLAY_SCAN_NOTE =
  "已检查文本内容；截图与产物文件只校验哈希，未做 OCR 或二进制内容扫描，导出前请人工确认画面和文件内容。";
export const REPLAY_SCAN_FINDINGS_LIMIT = 200;

interface ScanPattern {
  id: string;
  category: ReplaySensitiveCategory;
  severity: ReplaySensitiveSeverity;
  label: string;
  regex: RegExp;
  replacement: string;
}

/**
 * Order matters: more specific shapes run first so one secret is not reported
 * twice (for example Bearer sk-... or api_key=sk-...). Replacement groups are
 * limited to $1/$2 so expandReplacement stays simple and predictable.
 */
const PATTERNS: ScanPattern[] = [
  {
    id: "private_key_block",
    category: "private_key",
    severity: "high",
    label: "私钥块",
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    id: "aib_access_key",
    category: "credential",
    severity: "high",
    label: "访问密钥",
    regex: /\baib_[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_ACCESS_KEY]",
  },
  {
    id: "anthropic_api_key",
    category: "credential",
    severity: "high",
    label: "API Key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    id: "sk_api_key",
    category: "credential",
    severity: "high",
    label: "API Key",
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    id: "cloud_platform_token",
    category: "credential",
    severity: "high",
    label: "平台令牌",
    regex:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bya29\.[0-9A-Za-z_-]{10,}\b/g,
    replacement: "[REDACTED_TOKEN]",
  },
  {
    id: "authorization_scheme",
    category: "credential",
    severity: "high",
    label: "Authorization 令牌",
    regex: /\b(Bearer|QQBot)\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: "$1 [REDACTED]",
  },
  {
    id: "session_cookie",
    category: "credential",
    severity: "high",
    label: "会话 Cookie",
    regex: /(aib_session=)(?!\[REDACTED)[^;\s,，。；、"'<>]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    id: "url_userinfo",
    category: "credential",
    severity: "high",
    label: "URL 内嵌凭据",
    regex: /(\bhttps?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    replacement: "$1[REDACTED]@",
  },
  {
    id: "url_secret_query",
    category: "credential",
    severity: "high",
    label: "URL 敏感参数",
    regex:
      /([?&](?:access_token|refresh_token|token|key|secret|password|passwd|code|ticket|api_key|apikey)=)(?!\[REDACTED)[^&\s#，。；、,;"'<>]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    id: "key_value_secret",
    category: "credential",
    severity: "high",
    label: "键值对凭据",
    regex:
      /((?:"|')?(?:api[_-]?key|apikey|app[_-]?secret|app[_-]?id|secret|token|authorization|password|passwd|credential|cookie|access[_-]?key|private[_-]?key|client[_-]?secret)(?:"|')?\s*[:=]\s*)(?!\[REDACTED)(?:"[^"]*"|'[^']*'|[^\s,;}，。；、]+)/gi,
    replacement: "$1[REDACTED]",
  },
  {
    id: "one_time_code",
    category: "credential",
    severity: "high",
    label: "验证码/动态码",
    regex:
      /(?<![A-Za-z0-9_])((?:otp|one[- ]time[- ]code|verification[_-]?code|验证码|动态码|校验码)(?:\s*[:=：]\s*|\s+))([A-Za-z0-9_-]{4,})/gi,
    replacement: "$1[REDACTED]",
  },
  {
    id: "email_address",
    category: "personal_contact",
    severity: "medium",
    label: "电子邮箱",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    id: "cn_mobile_phone",
    category: "personal_contact",
    severity: "medium",
    label: "手机号码",
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    replacement: "[REDACTED_PHONE]",
  },
  {
    id: "cn_resident_id",
    category: "personal_contact",
    severity: "medium",
    label: "身份证号候选",
    regex: /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g,
    replacement: "[REDACTED_ID]",
  },
  {
    id: "windows_absolute_path",
    category: "local_path",
    severity: "low",
    label: "本机绝对路径",
    regex: /\b[A-Za-z]:\\[^\s"'<>|]+/g,
    replacement: "[REDACTED_PATH]",
  },
  {
    id: "posix_home_path",
    category: "local_path",
    severity: "low",
    label: "用户目录路径",
    regex: /(?<![\w.])\/(?:Users|home)\/[^\s"'<>)]+/g,
    replacement: "[REDACTED_PATH]",
  },
  {
    id: "file_url",
    category: "local_path",
    severity: "low",
    label: "file:// 路径",
    regex: /\bfile:\/\/[^\s"'<>]+/g,
    replacement: "[REDACTED_PATH]",
  },
];

const SEVERITY_RANK: Record<ReplaySensitiveSeverity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Structured payloads (task.result, action snapshots) can carry secrets as
 * object properties, where the value alone ("abc") is not detectable. Keep
 * plural telemetry counters such as inputTokens/outputTokens out of this match.
 */
const SENSITIVE_OBJECT_KEY =
  /(?:^|[_-])(?:secret|token|api[_-]?key|apikey|password|passwd|authorization|cookie|credential|private[_-]?key)$|^(?:apiKey|accessKey|privateKey|clientSecret|appSecret|accessToken|refreshToken|authToken|sessionToken)$/i;

/** Structural identifiers, timestamps and counts stay verbatim in exports. */
const STRUCTURAL_KEY =
  /^(?:id|[a-z][A-Za-z0-9]*Id|.*Sha256|.*At|schemaVersion|readOnly|productVersion|status|kind|type|role|mode|telemetry|scope|target|actionType|screenshotKind|executionAttempt|durationMs|sizeBytes|width|height|dpi|scaleFactor|requestCount|completedCount|failedCount|cancelledCount|inputTokens|outputTokens|priority|attemptCount)$/;

interface RawMatch {
  pattern: ScanPattern;
  start: number;
  end: number;
  value: string;
  replacementText: string;
}

function expandReplacement(replacement: string, match: RegExpExecArray): string {
  return replacement.replace(/\$(\d)/g, (_token, group: string) => match[Number(group)] ?? "");
}

function isRedactedPlaceholder(value: unknown): boolean {
  return typeof value === "string" && /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(value);
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Returns every non-overlapping match for one string, highest-priority pattern first. */
function collectMatches(text: string): RawMatch[] {
  const claimed: Array<[number, number]> = [];
  const matches: RawMatch[] = [];
  for (const pattern of PATTERNS) {
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      const start = match.index;
      const end = start + match[0].length;
      const overlaps = claimed.some(([from, to]) => start < to && end > from);
      if (!overlaps) {
        claimed.push([start, end]);
        matches.push({
          pattern,
          start,
          end,
          value: match[0],
          replacementText: expandReplacement(pattern.replacement, match),
        });
      }
    }
  }
  return matches.sort((left, right) => left.start - right.start);
}

/**
 * Builds context from text where every detected match is already replaced by a
 * marker, so a 24-character window can never expose part of an adjacent secret.
 */
function previewFor(text: string, matches: RawMatch[], index: number): string {
  const marker = (position: number): string => `\u0000${position}\u0000`;
  let assembled = "";
  let last = 0;
  for (let item = 0; item < matches.length; item += 1) {
    const match = matches[item];
    if (!match) continue;
    assembled += text.slice(last, match.start) + marker(item);
    last = match.end;
  }
  assembled += text.slice(last);
  const ownMarker = marker(index);
  const position = assembled.indexOf(ownMarker);
  if (position < 0) return "[REDACTED]";
  const start = Math.max(0, position - 24);
  const end = Math.min(assembled.length, position + ownMarker.length + 24);
  const preview = normalizeText(
    assembled
      .slice(start, end)
      .replace(/\u0000\d*\u0000?/g, "[REDACTED]")
      .replace(/\d*\u0000/g, "[REDACTED]"),
  );
  return preview.length > 120 ? `${preview.slice(0, 119)}…` : preview;
}

function readableReplacement(pattern: ScanPattern): string {
  const stripped = pattern.replacement.replace(/\$\d/g, "").trim();
  return stripped || "[REDACTED]";
}

/** Free-form payload objects are scanned/redacted at every key, even key names that look structural. */
function isFreeformField(path: string, key: string): boolean {
  if (key === "result" && (path === "task" || /^actions\[\d+\]$/.test(path))) return true;
  if (key === "action" && /^(?:actions|approvals)\[\d+\]$/.test(path)) return true;
  return false;
}

function pathSegment(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

interface WalkState {
  scannedStrings: number;
  findings: ReplaySensitiveFinding[];
  counts: {
    total: number;
    high: number;
    medium: number;
    low: number;
    byCategory: Record<ReplaySensitiveCategory, number>;
  };
}

function scanString(state: WalkState, text: string, path: string, entryId: string | null): void {
  state.scannedStrings += 1;
  const matches = collectMatches(text);
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (!match) continue;
    const { pattern } = match;
    state.counts.total += 1;
    state.counts[pattern.severity] += 1;
    state.counts.byCategory[pattern.category] += 1;
    // Keep memory bounded for pathological inputs while still counting all matches.
    if (state.findings.length >= REPLAY_SCAN_FINDINGS_LIMIT * 10) continue;
    const finding: ReplaySensitiveFinding = {
      id: `${pattern.id}:${path}:${match.start}`,
      category: pattern.category,
      severity: pattern.severity,
      label: pattern.label,
      path,
      entryId,
      preview: previewFor(text, matches, index),
      matchLength: match.value.length,
      replacement: readableReplacement(pattern),
    };
    state.findings.push(finding);
  }
}

function walk(
  state: WalkState,
  value: unknown,
  path: string,
  entryId: string | null,
  topLevelKey: string | null,
  depth: number,
  freeform = false,
): void {
  if (depth > 24) return;
  if (typeof value === "string") {
    scanString(state, value, path, entryId);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      let nextEntryId = entryId;
      if (
        topLevelKey === "actions" ||
        topLevelKey === "approvals" ||
        topLevelKey === "messages" ||
        topLevelKey === "artifacts" ||
        topLevelKey === "screenshots"
      ) {
        const singular: Record<string, string> = {
          actions: "action",
          approvals: "approval",
          messages: "message",
          artifacts: "artifact",
          screenshots: "screenshot",
        };
        const rawId =
          item !== null && typeof item === "object" && "id" in item
            ? (item as { id?: unknown }).id
            : null;
        if (typeof rawId === "string") nextEntryId = `${singular[topLevelKey]}:${rawId}`;
        else if (typeof rawId === "number") nextEntryId = `${singular[topLevelKey]}:${rawId}`;
      }
      walk(state, item, `${path}[${index}]`, nextEntryId, null, depth + 1, freeform);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      // timeline entries mirror entity metadata only; scanning them would double count.
      if (depth === 0 && key === "timeline") continue;
      const childFreeform = freeform || isFreeformField(path, key);
      if (!freeform && !childFreeform && STRUCTURAL_KEY.test(key)) continue;
      const childPath = pathSegment(key);
      const nextPath = path ? `${path}${childPath}` : childPath.replace(/^\./, "");
      const nextTop = depth === 0 ? key : null;
      let nextEntryId = entryId;
      if (
        depth === 0 &&
        key === "task" &&
        typeof (entry as { id?: unknown } | null)?.id === "string"
      ) {
        nextEntryId = `task:${(entry as { id: string }).id}`;
      }
      if (
        depth > 0 &&
        SENSITIVE_OBJECT_KEY.test(key) &&
        entry !== null &&
        entry !== undefined &&
        !isRedactedPlaceholder(entry)
      ) {
        const category: ReplaySensitiveCategory = /private[_-]?key/i.test(key)
          ? "private_key"
          : "credential";
        state.scannedStrings += 1;
        state.counts.total += 1;
        state.counts.high += 1;
        state.counts.byCategory[category] += 1;
        if (state.findings.length < REPLAY_SCAN_FINDINGS_LIMIT * 10) {
          state.findings.push({
            id: `sensitive_key:${nextPath}:0`,
            category,
            severity: "high",
            label: category === "private_key" ? "私钥字段" : "敏感字段",
            path: nextPath,
            entryId: nextEntryId,
            preview: `${key}: [REDACTED]`,
            matchLength: typeof entry === "string" ? entry.length : String(entry).length,
            replacement: "[REDACTED]",
          });
        }
        continue;
      }
      walk(state, entry, nextPath, nextEntryId, nextTop, depth + 1, childFreeform);
    }
  }
}

function emptyCounts(): WalkState["counts"] {
  return {
    total: 0,
    high: 0,
    medium: 0,
    low: 0,
    byCategory: { private_key: 0, credential: 0, personal_contact: 0, local_path: 0 },
  };
}

/** Read-only sensitive content preflight. Output never contains raw secrets. */
export function scanReplayView(replay: TaskReplayView, scannedAt: Date): ReplaySensitiveScan {
  const state: WalkState = { scannedStrings: 0, findings: [], counts: emptyCounts() };
  walk(state, replay, "", null, null, 0);
  const sorted = state.findings.sort(
    (left, right) =>
      SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
      left.path.localeCompare(right.path) ||
      left.id.localeCompare(right.id),
  );
  const listed = sorted.slice(0, REPLAY_SCAN_FINDINGS_LIMIT);
  return {
    scannerVersion: REPLAY_SCANNER_VERSION,
    scannedAt: scannedAt.toISOString(),
    safe: state.counts.total === 0,
    scannedStrings: state.scannedStrings,
    findings: listed,
    summary: state.counts,
    truncated: state.counts.total > listed.length,
    binaryContentScanned: false,
    note: REPLAY_SCAN_NOTE,
  };
}

function redactString(text: string): { text: string; replacements: number } {
  // Use the same non-overlapping match set as the scan so redaction is clean,
  // idempotent, and exactly matches what the preflight reported.
  const matches = collectMatches(text);
  if (matches.length === 0) return { text, replacements: 0 };
  let output = "";
  let last = 0;
  for (const match of matches) {
    output += text.slice(last, match.start) + match.replacementText;
    last = match.end;
  }
  output += text.slice(last);
  return { text: output, replacements: matches.length };
}

function redactDeep(
  value: unknown,
  counter: { replacements: number },
  depth = 0,
  path = "",
  freeform = false,
): unknown {
  if (depth > 32) return value;
  if (typeof value === "string") {
    const result = redactString(value);
    counter.replacements += result.replacements;
    return result.text;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      redactDeep(item, counter, depth + 1, `${path}[${index}]`, freeform),
    );
  }
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childFreeform = freeform || isFreeformField(path, key);
      if (
        (depth === 0 && key === "timeline") ||
        (!freeform && !childFreeform && STRUCTURAL_KEY.test(key))
      ) {
        output[key] = entry;
        continue;
      }
      const childPath = pathSegment(key);
      const nextPath = path ? `${path}${childPath}` : childPath.replace(/^\./, "");
      if (
        depth > 0 &&
        SENSITIVE_OBJECT_KEY.test(key) &&
        entry !== null &&
        entry !== undefined &&
        !isRedactedPlaceholder(entry)
      ) {
        counter.replacements += 1;
        output[key] = "[REDACTED]";
        continue;
      }
      output[key] = redactDeep(entry, counter, depth + 1, nextPath, childFreeform);
    }
    return output;
  }
  return value;
}

/** Deep-copies the replay view and replaces every scan-detectable substring. */
export function redactReplayView(replay: TaskReplayView): {
  value: TaskReplayView;
  replacements: number;
} {
  const counter = { replacements: 0 };
  return {
    value: redactDeep(replay, counter) as TaskReplayView,
    replacements: counter.replacements,
  };
}
