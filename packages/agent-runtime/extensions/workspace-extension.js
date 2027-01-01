import {
  actionIdFor,
  createBashOps,
  createBrokerFetch,
  createEditOps,
  createFindOps,
  createLsOps,
  createReadOps,
  createWriteOps,
  formatGrepToolResult,
  workspaceConfigFromEnv,
} from "./workspace-ops.js";

/**
 * Brokered workspace tools for remote SSH Workers. Pi runs on the remote host
 * with --no-builtin-tools; every operation below calls back to the host
 * Workspace Broker over an SSH reverse tunnel. No SSH credentials exist here.
 * Local VM Workers do not receive AGENT_IN_BOX_WORKSPACE_URL and register nothing.
 */
export default async function registerWorkspace(pi, piModuleOverride) {
  const config = workspaceConfigFromEnv(process.env);
  if (!config) return;

  const piModule = piModuleOverride ?? (await import("@earendil-works/pi-coding-agent"));
  const {
    createBashToolDefinition,
    createBashTool,
    createReadToolDefinition,
    createReadTool,
    createWriteToolDefinition,
    createWriteTool,
    createEditToolDefinition,
    createEditTool,
    createLsToolDefinition,
    createLsTool,
    createFindToolDefinition,
    createFindTool,
    createGrepToolDefinition,
    truncateHead,
    formatSize,
    DEFAULT_MAX_BYTES,
  } = piModule;

  const cwd = process.cwd();
  const { callJson } = createBrokerFetch({ baseUrl: config.baseUrl, token: config.token });

  const bashBase = createBashToolDefinition(cwd);
  pi.registerTool({
    ...bashBase,
    async execute(id, params, signal, onUpdate, ctx) {
      const inner = createBashTool(cwd, {
        operations: createBashOps({
          baseUrl: config.baseUrl,
          token: config.token,
          toolCallId: id,
        }),
      });
      return inner.execute(id, params, signal, onUpdate, ctx);
    },
  });

  const readBase = createReadToolDefinition(cwd);
  pi.registerTool({
    ...readBase,
    async execute(id, params, signal, onUpdate, ctx) {
      const inner = createReadTool(cwd, {
        operations: createReadOps({
          callJson,
          toolCallId: id,
          allowImages: config.allowImages,
        }),
      });
      return inner.execute(id, params, signal, onUpdate, ctx);
    },
  });

  const writeBase = createWriteToolDefinition(cwd);
  pi.registerTool({
    ...writeBase,
    async execute(id, params, signal, onUpdate, ctx) {
      const inner = createWriteTool(cwd, {
        operations: createWriteOps({ callJson, toolCallId: id, operation: "write" }),
      });
      return inner.execute(id, params, signal, onUpdate, ctx);
    },
  });

  const editBase = createEditToolDefinition(cwd);
  pi.registerTool({
    ...editBase,
    async execute(id, params, signal, onUpdate, ctx) {
      // One hash cache shared by this edit's read and write so the broker can
      // verify expectedSha256 compare-and-swap against the bytes we edited.
      const hashCache = new Map();
      const inner = createEditTool(cwd, {
        operations: createEditOps({ callJson, toolCallId: id, hashCache }),
      });
      return inner.execute(id, params, signal, onUpdate, ctx);
    },
  });

  const lsBase = createLsToolDefinition(cwd);
  pi.registerTool({
    ...lsBase,
    async execute(id, params, signal, onUpdate, ctx) {
      const inner = createLsTool(cwd, { operations: createLsOps({ callJson }) });
      return inner.execute(id, params, signal, onUpdate, ctx);
    },
  });

  const findBase = createFindToolDefinition(cwd);
  pi.registerTool({
    ...findBase,
    async execute(id, params, signal, onUpdate, ctx) {
      const inner = createFindTool(cwd, { operations: createFindOps({ callJson }) });
      return inner.execute(id, params, signal, onUpdate, ctx);
    },
  });

  // GrepOperations only customizes directory checks (built-in grep runs local rg),
  // so grep's execute is replaced entirely and delegated to the broker.
  const grepBase = createGrepToolDefinition(cwd);
  pi.registerTool({
    ...grepBase,
    async execute(_id, params, signal) {
      const rootPath = params.path ?? ".";
      const effectiveLimit = Math.max(1, params.limit ?? 100);
      const result = await callJson(
        "/v1/fs/grep",
        {
          pattern: params.pattern,
          path: rootPath,
          ...(params.glob ? { glob: params.glob } : {}),
          ...(params.ignoreCase !== undefined ? { ignoreCase: params.ignoreCase } : {}),
          ...(params.literal !== undefined ? { literal: params.literal } : {}),
          ...(params.context !== undefined ? { context: params.context } : {}),
          limit: effectiveLimit,
        },
        signal,
      );
      return formatGrepToolResult(result, effectiveLimit, {
        truncateHead,
        formatSize,
        DEFAULT_MAX_BYTES,
      });
    },
  });

  pi.registerTool({
    name: "task_complete",
    label: "Complete remote task",
    description:
      "Call ONLY when all work for the current task is finished. You must provide at least one " +
      "evidence item: either a 'file' evidence item with path plus sizeBytes and/or sha256 matching " +
      "the actual expected remote output file, or a 'process' evidence item with its exact process " +
      "name. Screenshot evidence is NOT supported. The host independently verifies the evidence " +
      "over SFTP/SSH before accepting completion, and downloads any declared artifacts into the " +
      "host task Artifacts page. Do not call this to report partial progress or unverified claims. " +
      "Include a handoff when the task has a successor or its context would otherwise be lost: " +
      "what was done, what is left, where things are, gotchas, and the next step.",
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
              path: { type: "string" },
              sha256: { type: "string" },
              sizeBytes: { type: "number" },
              name: { type: "string" },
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
              mediaType: { type: "string" },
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
            done: {
              type: "string",
              minLength: 1,
              maxLength: 4000,
              description: "What was done",
            },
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
    async execute(id, params, signal) {
      const result = await callJson(
        "/v1/complete",
        {
          summary: params.summary,
          evidence: params.evidence,
          ...(params.artifacts ? { artifacts: params.artifacts } : {}),
          ...(params.handoff ? { handoff: params.handoff } : {}),
          requestId: actionIdFor(id),
        },
        signal,
      );
      return {
        content: [{ type: "text", text: `任务 ${result.taskId} 已完成并通过远端证据校验。` }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "push_file",
    label: "Push Inbox file to remote",
    description:
      "Uploads an existing Inbox file of this project to the remote target over host SFTP " +
      "(bytes never pass through model context). Subject to the project's approval policy.",
    parameters: {
      type: "object",
      properties: {
        inboxFileId: {
          type: "string",
          minLength: 1,
          description: "Project Inbox file ID to upload",
        },
        path: {
          type: "string",
          minLength: 1,
          description: "Absolute remote destination POSIX path",
        },
      },
      required: ["inboxFileId", "path"],
      additionalProperties: false,
    },
    async execute(id, params, signal) {
      const result = await callJson(
        "/v1/files/push",
        {
          actionId: actionIdFor(id),
          inboxFileId: params.inboxFileId,
          path: params.path,
        },
        signal,
      );
      const transfer = result.transfer;
      const size = transfer?.sizeBytes !== undefined ? `, sizeBytes=${transfer.sizeBytes}` : "";
      const sha = transfer?.sha256 ? `, sha256=${transfer.sha256}` : "";
      const dest = transfer?.path ?? params.path;
      return {
        content: [
          {
            type: "text",
            text: `已将 Inbox 文件 ${params.inboxFileId} 上传到远端 ${dest}${size}${sha}。`,
          },
        ],
        details: transfer,
      };
    },
  });

  pi.registerTool({
    name: "pull_file",
    label: "Pull remote file to host",
    description:
      "Downloads a remote file to the host download library for the user (does not print file " +
      "bytes into model context). Returns the host downloadUrl that the user can open to download it.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description: "Remote absolute file path",
        },
        name: { type: "string", description: "Optional download file name" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(id, params, signal) {
      const result = await callJson(
        "/v1/files/pull",
        {
          path: params.path,
          ...(params.name ? { name: params.name } : {}),
        },
        signal,
      );
      const transfer = result.transfer ?? {};
      const downloadUrl = result.downloadUrl ?? transfer.downloadUrl ?? "";
      const name = transfer.name ?? params.name ?? params.path.split("/").pop() ?? params.path;
      const size = transfer.sizeBytes ?? 0;
      const sha = transfer.sha256 ?? "";
      return {
        content: [
          {
            type: "text",
            text:
              `已将远端文件 ${name} 下载到主机下载库（sizeBytes=${size}, sha256=${sha}）。` +
              `用户下载链接 downloadUrl: ${downloadUrl}`,
          },
        ],
        details: { transfer, downloadUrl },
      };
    },
  });

  pi.on("user_bash", () => ({
    operations: createBashOps({
      baseUrl: config.baseUrl,
      token: config.token,
      toolCallId: `user-bash-${Date.now()}`,
    }),
  }));
}
