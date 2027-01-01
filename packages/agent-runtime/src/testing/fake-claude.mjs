// Fake Claude Code print-mode CLI used by agent-runtime tests. It speaks the
// observed stream-json stdin/stdout protocol without contacting a model.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function argValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const resumeArg = argValue("--resume");
const sessionId = resumeArg || argValue("--session-id") || "00000000-0000-4000-8000-000000000000";
const configDir = process.env.CLAUDE_CONFIG_DIR || "";
const mcpConfigPath = argValue("--mcp-config");

function readMcpConfig() {
  if (!mcpConfigPath) return null;
  try {
    return JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  } catch {
    return null;
  }
}

if (process.env.FAKE_CLAUDE_ARGS_LOG) {
  const mcpConfig = readMcpConfig();
  fs.writeFileSync(
    process.env.FAKE_CLAUDE_ARGS_LOG,
    JSON.stringify({ args, cwd: process.cwd(), mcpConfig, mcpConfigPath: mcpConfigPath || "" }),
  );
}
if (process.env.FAKE_CLAUDE_ENV_LOG) {
  fs.writeFileSync(process.env.FAKE_CLAUDE_ENV_LOG, JSON.stringify(process.env));
}

function ensureTranscript() {
  if (!configDir) return;
  const directory = path.join(configDir, "projects", "fake-project");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, sessionId + ".jsonl");
  if (!fs.existsSync(file)) fs.writeFileSync(file, "");
}
ensureTranscript();

function write(record) {
  process.stdout.write(JSON.stringify(record) + "\n");
}
function emitResult(fields) {
  write({
    type: "result",
    subtype: fields.subtype,
    is_error: fields.is_error,
    result: fields.result,
    stop_reason: fields.is_error ? null : "end_turn",
    session_id: sessionId,
    num_turns: fields.num_turns ?? 1,
    total_cost_usd: 0,
    permission_denials: fields.permission_denials ?? [],
  });
}
function mcpServersForInit() {
  const mode = process.env.FAKE_CLAUDE_MCP_MODE || "default";
  if (mode === "missing") return [{ name: "other", status: "connected" }];
  if (mode === "no-status") return [{ name: "offline" }];
  return [
    {
      name: "offline",
      status: process.env.FAKE_CLAUDE_MCP_STATUS || "connected",
      source: "dynamic",
    },
  ];
}
function emitInit() {
  const reportedSessionId = process.env.FAKE_CLAUDE_INIT_SESSION_ID || sessionId;
  const initRecord = {
    type: "system",
    subtype: "init",
    session_id: reportedSessionId,
    mcp_servers: mcpServersForInit(),
    model: argValue("--model"),
    permissionMode: process.env.FAKE_CLAUDE_PERMISSION_MODE || argValue("--permission-mode"),
  };
  // The real CLI emits a status record right after init; writing both lines in
  // one chunk also exercises the engine's replay path.
  const statusRecord = {
    type: "system",
    subtype: "status",
    status: "requesting",
    session_id: reportedSessionId,
  };
  process.stdout.write(`${JSON.stringify(initRecord)}\n${JSON.stringify(statusRecord)}\n`);
}
function logCommand(record) {
  if (!process.env.FAKE_CLAUDE_COMMAND_LOG) return;
  fs.appendFileSync(process.env.FAKE_CLAUDE_COMMAND_LOG, JSON.stringify(record) + "\n");
}

// The real CLI (2.1.358) emits init only after receiving its first user
// message. FAKE_CLAUDE_LAZY_INIT=1 models that; the default eager mode emits
// init on startup. FAKE_CLAUDE_NO_INIT=1 suppresses init entirely.
// Optional FAKE_CLAUDE_INIT_DELAY_MS delays emitting init (useful for budget tests).
const lazyInit = process.env.FAKE_CLAUDE_LAZY_INIT === "1";
const suppressInit = process.env.FAKE_CLAUDE_NO_INIT === "1";
const initDelayMs = Number(process.env.FAKE_CLAUDE_INIT_DELAY_MS || 0);
let initEmitted = false;
function emitInitOnce() {
  if (initEmitted || suppressInit) return;
  initEmitted = true;
  if (Number.isFinite(initDelayMs) && initDelayMs > 0) {
    setTimeout(emitInit, initDelayMs);
  } else {
    emitInit();
  }
}
if (!lazyInit) emitInitOnce();

const queue = [];
let busy = false;
let activeText = null;
let activeTimer = null;
let inputClosed = false;
const slowDelayMs = Number(process.env.FAKE_CLAUDE_SLOW_MS || 200);

function finishTurn() {
  busy = false;
  activeText = null;
  setImmediate(processNext);
}

function processNext() {
  if (busy) return;
  const text = queue.shift();
  if (text === undefined) {
    if (inputClosed) process.exit(0);
    return;
  }
  busy = true;
  activeText = text;
  if (text.startsWith("[hang]")) {
    write({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "hanging" },
      },
    });
    return;
  }
  if (text.startsWith("[hold]")) {
    write({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "holding" },
      },
    });
    return;
  }
  if (text.startsWith("[slow]")) {
    write({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "waiting" },
      },
    });
    activeTimer = setTimeout(() => {
      activeTimer = null;
      if (activeText !== text) return;
      write({ type: "assistant", message: { content: [{ type: "text", text: "waited" }] } });
      emitResult({ subtype: "success", is_error: false, result: "waited", num_turns: 1 });
      finishTurn();
    }, slowDelayMs);
    return;
  }
  if (text.startsWith("[error]")) {
    write({ type: "assistant", message: { content: [{ type: "text", text: "failing" }] } });
    emitResult({ subtype: "error_during_execution", is_error: true, result: "boom", num_turns: 1 });
    finishTurn();
    return;
  }
  if (text.startsWith("[leak-result]")) {
    const leaked =
      'sk-sk1 Bearer br1 x-api-key: xa1 "x-api-key":"xa2" x-api-key = xa3 ' +
      "ANTHROPIC_API_KEY=ak1 AGENT_IN_BOX_LOCAL_SINK_TOKEN=st1 aib_ab1 " +
      "0123456789abcdef0123456789abcdef01 " +
      "conversation ".repeat(120);
    emitResult({
      subtype: "error_during_execution",
      is_error: true,
      result: leaked,
      num_turns: 1,
    });
    finishTurn();
    return;
  }
  if (text.startsWith("[exit]")) {
    process.stderr.write("fake claude crash\n");
    process.exit(1);
  }
  if (text.startsWith("[exit-secret]")) {
    process.stderr.write(
      "fake claude crash Bearer br2 sk-sk2 aib_ab2 0123456789abcdef0123456789abcdef\n",
    );
    process.exit(1);
  }
  if (text.startsWith("[deny]")) {
    write({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "toolu_denied", name: "Write", input: { file_path: "x" } },
        ],
      },
    });
    write({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_denied",
            content: "Permission denied",
            is_error: true,
          },
        ],
      },
    });
    write({ type: "assistant", message: { content: [{ type: "text", text: "denied" }] } });
    emitResult({
      subtype: "success",
      is_error: false,
      result: "denied",
      num_turns: 2,
      permission_denials: [
        {
          tool_name: "Write",
          tool_use_id: "toolu_denied",
          tool_input: { file_path: "x" },
        },
      ],
    });
    finishTurn();
    return;
  }
  write({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "work" } },
  });
  write({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } }],
    },
  });
  write({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hi", is_error: false }],
    },
  });
  write({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ing" } },
  });
  write({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  emitResult({ subtype: "success", is_error: false, result: "working", num_turns: 2 });
  finishTurn();
}

function handleInterrupt(requestId) {
  write({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response: { still_queued: [] } },
  });
  const text = activeText;
  if (text === null) return;
  // [hang] and FAKE_CLAUDE_IGNORE_INTERRUPT model a CLI that ignores the
  // interrupt and never emits a result, which forces the kill path.
  if (text.startsWith("[hang]")) return;
  if (process.env.FAKE_CLAUDE_IGNORE_INTERRUPT === "1") return;
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  if (!text.startsWith("[hold]") && !text.startsWith("[slow]")) return;
  write({
    type: "user",
    message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
  });
  emitResult({
    subtype: "error_during_execution",
    is_error: true,
    result: undefined,
    num_turns: 1,
  });
  // Queued messages still run after an interrupt, matching the real CLI.
  finishTurn();
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const index = buffer.indexOf("\n");
    if (index < 0) return;
    const line = buffer.slice(0, index).replace(/\r$/, "");
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === "user") {
      if (lazyInit) emitInitOnce();
      const content = message.message?.content;
      let text = "";
      if (Array.isArray(content)) {
        const block = content.find((item) => item && item.type === "text");
        text = typeof block?.text === "string" ? block.text : "";
      } else if (typeof content === "string") {
        text = content;
      }
      logCommand({
        type: "user",
        text,
        hasImages: Array.isArray(content) && content.some((item) => item && item.type === "image"),
      });
      queue.push(text);
      if (process.env.FAKE_CLAUDE_ASK_PERMISSION === "1") {
        write({
          type: "control_request",
          request_id: "perm-ask-1",
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            input: { command: "git push origin main" },
          },
        });
      }
      processNext();
    } else if (message.type === "control_response") {
      logCommand({
        type: "control_response",
        behavior: message.response?.response?.behavior ?? "",
      });
    } else if (message.type === "control_request") {
      logCommand({ type: "control_request", subtype: message.request?.subtype });
      if (message.request?.subtype === "interrupt") handleInterrupt(message.request_id);
    }
  }
});
process.stdin.on("end", () => {
  inputClosed = true;
  if (!busy && queue.length === 0) process.exit(0);
});
