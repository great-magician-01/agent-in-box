import registerOfflineExtension, { localSinkConfigFromEnv } from "./offline-extension.js";

/**
 * Minimal dependency-free stdio MCP server for cloud-offline Claude Code
 * sessions. It exposes only the local task_complete and request_decision tools
 * by reusing the exact registration, validation and sink-request logic of the
 * Pi offline extension. Sink coordinates come from the environment supplied in
 * the session's --mcp-config entry; nothing is written to stdout except JSON-RPC.
 */
const SERVER_NAME = "agent-in-box-offline";
const SERVER_VERSION = "0.1.0";
// MCP revisions this server implements; initialize echoes a requested version
// only when it is supported and otherwise answers with the latest supported.
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];

const config = localSinkConfigFromEnv(process.env);
if (!config) {
  process.stderr.write(
    "缺少本地离线 sink 配置（需要 AGENT_IN_BOX_LOCAL_SINK_URL、AGENT_IN_BOX_LOCAL_SINK_TOKEN、AGENT_IN_BOX_WORKER_ID）\n",
  );
  process.exit(1);
}

const tools = new Map();
registerOfflineExtension({
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
});

let nextCallId = 1;

function send(record) {
  process.stdout.write(JSON.stringify(record) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolList() {
  return [...tools.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }));
}

function validateArguments(schema, value, label) {
  if (!schema || typeof schema !== "object") return;
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(label + " 必须是对象");
    }
    const properties =
      schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!(key in value)) throw new Error("缺少必填参数：" + key);
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in value && value[key] !== undefined) {
        validateArguments(propertySchema, value[key], key);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          throw new Error(label + " 包含未知参数：" + key);
        }
      }
    }
    return;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) throw new Error(label + " 必须是数组");
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      throw new Error(label + " 至少需要 " + schema.minItems + " 项");
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      throw new Error(label + " 至多允许 " + schema.maxItems + " 项");
    }
    for (const item of value) validateArguments(schema.items, item, label);
    return;
  }
  if (schema.type === "string") {
    if (typeof value !== "string") throw new Error(label + " 必须是字符串");
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      throw new Error(label + " 不能为空");
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      throw new Error(label + " 超过最大长度 " + schema.maxLength);
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      throw new Error(label + " 取值不受支持");
    }
    return;
  }
  if (schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new Error(label + " 必须是数字");
  }
}

async function callTool(id, params) {
  if (typeof params?.name !== "string" || !params.name) {
    sendError(id, -32602, "tools/call 缺少工具名");
    return;
  }
  const tool = tools.get(params.name);
  if (!tool) {
    sendError(id, -32602, "未知的离线工具：" + params.name);
    return;
  }
  const args = params.arguments ?? {};
  try {
    validateArguments(tool.parameters, args, "参数");
    const result = await tool.execute("mcp-call-" + nextCallId++, args);
    sendResult(id, { content: Array.isArray(result?.content) ? result.content : [] });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendResult(id, { content: [{ type: "text", text: message }], isError: true });
  }
}

async function handleMessage(message) {
  if (Array.isArray(message)) {
    // JSON-RPC batches are not supported by this minimal server.
    sendError(null, -32600, "不支持批量 JSON-RPC 请求");
    return;
  }
  if (typeof message !== "object" || message === null) return;
  const hasId = message.id !== undefined && message.id !== null;
  const id = message.id;
  const method = message.method;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (typeof method !== "string") {
    if (hasId) sendError(id, -32600, "无效的 JSON-RPC 请求");
    return;
  }
  if (!hasId) {
    // Notifications such as notifications/initialized need no response.
    return;
  }
  switch (method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      sendResult(id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }
    case "ping":
      sendResult(id, {});
      return;
    case "tools/list":
      sendResult(id, { tools: toolList() });
      return;
    case "tools/call":
      await callTool(id, params);
      return;
    case "resources/list":
      sendResult(id, { resources: [] });
      return;
    case "prompts/list":
      sendResult(id, { prompts: [] });
      return;
    default:
      sendError(id, -32601, "不支持的方法：" + method);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 4 * 1024 * 1024) {
    process.stderr.write("MCP 请求超过最大长度\n");
    process.exit(1);
  }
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
      sendError(null, -32700, "无法解析 JSON-RPC 请求");
      continue;
    }
    void handleMessage(message).catch((error) => {
      process.stderr.write(
        "MCP 处理失败：" + (error instanceof Error ? error.message : String(error)) + "\n",
      );
    });
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
