import { randomUUID } from "node:crypto";

/**
 * Local completion and decision sinks for cloud-offline Workers. The session
 * runs without host-brokered tools, so Pi's native tools stay enabled and the
 * model reports completion or asks for a decision through this loopback RPC
 * server. Recording a request never marks the task completed; the host control
 * plane verifies it after reconnecting.
 *
 * Besides recording, this extension:
 * - force-stops the turn on task_complete (terminate + abort once recorded) and
 *   force-pauses it on request_decision;
 * - enforces a deterministic tool permission gate on every tool_call via the
 *   loopback runtime's /permission-check endpoint (fail closed on any error).
 */
const SINK_ENV = {
  url: "AGENT_IN_BOX_LOCAL_SINK_URL",
  token: "AGENT_IN_BOX_LOCAL_SINK_TOKEN",
  workerId: "AGENT_IN_BOX_WORKER_ID",
};
const PERMISSION_TIMEOUT_MS = 5_000;

export function localSinkConfigFromEnv(env = process.env) {
  const rawUrl = String(env[SINK_ENV.url] ?? "").trim();
  const token = String(env[SINK_ENV.token] ?? "");
  const workerId = String(env[SINK_ENV.workerId] ?? "").trim();
  if (!rawUrl || !token.trim() || !workerId) return null;
  return {
    baseUrl: rawUrl.replace(/\/+$/, ""),
    token,
    workerId,
  };
}

export default function registerOfflineExtension(pi) {
  const config = localSinkConfigFromEnv(process.env);
  if (!config) return;

  if (typeof pi.on === "function") {
    pi.on("tool_call", async (event, ctx) => {
      const toolName = typeof event?.toolName === "string" ? event.toolName : "";
      if (toolName === "task_complete" || toolName === "request_decision") return undefined;
      if (!toolName) return { block: true, reason: "离线权限防线缺少工具名，已拒绝执行。" };
      const signal = combineSignals([ctx?.signal, AbortSignal.timeout(PERMISSION_TIMEOUT_MS)]);
      try {
        const result = await postPermissionCheck(config, toolName, event?.input ?? {}, signal);
        if (result.allowed) return undefined;
        return {
          block: true,
          reason:
            result.reason ||
            "离线风险动作权限防线阻止了该操作；请勿绕过，必要时调用 request_decision 请求宿主决定。",
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          block: true,
          reason: `离线权限防线不可用（${detail.slice(0, 120)}），无法确认安全性，已拒绝执行。请稍后重试或调用 request_decision。`,
        };
      }
    });
  }

  pi.registerTool({
    name: "task_complete",
    label: "Complete offline task",
    executionMode: "sequential",
    description:
      "Call ONLY when all work for the current task is really finished. Completion is recorded " +
      "on this host and verified by the host control plane when it reconnects, so calling this " +
      "early or for partial progress produces an unverified claim. Provide at least one evidence " +
      "item: a 'file' item with the path (plus sizeBytes and/or sha256 of the actual result " +
      "file) or a 'process' item with its exact name. Include a handoff when the task has a " +
      "successor or its context would otherwise be lost: what was done, what is left, where " +
      "things are, gotchas, and the next step. Do not perform dangerous actions to finish: if " +
      "the remaining step needs external sends, payments, irreversible deletion, credential " +
      "changes, privilege escalation, or reading sensitive files outside the workspace, call " +
      "request_decision and stop instead.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", minLength: 1, maxLength: 4000 },
        evidence: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["file", "process"] },
              path: { type: "string", description: "Workspace path for a 'file' item" },
              sha256: { type: "string", description: "Optional file content digest" },
              sizeBytes: { type: "number", description: "Optional file size in bytes" },
              name: { type: "string", description: "Exact process name for a 'process' item" },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
        artifacts: {
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              sha256: { type: "string" },
              sizeBytes: { type: "number" },
              name: { type: "string" },
            },
            required: ["path", "sha256", "sizeBytes"],
            additionalProperties: false,
          },
        },
        handoff: {
          type: "object",
          description:
            "Optional structured handoff for a successor Worker: what was done, what is left, " +
            "where things are, gotchas, and the next step.",
          properties: {
            done: { type: "string", minLength: 1, maxLength: 4000, description: "What was done" },
            left: { type: "string", maxLength: 4000, description: "What is left" },
            where: { type: "string", maxLength: 4000, description: "Where things are" },
            gotchas: { type: "string", maxLength: 4000, description: "Gotchas to watch out for" },
            next: { type: "string", maxLength: 4000, description: "Next step" },
          },
          required: ["done"],
          additionalProperties: false,
        },
      },
      required: ["summary", "evidence"],
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const result = await postSink(
        config,
        "/complete",
        {
          requestId: `complete-${randomUUID()}`,
          summary: params.summary,
          evidence: params.evidence,
          ...(params.artifacts ? { artifacts: params.artifacts } : {}),
          ...(params.handoff ? { handoff: params.handoff } : {}),
        },
        signal,
      );
      // Force-stop the current turn after recording; never rely on the model's
      // goodwill to stop calling tools after declaring completion.
      abortCurrentTurn(ctx);
      return {
        content: [
          {
            type: "text",
            text:
              `完成请求已记录在本机（记录号 ${result.recordId}），当前回合已强制结束。` +
              "主机控制面板重连后将校验证据并确认任务完成。",
          },
        ],
        details: result,
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "request_decision",
    label: "Request host decision",
    executionMode: "sequential",
    description:
      "Ask the host control plane to decide before continuing. Call request_decision and STOP " +
      "instead of performing dangerous actions: external sends, payments, irreversible deletion, " +
      "credential changes, privilege escalation, or reading sensitive files outside the " +
      "workspace. Calling this tool immediately pauses your turn after the request is recorded. " +
      "The request is recorded on this host and answered when the host control plane " +
      "reconnects, so explain exactly what you want to do, why it is needed, and the impact of " +
      "each option.",
    parameters: {
      type: "object",
      properties: {
        what: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description: "The decision or action you are asking about",
        },
        why: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description: "Why the decision is needed now",
        },
        impact: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description: "What happens or is at risk if the host allows or refuses it",
        },
      },
      required: ["what", "why", "impact"],
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const result = await postSink(
        config,
        "/decision",
        {
          requestId: `decision-${randomUUID()}`,
          what: params.what,
          why: params.why,
          impact: params.impact,
        },
        signal,
      );
      // Force-pause at a safe point right after the request is durable.
      abortCurrentTurn(ctx);
      return {
        content: [
          {
            type: "text",
            text:
              `决策请求已记录在本机（记录号 ${result.recordId}），当前回合已暂停等待宿主决定。` +
              "宿主恢复并处理后才会继续，请勿继续执行其他操作。",
          },
        ],
        details: result,
        terminate: true,
      };
    },
  });
}

function abortCurrentTurn(ctx) {
  try {
    ctx?.abort?.();
  } catch {
    // The runtime sink handler also aborts the engine turn after responding.
  }
}

function combineSignals(signals) {
  const list = signals.filter((signal) => signal && typeof signal.addEventListener === "function");
  if (typeof AbortSignal.any === "function") return AbortSignal.any(list);
  return list[0];
}

async function postSink(config, action, body, signal) {
  const url = `${config.baseUrl}/v1/workers/${encodeURIComponent(config.workerId)}${action}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const serverMessage =
      payload && payload.error && typeof payload.error.message === "string"
        ? payload.error.message
        : "";
    const fallback = text.trim().slice(0, 500) || `HTTP ${response.status}`;
    throw new Error(`本机记录请求失败（HTTP ${response.status}）：${serverMessage || fallback}`);
  }
  if (!payload || typeof payload !== "object" || payload.accepted !== true) {
    throw new Error("本机返回了无法识别的响应");
  }
  return payload;
}

async function postPermissionCheck(config, toolName, input, signal) {
  const url = `${config.baseUrl}/v1/workers/${encodeURIComponent(config.workerId)}/permission-check`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify({ toolName, input }),
    redirect: "error",
    signal,
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok || !payload || typeof payload !== "object") {
    throw new Error(`HTTP ${response.status}`);
  }
  if (payload.decision === "allow") return { allowed: true, reason: "" };
  if (payload.decision === "deny") {
    return {
      allowed: false,
      reason: typeof payload.reason === "string" ? payload.reason : "",
    };
  }
  throw new Error("invalid permission response");
}
