import type {
  TraceActionType,
  CuaActionStatus,
  CuaApprovalStatus,
  CuaScreenshotKind,
  ReplayArtifactManifest,
  ReplayExportMetadata,
  ReplayTimelineEntry,
  TaskReplayView,
} from "@agent-in-box/protocol";

const ACTION_TYPE_LABELS: Record<TraceActionType, string> = {
  screenshot: "截图",
  click: "点击",
  move: "移动",
  scroll: "滚动",
  type_text: "输入文本",
  keypress: "按键",
  drag: "拖拽",
  wait: "等待",
  bash: "远程命令",
  write: "写入远程文件",
  edit: "编辑远程文件",
  push_file: "上传远程文件",
};

const ACTION_STATUS_LABELS: Record<CuaActionStatus, string> = {
  pending_approval: "等待审批",
  executed: "已执行",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
  failed: "失败",
  blocked: "已阻塞",
};

const APPROVAL_STATUS_LABELS: Record<CuaApprovalStatus, string> = {
  pending: "等待审批",
  approved: "已批准",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
};

const SCREENSHOT_KIND_LABELS: Record<CuaScreenshotKind, string> = {
  observation: "观察",
  before: "操作前",
  after: "操作后",
  completion: "完成证据",
};

const SEVERITY_LABELS: Record<string, string> = { high: "高", medium: "中", low: "低" };
const KIND_LABELS: Record<string, string> = {
  screenshot: "截图",
  action: "动作",
  approval: "审批",
  message: "Worker 消息",
  artifact: "产物",
};

export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Prevents untrusted text from terminating the embedded JSON script element. */
export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
}

function describeEntry(entry: ReplayTimelineEntry, replay: TaskReplayView): string {
  switch (entry.kind) {
    case "screenshot": {
      const shot = replay.screenshots.find((item) => item.id === entry.screenshotId);
      return `${SCREENSHOT_KIND_LABELS[entry.screenshotKind]}截图${shot ? ` · ${shot.width}×${shot.height}` : ""}`;
    }
    case "action":
      return `${ACTION_TYPE_LABELS[entry.actionType] ?? entry.actionType} · ${ACTION_STATUS_LABELS[entry.status] ?? entry.status}`;
    case "approval":
      return `审批 · ${ACTION_TYPE_LABELS[entry.actionType] ?? entry.actionType} · ${APPROVAL_STATUS_LABELS[entry.status] ?? entry.status}`;
    case "message":
      return `Worker 消息 · ${entry.role === "assistant" ? "助手" : "用户"} · ${entry.mode}`;
    case "artifact": {
      const artifact = replay.artifacts.find((item) => item.id === entry.artifactId);
      return `产物 · ${artifact?.name ?? entry.artifactId}`;
    }
  }
}

function renderTimeline(replay: TaskReplayView): string {
  if (replay.timeline.length === 0) {
    return `<li class="empty-row">没有可回放的步骤。</li>`;
  }
  return replay.timeline
    .map((entry, index) => {
      return `<li>
  <button type="button" class="step-item kind-${escapeHtml(entry.kind)}" data-step="${index}">
    <span class="step-num">${index + 1}</span>
    <span class="badge">${escapeHtml(KIND_LABELS[entry.kind] ?? entry.kind)}</span>
    <span class="step-title">${escapeHtml(describeEntry(entry, replay))}</span>
    <time>${escapeHtml(entry.at)}</time>
  </button>
</li>`;
    })
    .join("\n");
}

function renderModels(replay: TaskReplayView): string {
  const configured = replay.model.configured;
  const workerLine = `<p class="meta-line">Worker 配置模型：<code>${escapeHtml(configured.providerId ?? "—")}</code> / <code>${escapeHtml(configured.model ?? "—")}</code></p>`;
  if (replay.model.observed.length === 0) {
    return `${workerLine}<p class="muted">未记录模型请求遥测（可能按保留策略清理，或任务尚未调用模型）。</p>`;
  }
  const rows = replay.model.observed
    .map(
      (item) => `<tr>
  <td><code>${escapeHtml(item.providerId)}</code></td>
  <td><code>${escapeHtml(item.model)}</code></td>
  <td>${item.requestCount}</td>
  <td>${item.completedCount} / ${item.failedCount} / ${item.cancelledCount}</td>
  <td>${item.inputTokens ?? "—"} / ${item.outputTokens ?? "—"}</td>
  <td>${escapeHtml(item.firstRequestAt ?? "—")} → ${escapeHtml(item.lastRequestAt ?? "—")}</td>
</tr>`,
    )
    .join("\n");
  return `${workerLine}
<table>
  <thead><tr><th>Provider</th><th>模型</th><th>请求数</th><th>完成/失败/取消</th><th>输入/输出 Token</th><th>请求时间范围</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function renderPlugins(replay: TaskReplayView): string {
  const plugins = replay.plugins;
  const meta = `<p class="meta-line">会话快照：<code>${escapeHtml(plugins.snapshotId ?? "—")}</code> · 状态：<code>${escapeHtml(plugins.status)}</code> · 采集时间：${escapeHtml(plugins.snapshotCreatedAt ?? "—")} · 范围：Worker 会话快照（非单任务固定）</p>`;
  if (plugins.extensions.length === 0) {
    return `${meta}<p class="muted">${plugins.status === "missing" ? "Worker 引用的插件快照已不存在。" : "该 Worker 没有记录插件版本。"}</p>`;
  }
  const rows = plugins.extensions
    .map(
      (ext) => `<tr>
  <td><code>${escapeHtml(ext.pluginId)}</code></td>
  <td>${escapeHtml(ext.version)}</td>
  <td><code class="hash">${escapeHtml(ext.packageSha256)}</code></td>
  <td><code>${escapeHtml(ext.target)}</code></td>
  <td><code>${escapeHtml(ext.entryPath || "—")}</code></td>
</tr>`,
    )
    .join("\n");
  return `${meta}
<table>
  <thead><tr><th>插件</th><th>版本</th><th>包 SHA-256</th><th>目标</th><th>入口</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

function renderApprovals(replay: TaskReplayView): string {
  if (replay.approvals.length === 0) return `<p class="muted">没有审批记录。</p>`;
  return replay.approvals
    .map((approval) => {
      return `<article class="evidence-item">
  <h3>${escapeHtml(ACTION_TYPE_LABELS[approval.actionType] ?? approval.actionType)} · ${escapeHtml(APPROVAL_STATUS_LABELS[approval.status] ?? approval.status)}</h3>
  <dl class="kv">
    <dt>审批 ID</dt><dd><code>${escapeHtml(approval.id)}</code></dd>
    <dt>关联动作</dt><dd><code>${escapeHtml(approval.actionId)}</code></dd>
    <dt>上下文摘要</dt><dd>${escapeHtml(approval.contextSummary)}</dd>
    <dt>请求时间</dt><dd>${escapeHtml(approval.requestedAt)}</dd>
    <dt>过期时间</dt><dd>${escapeHtml(approval.expiresAt)}</dd>
    <dt>处理时间</dt><dd>${escapeHtml(approval.resolvedAt ?? "—")}</dd>
    <dt>处理人</dt><dd>${escapeHtml(approval.resolvedBy ?? "—")}</dd>
    <dt>处理备注</dt><dd>${escapeHtml(approval.resolutionNote ?? "—")}</dd>
  </dl>
  <details><summary>审批时保存的动作参数</summary><pre>${escapeHtml(JSON.stringify(approval.action, null, 2) ?? "null")}</pre></details>
</article>`;
    })
    .join("\n");
}

function renderArtifacts(manifest: ReplayArtifactManifest, metadata: ReplayExportMetadata): string {
  const artifactRows =
    manifest.artifacts.length === 0
      ? ""
      : manifest.artifacts
          .map(
            (artifact) => `<tr>
  <td>${escapeHtml(artifact.name)}</td>
  <td><code>${escapeHtml(artifact.relativePath)}</code></td>
  <td>${escapeHtml(artifact.mediaType)}</td>
  <td>${formatBytes(artifact.sizeBytes)}</td>
  <td><code class="hash">${escapeHtml(artifact.sha256)}</code></td>
  <td>${escapeHtml(artifact.verifiedAt ?? "未校验")}</td>
  <td><span class="state state-${escapeHtml(artifact.fileState)}">${escapeHtml(
    artifact.fileState === "verified"
      ? "校验一致"
      : artifact.fileState === "hash_mismatch"
        ? "哈希不一致"
        : "文件缺失",
  )}</span></td>
</tr>`,
          )
          .join("\n");
  const artifactsBlock =
    manifest.artifacts.length === 0
      ? `<p class="muted">没有产物记录。</p>`
      : `<table>
  <thead><tr><th>名称</th><th>相对路径</th><th>类型</th><th>大小</th><th>SHA-256</th><th>记录校验时间</th><th>导出时文件状态</th></tr></thead>
  <tbody>${artifactRows}</tbody>
</table>`;

  const screenshotRows = manifest.screenshots
    .map(
      (shot) => `<tr>
  <td><code>${escapeHtml(shot.id)}</code></td>
  <td>${escapeHtml(SCREENSHOT_KIND_LABELS[shot.kind] ?? shot.kind)}</td>
  <td>${shot.width}×${shot.height}</td>
  <td>${formatBytes(shot.sizeBytes)}</td>
  <td><code class="hash">${escapeHtml(shot.sha256)}</code></td>
  <td>${shot.fileAvailable ? (shot.hashMatches ? "文件存在且哈希一致" : "文件存在但哈希不一致") : "文件缺失"}</td>
  <td>${shot.embeddedInHtml ? "已内嵌" : "未内嵌"}</td>
</tr>`,
    )
    .join("\n");
  const integrityWarnings: string[] = [];
  if (metadata.integrity.missingScreenshots.length > 0) {
    integrityWarnings.push(`缺失截图：${metadata.integrity.missingScreenshots.join("、")}`);
  }
  if (metadata.integrity.missingArtifacts.length > 0) {
    integrityWarnings.push(`缺失产物：${metadata.integrity.missingArtifacts.join("、")}`);
  }
  if (metadata.integrity.hashMismatches.length > 0) {
    integrityWarnings.push(`哈希不一致：${metadata.integrity.hashMismatches.join("、")}`);
  }
  const warningsHtml =
    integrityWarnings.length > 0
      ? `<div class="alert">${integrityWarnings.map((item) => `<p>${escapeHtml(item)}</p>`).join("")}</div>`
      : `<p class="muted">导出时截图与产物文件完整性检查通过。</p>`;

  return `${warningsHtml}
<h3>产物</h3>
${artifactsBlock}
<h3>截图（内嵌于 replay.html）</h3>
<details>
  <summary>共 ${manifest.screenshots.length} 张截图的哈希与文件状态</summary>
  ${
    manifest.screenshots.length === 0
      ? `<p class="muted">没有截图记录。</p>`
      : `<table>
  <thead><tr><th>截图 ID</th><th>类型</th><th>尺寸</th><th>大小</th><th>SHA-256</th><th>导出时状态</th><th>HTML 内嵌</th></tr></thead>
  <tbody>${screenshotRows}</tbody>
</table>`
  }
</details>`;
}

function renderScan(metadata: ReplayExportMetadata): string {
  const scan = metadata.sensitiveScan;
  const summary = scan.summary;
  const summaryHtml = `<p class="meta-line">扫描器 <code>${escapeHtml(scan.scannerVersion)}</code> · 扫描时间 ${escapeHtml(scan.scannedAt)} · 字符串 ${scan.scannedStrings} 个 · 发现 ${summary.total} 处（高 ${summary.high} / 中 ${summary.medium} / 低 ${summary.low}）</p>
<p class="muted">${escapeHtml(scan.note)}</p>`;
  if (scan.findings.length === 0) {
    return `${summaryHtml}<p class="muted">未发现潜在敏感信息。</p>`;
  }
  const rows = scan.findings
    .map(
      (finding) => `<tr>
  <td><span class="state sev-${escapeHtml(finding.severity)}">${escapeHtml(SEVERITY_LABELS[finding.severity] ?? finding.severity)}</span></td>
  <td>${escapeHtml(finding.label)}</td>
  <td><code>${escapeHtml(finding.path)}</code></td>
  <td><code>${escapeHtml(finding.preview)}</code></td>
  <td><code>${escapeHtml(finding.replacement)}</code></td>
</tr>`,
    )
    .join("\n");
  return `${summaryHtml}
<table>
  <thead><tr><th>级别</th><th>类型</th><th>字段</th><th>脱敏预览</th><th>脱敏替换</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
${scan.truncated ? `<p class="alert">发现数量超过展示上限，仅列出前 ${scan.findings.length} 处。</p>` : ""}`;
}

export interface ReplayHtmlInput {
  replay: TaskReplayView;
  metadata: ReplayExportMetadata;
  manifest: ReplayArtifactManifest;
  images: Map<string, string>;
}

export function renderReplayHtml(input: ReplayHtmlInput): string {
  const { replay, metadata, manifest, images } = input;
  const labels = {
    actionType: ACTION_TYPE_LABELS,
    actionStatus: ACTION_STATUS_LABELS,
    approvalStatus: APPROVAL_STATUS_LABELS,
    screenshotKind: SCREENSHOT_KIND_LABELS,
    kind: KIND_LABELS,
    messageRole: { user: "用户", assistant: "助手" },
    messageMode: { prompt: "任务提示", steer: "引导", follow_up: "追问", event: "事件" },
  };
  const payload = { replay, metadata, manifest, images: Object.fromEntries(images), labels };
  const redactionLabel =
    metadata.mode === "raw"
      ? metadata.acknowledgedFindings
        ? `原样导出（已确认 ${metadata.sensitiveScan.summary.total} 处潜在敏感信息）`
        : "原样导出（未发现潜在敏感信息）"
      : metadata.redactionApplied
        ? `已脱敏导出（替换 ${metadata.sensitiveScan.summary.total} 处）`
        : "脱敏模式（未发现需替换内容）";
  const completenessWarning = metadata.complete
    ? ""
    : `<div class="alert">证据记录达到读取上限，回放与产物清单可能不完整。</div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Agent-in-Box 只读回放 · ${escapeHtml(replay.task.id)}</title>
<style>
:root { color-scheme: light; --bg:#f4f5f7; --card:#fff; --ink:#171a21; --muted:#5f6675; --line:#dfe3ea; --accent:#1f5fd6; --ok:#177245; --warn:#9a5b00; --bad:#b3261e; --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace; --sans:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.55 var(--sans); }
main { max-width:1120px; margin:0 auto; padding:24px 16px 48px; display:grid; gap:16px; }
header.top { background:#111827; color:#f9fafb; border-radius:14px; padding:22px 24px; }
header.top .brand { font-weight:700; letter-spacing:.04em; color:#93c5fd; font-size:12px; text-transform:uppercase; }
header.top h1 { margin:8px 0 10px; font-size:22px; line-height:1.3; overflow-wrap:anywhere; }
header.top .meta { display:flex; flex-wrap:wrap; gap:8px 16px; color:#cbd5e1; font-size:12px; font-family:var(--mono); overflow-wrap:anywhere; }
header.top .readonly { margin-top:12px; padding:10px 12px; border-radius:8px; background:rgba(255,255,255,.08); font-size:13px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:18px 20px; }
.card h2 { margin:0 0 12px; font-size:17px; }
.card h3 { margin:16px 0 8px; font-size:14px; }
.muted { color:var(--muted); }
.meta-line { color:var(--muted); font-size:12px; margin:6px 0; overflow-wrap:anywhere; }
.badges { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
.badge { display:inline-flex; align-items:center; padding:2px 8px; border-radius:999px; background:#eef2ff; color:#1e3a8a; font-size:11px; font-weight:600; white-space:nowrap; }
.badge.warn { background:#fef3c7; color:#92400e; }
.badge.ok { background:#dcfce7; color:#166534; }
.badge.bad { background:#fee2e2; color:#991b1b; }
.summary { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:10px; margin:4px 0 14px; }
.summary .tile { border:1px solid var(--line); border-radius:10px; padding:10px 12px; background:#fafbfc; }
.summary .tile b { display:block; font-size:18px; }
.summary .tile span { color:var(--muted); font-size:12px; }
table { width:100%; border-collapse:collapse; font-size:12px; margin:8px 0; }
th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; overflow-wrap:anywhere; }
th { color:var(--muted); font-weight:600; background:#fafbfc; }
code { font-family:var(--mono); font-size:11px; overflow-wrap:anywhere; }
pre { margin:6px 0 12px; padding:10px 12px; border-radius:8px; background:#0f172a; color:#e2e8f0; overflow:auto; font:11px/1.5 var(--mono); white-space:pre-wrap; overflow-wrap:anywhere; }
.kv { display:grid; grid-template-columns:110px 1fr; gap:4px 10px; margin:6px 0 10px; font-size:12px; }
.kv dt { color:var(--muted); }
.kv dd { margin:0; overflow-wrap:anywhere; }
.evidence-item { border:1px solid var(--line); border-radius:10px; padding:12px 14px; margin:10px 0; }
.evidence-item h3 { margin:0 0 6px; }
.alert { border:1px solid #f59e0b; background:#fffbeb; color:#92400e; border-radius:8px; padding:8px 10px; margin:8px 0; font-size:12px; }
.alert p { margin:2px 0; }
.controls { display:flex; flex-wrap:wrap; align-items:center; gap:10px; margin-bottom:12px; }
.controls button { border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:8px; padding:7px 12px; font:600 13px var(--sans); cursor:pointer; }
.controls button:hover:not(:disabled) { border-color:var(--accent); color:var(--accent); }
.controls button:disabled { opacity:.45; cursor:default; }
.controls .counter { font-weight:700; min-width:110px; text-align:center; }
.controls .hint { color:var(--muted); font-size:12px; }
.viewer { display:grid; gap:12px; border:1px solid var(--line); border-radius:12px; padding:14px; background:#fafbfc; min-height:180px; }
.viewer-head { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.viewer-head .title { font-weight:700; }
.viewer-head time { color:var(--muted); font-size:12px; font-family:var(--mono); margin-left:auto; }
.frames { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; }
.frames.single { grid-template-columns:minmax(0,1fr); }
figure.frame { margin:0; border:1px solid var(--line); border-radius:10px; background:#fff; overflow:hidden; }
figure.frame figcaption { padding:6px 10px; font-size:12px; font-weight:600; border-bottom:1px solid var(--line); display:flex; justify-content:space-between; gap:8px; }
figure.frame img { display:block; width:100%; height:auto; background:#e5e7eb; }
.placeholder { padding:28px 14px; text-align:center; color:var(--muted); font-size:12px; background:#fff; overflow-wrap:anywhere; }
.detail-json { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; }
.detail-json h4 { margin:8px 0 4px; font-size:12px; color:var(--muted); }
.message-content { background:#f1f5f9; color:var(--ink); border:1px solid var(--line); white-space:pre-wrap; }
.timeline { list-style:none; margin:14px 0 0; padding:0; display:grid; gap:4px; max-height:380px; overflow:auto; border-top:1px solid var(--line); padding-top:10px; }
.timeline li.empty-row { color:var(--muted); padding:8px; }
.step-item { width:100%; display:grid; grid-template-columns:34px auto 1fr auto; gap:8px; align-items:center; text-align:left; border:1px solid transparent; background:transparent; border-radius:8px; padding:6px 8px; cursor:pointer; font:13px var(--sans); color:var(--ink); }
.step-item:hover { background:#f3f4f6; }
.step-item.active { background:#eff6ff; border-color:#93c5fd; }
.step-item .step-num { color:var(--muted); font-family:var(--mono); font-size:11px; text-align:right; }
.step-item .step-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.step-item time { color:var(--muted); font-family:var(--mono); font-size:11px; white-space:nowrap; }
.state { display:inline-block; padding:1px 6px; border-radius:6px; font-size:11px; font-weight:600; background:#e5e7eb; }
.state-verified { background:#dcfce7; color:#166534; }
.state-hash_mismatch, .sev-high { background:#fee2e2; color:#991b1b; }
.state-missing, .sev-medium { background:#fef3c7; color:#92400e; }
.sev-low { background:#e0f2fe; color:#075985; }
footer { color:var(--muted); font-size:11px; text-align:center; padding-top:8px; overflow-wrap:anywhere; }
@media (max-width: 720px) { .frames, .detail-json { grid-template-columns:minmax(0,1fr); } .step-item { grid-template-columns:28px auto 1fr; } .step-item time { display:none; } }
@media print { body { background:#fff; } .controls button { display:none; } .timeline { max-height:none; } }
</style>
</head>
<body>
<main>
<header class="top">
  <div class="brand">Agent-in-Box · 离线只读回放</div>
  <h1>${escapeHtml(replay.task.objective)}</h1>
  <div class="meta">
    <span>任务 ${escapeHtml(replay.task.id)}</span>
    <span>状态 ${escapeHtml(replay.task.status)}</span>
    <span>导出 ${escapeHtml(metadata.exportedAt)}</span>
    <span>产品版本 ${escapeHtml(metadata.productVersion)}</span>
  </div>
  <div class="readonly">只读证据回放：本文件不会重新执行任何旧动作、不会修改审批或任务状态，也不依赖控制平面。时间轴共 ${replay.timeline.length} 步。</div>
  <div class="badges">
    <span class="badge ${metadata.mode === "raw" ? "warn" : "ok"}">${escapeHtml(redactionLabel)}</span>
    <span class="badge ${metadata.complete ? "ok" : "bad"}">${metadata.complete ? "证据完整" : "证据未完整读取"}</span>
    <span class="badge">扫描发现 ${metadata.sensitiveScan.summary.total} 处</span>
  </div>
</header>

${completenessWarning}

<section class="card" id="overview">
  <h2>概览</h2>
  <div class="summary">
    <div class="tile"><b>${replay.screenshots.length}</b><span>截图</span></div>
    <div class="tile"><b>${replay.actions.length}</b><span>动作</span></div>
    <div class="tile"><b>${replay.approvals.length}</b><span>审批</span></div>
    <div class="tile"><b>${replay.messages.length}</b><span>Worker 消息</span></div>
    <div class="tile"><b>${replay.artifacts.length}</b><span>产物</span></div>
    <div class="tile"><b>${replay.model.observed.length}</b><span>模型</span></div>
  </div>
  <dl class="kv">
    <dt>任务</dt><dd><code>${escapeHtml(replay.task.id)}</code></dd>
    <dt>项目 / 虚拟机</dt><dd>${escapeHtml(replay.project?.name ?? "—")} / ${escapeHtml(replay.vm?.name ?? "—")}</dd>
    <dt>Worker</dt><dd>${replay.worker ? `<code>${escapeHtml(replay.worker.id)}</code> · ${escapeHtml(replay.worker.engineType)} ${escapeHtml(replay.worker.engineVersion)}` : "未分配"}</dd>
    <dt>任务摘要</dt><dd>${escapeHtml(replay.task.latestSummary ?? "—")}</dd>
    <dt>执行结果</dt><dd>${escapeHtml(replay.task.errorMessage ?? (replay.task.status === "completed" ? "已完成" : "—"))}</dd>
  </dl>
</section>

<section class="card" id="replay">
  <h2>逐步回放</h2>
  <div class="controls">
    <button type="button" id="prevBtn">← 上一步</button>
    <div class="counter" id="stepCounter" aria-live="polite">第 0 / ${replay.timeline.length} 步</div>
    <button type="button" id="nextBtn">下一步 →</button>
    <span class="hint">键盘 ← → 切换步骤；动作与审批步骤显示操作前/后画面</span>
  </div>
  <div id="viewer" class="viewer" aria-live="polite"><noscript>启用 JavaScript 后可逐步查看前后画面；完整证据见 replay.json。</noscript></div>
  <ol id="timeline" class="timeline">
${renderTimeline(replay)}
  </ol>
</section>

<section class="card" id="evidence">
  <h2>模型与插件证据</h2>
  <h3>模型</h3>
  ${renderModels(replay)}
  <h3>插件版本</h3>
  ${renderPlugins(replay)}
</section>

<section class="card" id="approvals">
  <h2>审批证据</h2>
  ${renderApprovals(replay)}
</section>

<section class="card" id="artifacts">
  <h2>产物清单与文件完整性</h2>
  ${renderArtifacts(manifest, metadata)}
</section>

<section class="card" id="scan">
  <h2>敏感信息检查</h2>
  ${renderScan(metadata)}
</section>

<footer>
  由 Agent-in-Box 只读回放生成 · schema v${metadata.schemaVersion} · 导出模式 ${escapeHtml(metadata.mode)} · 扫描器 ${escapeHtml(metadata.sensitiveScan.scannerVersion)} · 哈希与审批证据已写入 replay.json 与 artifact-manifest.json
</footer>
</main>
<script type="application/json" id="replay-payload">${safeJsonForScript(payload)}</script>
<script>
(function () {
  "use strict";
  var node = document.getElementById("replay-payload");
  if (!node) return;
  var payload;
  try { payload = JSON.parse(node.textContent || "{}"); } catch (error) { return; }
  var replay = payload.replay || {};
  var manifest = payload.manifest || {};
  var labels = payload.labels || {};
  var images = payload.images || {};
  var steps = replay.timeline || [];
  var viewer = document.getElementById("viewer");
  var counter = document.getElementById("stepCounter");
  var prevBtn = document.getElementById("prevBtn");
  var nextBtn = document.getElementById("nextBtn");
  var items = Array.prototype.slice.call(document.querySelectorAll(".step-item"));
  var actionById = indexBy(replay.actions);
  var approvalById = indexBy(replay.approvals);
  var screenshotById = indexBy(replay.screenshots);
  var messageById = indexBy(replay.messages);
  var artifactById = indexBy(replay.artifacts);
  var artifactManifestById = indexBy(manifest.artifacts);
  var screenshotManifestById = indexBy(manifest.screenshots);
  var current = 0;

  function indexBy(list) {
    var map = {};
    (list || []).forEach(function (item) { if (item && typeof item.id === "string") map[item.id] = item; });
    return map;
  }
  function el(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }
  function formatBytes(value) {
    if (typeof value !== "number" || !isFinite(value) || value < 0) return "—";
    if (value < 1024) return value + " B";
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KiB";
    return (value / (1024 * 1024)).toFixed(2) + " MiB";
  }
  function label(map, key) { return (map && map[key]) || String(key || "—"); }
  function jsonText(value) {
    if (value === null || value === undefined) return "null";
    try { return JSON.stringify(value, null, 2); } catch (error) { return String(value); }
  }
  function addKv(parent, key, value) {
    var dt = el("dt", null, key);
    var dd = el("dd");
    if (value instanceof Node) dd.appendChild(value); else dd.textContent = value === undefined || value === null || value === "" ? "—" : String(value);
    parent.appendChild(dt);
    parent.appendChild(dd);
  }
  function code(text) { return el("code", null, text); }
  function figureFor(id, caption, emptyText) {
    var figure = el("figure", "frame");
    var cap = el("figcaption");
    cap.appendChild(el("span", null, caption));
    var shot = screenshotById[id] || screenshotManifestById[id];
    if (shot) cap.appendChild(el("span", null, shot.width + "×" + shot.height));
    figure.appendChild(cap);
    if (!id) {
      figure.appendChild(el("div", "placeholder", emptyText || "无此画面"));
      return figure;
    }
    var src = images[id];
    if (!src) {
      figure.appendChild(el("div", "placeholder", "截图文件缺失或无法读取：" + id));
      return figure;
    }
    var img = document.createElement("img");
    img.src = src;
    img.alt = caption + " " + id;
    img.loading = "lazy";
    figure.appendChild(img);
    return figure;
  }
  function appendFrames(container, beforeId, afterId, beforeLabel, afterLabel) {
    var frames = el("div", "frames");
    frames.appendChild(figureFor(beforeId, beforeLabel || "操作前", "未记录操作前截图"));
    frames.appendChild(figureFor(afterId, afterLabel || "操作后", "未记录操作后截图"));
    container.appendChild(frames);
  }
  function appendApprovalSummary(container, approval) {
    if (!approval) return;
    var box = el("div", "evidence-item");
    box.appendChild(el("h3", null, "审批证据 · " + label(labels.approvalStatus, approval.status)));
    var kv = el("dl", "kv");
    addKv(kv, "审批 ID", approval.id);
    addKv(kv, "请求时间", approval.requestedAt);
    addKv(kv, "过期时间", approval.expiresAt);
    addKv(kv, "处理时间", approval.resolvedAt || "—");
    addKv(kv, "处理人", approval.resolvedBy || "—");
    addKv(kv, "处理备注", approval.resolutionNote || "—");
    addKv(kv, "上下文摘要", approval.contextSummary);
    box.appendChild(kv);
    box.appendChild(el("h4", null, "审批时的动作参数"));
    box.appendChild(el("pre", null, jsonText(approval.action)));
    container.appendChild(box);
  }
  function appendJsonBlock(container, title, value) {
    container.appendChild(el("h4", null, title));
    container.appendChild(el("pre", null, jsonText(value)));
  }
  function renderStep(index) {
    viewer.textContent = "";
    if (steps.length === 0) {
      counter.textContent = "0 / 0";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      viewer.appendChild(el("div", "placeholder", "没有可回放的步骤。"));
      return;
    }
    current = Math.max(0, Math.min(steps.length - 1, index));
    var entry = steps[current];
    var head = el("div", "viewer-head");
    head.appendChild(el("span", "badge", label(labels.kind, entry.kind)));
    var title = "";
    if (entry.kind === "screenshot") title = label(labels.screenshotKind, entry.screenshotKind) + "截图";
    else if (entry.kind === "action") title = label(labels.actionType, entry.actionType) + " · " + label(labels.actionStatus, entry.status);
    else if (entry.kind === "approval") title = "审批 · " + label(labels.actionType, entry.actionType) + " · " + label(labels.approvalStatus, entry.status);
    else if (entry.kind === "message") title = "Worker 消息 · " + (entry.role === "assistant" ? "助手" : "用户") + " · " + label(labels.messageMode, entry.mode);
    else if (entry.kind === "artifact") { var a = artifactById[entry.artifactId]; title = "产物 · " + (a ? a.name : entry.artifactId); }
    head.appendChild(el("span", "title", title));
    head.appendChild(el("time", null, entry.at));
    viewer.appendChild(head);
    var detail = el("div");
    if (entry.kind === "action") {
      var action = actionById[entry.actionId];
      if (!action) { detail.appendChild(el("p", "placeholder", "动作记录缺失：" + entry.actionId)); }
      else {
        appendFrames(detail, action.beforeScreenshotId, action.afterScreenshotId, "操作前", "操作后");
        var kv = el("dl", "kv");
        addKv(kv, "动作 ID", action.id);
        addKv(kv, "状态", label(labels.actionStatus, action.status) + (action.errorMessage ? " · " + action.errorMessage : ""));
        addKv(kv, "创建 / 执行", action.createdAt + " → " + (action.executedAt || "未执行"));
        addKv(kv, "耗时", action.durationMs === null || action.durationMs === undefined ? "—" : action.durationMs + " ms");
        addKv(kv, "来源截图", action.sourceScreenshotId || "—");
        addKv(kv, "审批", action.approvalId || "—");
        detail.appendChild(kv);
        var jsonGrid = el("div", "detail-json");
        var actionCol = el("div");
        appendJsonBlock(actionCol, "动作参数", action.action);
        jsonGrid.appendChild(actionCol);
        var resultCol = el("div");
        appendJsonBlock(resultCol, "执行结果", action.result);
        jsonGrid.appendChild(resultCol);
        detail.appendChild(jsonGrid);
        appendApprovalSummary(detail, action.approvalId ? approvalById[action.approvalId] : null);
      }
    } else if (entry.kind === "screenshot") {
      var shot = screenshotById[entry.screenshotId];
      var framesSingle = el("div", "frames single");
      framesSingle.appendChild(figureFor(entry.screenshotId, label(labels.screenshotKind, entry.screenshotKind) + "截图", "截图不存在"));
      detail.appendChild(framesSingle);
      if (shot) {
        var skv = el("dl", "kv");
        addKv(skv, "截图 ID", shot.id);
        addKv(skv, "采集时间", shot.capturedAt);
        addKv(skv, "尺寸", shot.width + "×" + shot.height + (shot.scaleFactor ? " · 缩放 " + shot.scaleFactor : ""));
        addKv(skv, "SHA-256", shot.sha256);
        detail.appendChild(skv);
      }
    } else if (entry.kind === "approval") {
      var approval = approvalById[entry.approvalId];
      if (!approval) detail.appendChild(el("p", "placeholder", "审批记录缺失：" + entry.approvalId));
      else {
        var linkedAction = actionById[approval.actionId];
        if (linkedAction) appendFrames(detail, linkedAction.beforeScreenshotId, linkedAction.afterScreenshotId, "关联动作 · 操作前", "关联动作 · 操作后");
        appendApprovalSummary(detail, approval);
      }
    } else if (entry.kind === "message") {
      var message = messageById[entry.messageId];
      if (!message) { detail.appendChild(el("p", "placeholder", "消息记录缺失：" + entry.messageId)); }
      else {
        var mkv = el("dl", "kv");
        addKv(mkv, "角色", label(labels.messageRole, message.role));
        addKv(mkv, "模式", label(labels.messageMode, message.mode));
        addKv(mkv, "时间", message.createdAt);
        addKv(mkv, "消息 ID", message.id);
        detail.appendChild(mkv);
        detail.appendChild(el("pre", "message-content", message.content));
      }
    } else if (entry.kind === "artifact") {
      var artifact = artifactById[entry.artifactId];
      if (!artifact) detail.appendChild(el("p", "placeholder", "产物记录缺失：" + entry.artifactId));
      else {
        var manifestItem = artifactManifestById[artifact.id] || {};
        var akv = el("dl", "kv");
        addKv(akv, "名称", artifact.name);
        addKv(akv, "相对路径", artifact.relativePath);
        addKv(akv, "类型", artifact.mediaType);
        addKv(akv, "大小", formatBytes(artifact.sizeBytes));
        addKv(akv, "SHA-256", artifact.sha256);
        addKv(akv, "创建时间", artifact.createdAt);
        addKv(akv, "校验时间", artifact.verifiedAt || "未校验");
        addKv(akv, "导出时文件状态", manifestItem.fileState || "未检查");
        addKv(akv, "导出时 SHA-256", manifestItem.currentSha256 || "—");
        detail.appendChild(akv);
      }
    }
    viewer.appendChild(detail);
    counter.textContent = "第 " + (current + 1) + " / " + steps.length + " 步";
    prevBtn.disabled = current === 0;
    nextBtn.disabled = current >= steps.length - 1;
    items.forEach(function (item, itemIndex) {
      var active = itemIndex === current;
      item.classList.toggle("active", active);
      if (active) item.setAttribute("aria-current", "step"); else item.removeAttribute("aria-current");
    });
    var activeItem = items[current];
    var timeline = document.getElementById("timeline");
    if (activeItem && timeline) {
      var itemRect = activeItem.getBoundingClientRect();
      var listRect = timeline.getBoundingClientRect();
      if (itemRect.height > 0 && listRect.height > 0) {
        if (itemRect.top < listRect.top) timeline.scrollTop += itemRect.top - listRect.top;
        else if (itemRect.bottom > listRect.bottom) {
          timeline.scrollTop += itemRect.bottom - listRect.bottom;
        }
      }
    }
  }
  prevBtn.addEventListener("click", function () { renderStep(current - 1); });
  nextBtn.addEventListener("click", function () { renderStep(current + 1); });
  items.forEach(function (item) {
    item.addEventListener("click", function () {
      var value = Number(item.getAttribute("data-step"));
      if (!isNaN(value)) renderStep(value);
    });
  });
  document.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    var target = event.target;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || "")) return;
    if (event.key === "ArrowLeft") { event.preventDefault(); renderStep(current - 1); }
    else if (event.key === "ArrowRight") { event.preventDefault(); renderStep(current + 1); }
    else if (event.key === "Home") { event.preventDefault(); renderStep(0); }
    else if (event.key === "End") { event.preventDefault(); renderStep(steps.length - 1); }
  });
  renderStep(0);
})();
</script>
</body>
</html>
`;
}
