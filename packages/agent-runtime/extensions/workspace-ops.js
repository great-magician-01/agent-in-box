import { createHash } from "node:crypto";

// Pure operations adapters for the Pi built-in tool factories. This module has
// no dependency on @earendil-works/pi-coding-agent so it can be unit-tested in
// plain Node/Vitest and imported by Pi's extension loader from workspace-extension.js.

export const WORKSPACE_ENV = {
  url: "AGENT_IN_BOX_WORKSPACE_URL",
  token: "AGENT_IN_BOX_WORKSPACE_TOKEN",
  allowImages: "AGENT_IN_BOX_WORKSPACE_ALLOW_IMAGES",
};

const MAX_NDJSON_LINE_CHARS = 2 * 1024 * 1024;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const IMAGE_EXTENSIONS = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export function workspaceConfigFromEnv(env = process.env) {
  const rawUrl = String(env[WORKSPACE_ENV.url] ?? "").trim();
  const rawToken = String(env[WORKSPACE_ENV.token] ?? "");
  if (!rawUrl || !rawToken.trim()) return null;
  const flag = String(env[WORKSPACE_ENV.allowImages] ?? "")
    .trim()
    .toLowerCase();
  return {
    baseUrl: rawUrl.replace(/\/+$/, ""),
    token: rawToken,
    allowImages: flag === "1" || flag === "true",
  };
}

export function actionIdFor(toolCallId) {
  return `tool-${createHash("sha256")
    .update(String(toolCallId ?? ""))
    .digest("hex")}`;
}

export function createBrokerFetch({ baseUrl, token, fetchImpl }) {
  const root = String(baseUrl ?? "").replace(/\/+$/, "");
  const doFetch = fetchImpl ?? ((input, init) => fetch(input, init));
  return {
    async callJson(pathname, body, signal) {
      const response = await doFetch(`${root}${pathname}`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body ?? {}),
        redirect: "error",
        signal,
      });
      const text = await readBoundedText(response, 1024 * 1024);
      let payload;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
      if (!response.ok || !payload || payload.ok !== true) {
        throw brokerError(response.status, payload, text);
      }
      return payload;
    },
  };
}

export function createBashOps({ baseUrl, token, fetchImpl, toolCallId }) {
  const root = String(baseUrl ?? "").replace(/\/+$/, "");
  const doFetch = fetchImpl ?? ((input, init) => fetch(input, init));
  return {
    async exec(command, cwd, { onData, signal, timeout } = {}) {
      if (signal?.aborted) throw new Error("aborted");
      const emit = typeof onData === "function" ? onData : () => undefined;
      const timeoutMs =
        typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
          ? Math.round(timeout * 1000)
          : undefined;
      const controller = new AbortController();
      let reader = null;
      let releaseReader = null;
      let rejectAborted;
      const abortedPromise = new Promise((_, reject) => {
        rejectAborted = reject;
      });
      // If the caller never aborts, this branch is never raced to settlement.
      abortedPromise.catch(() => undefined);

      const cancelReader = () => {
        if (!reader) return;
        try {
          const pending = reader.cancel();
          if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
        } catch {
          // Stream may already be closed or locked.
        }
      };
      const onCallerAbort = () => {
        try {
          controller.abort();
        } catch {
          // Ignore double abort.
        }
        cancelReader();
        rejectAborted(new Error("aborted"));
      };
      if (signal) {
        signal.addEventListener("abort", onCallerAbort, { once: true });
        if (signal.aborted) onCallerAbort();
      }

      try {
        if (signal?.aborted) throw new Error("aborted");
        const body = {
          actionId: actionIdFor(toolCallId),
          command,
          cwd,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
        const response = await Promise.race([
          doFetch(`${root}/v1/bash`, {
            method: "POST",
            headers: {
              accept: "application/x-ndjson, application/json",
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
            redirect: "error",
            signal: controller.signal,
          }),
          abortedPromise,
        ]);
        if (signal?.aborted) throw new Error("aborted");

        const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
        if (!response.ok || !contentType.includes("application/x-ndjson")) {
          const text = await Promise.race([
            readBoundedText(response, 64 * 1024),
            abortedPromise,
          ]).catch(() => "");
          if (signal?.aborted) throw new Error("aborted");
          let payload;
          try {
            payload = text ? JSON.parse(text) : null;
          } catch {
            payload = null;
          }
          if (response.ok && !payload?.error) {
            throw new Error(
              `Workspace Broker 未返回 NDJSON 流 (content-type: ${contentType || "unknown"})`,
            );
          }
          throw brokerError(response.status, payload, text);
        }

        const stream = response.body;
        if (stream && typeof stream.getReader === "function") {
          const webReader = stream.getReader();
          reader = { read: () => webReader.read(), cancel: () => webReader.cancel() };
          releaseReader = () => {
            try {
              webReader.releaseLock();
            } catch {
              // Already released.
            }
          };
        } else if (stream && typeof stream[Symbol.asyncIterator] === "function") {
          const iterator = stream[Symbol.asyncIterator]();
          reader = {
            read: () => iterator.next().then((item) => ({ done: !!item.done, value: item.value })),
            cancel: () => (typeof iterator.return === "function" ? iterator.return() : undefined),
          };
        }
        if (!reader) {
          if (signal?.aborted) throw new Error("aborted");
          throw new Error("Workspace Broker 流提前结束");
        }

        const decoder = new TextDecoder();
        let buffer = "";
        let terminal = null;
        const handleLine = (rawLine) => {
          const text = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (!text.trim()) return;
          let line;
          try {
            line = JSON.parse(text);
          } catch {
            throw new Error("Workspace Broker 返回了无效的 NDJSON 行");
          }
          if (line?.type === "data") {
            if (typeof line.data === "string" && line.data.length > 0) {
              emit(Buffer.from(line.data, "base64"));
            }
          } else if (line?.type === "exit") {
            terminal = line;
          } else if (line?.type === "error") {
            const message = line.error?.message;
            throw new Error(
              typeof message === "string" && message ? message : "Workspace Broker 执行失败",
            );
          }
        };

        while (!terminal) {
          const { done, value } = await Promise.race([reader.read(), abortedPromise]);
          if (signal?.aborted) throw new Error("aborted");
          if (done) break;
          if (value !== undefined && value !== null) {
            buffer += typeof value === "string" ? value : decoder.decode(value, { stream: true });
          }
          let boundary = buffer.indexOf("\n");
          while (!terminal && boundary !== -1) {
            const rawLine = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 1);
            handleLine(rawLine);
            if (!terminal && buffer.length > MAX_NDJSON_LINE_CHARS) {
              throw new Error("Workspace Broker NDJSON 行超过大小上限");
            }
            boundary = terminal ? -1 : buffer.indexOf("\n");
          }
          if (!terminal && buffer.length > MAX_NDJSON_LINE_CHARS) {
            throw new Error("Workspace Broker NDJSON 行超过大小上限");
          }
        }

        if (!terminal) {
          buffer += decoder.decode();
          if (buffer.trim()) handleLine(buffer);
          buffer = "";
        }
        if (!terminal) {
          if (signal?.aborted) throw new Error("aborted");
          throw new Error("Workspace Broker 流提前结束");
        }
        if (terminal.aborted || signal?.aborted) throw new Error("aborted");
        if (terminal.timedOut) {
          const seconds =
            terminal.timeoutSeconds ?? timeout ?? Math.round((timeoutMs ?? 120000) / 1000);
          throw new Error(`timeout:${seconds}`);
        }
        return {
          exitCode: typeof terminal.exitCode === "number" ? terminal.exitCode : null,
        };
      } catch (error) {
        if (signal?.aborted) throw new Error("aborted", { cause: error });
        throw error;
      } finally {
        signal?.removeEventListener("abort", onCallerAbort);
        cancelReader();
        releaseReader?.();
      }
    },
  };
}

export function createReadOps({ callJson, allowImages, hashCache }) {
  return {
    async readFile(p) {
      const result = await callJson("/v1/fs/read", { path: p, maxBytes: MAX_READ_BYTES });
      if (hashCache && typeof result?.sha256 === "string") hashCache.set(p, result.sha256);
      return Buffer.from(result.dataBase64, "base64");
    },
    async access(p) {
      await callJson("/v1/fs/access", { path: p, write: false });
    },
    async detectImageMimeType(p) {
      if (!allowImages) return null;
      const name = String(p).split("/").pop() ?? "";
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
      return IMAGE_EXTENSIONS[ext] ?? null;
    },
  };
}

export function createWriteOps({ callJson, toolCallId, operation = "write", hashCache }) {
  return {
    async writeFile(p, content) {
      await callJson("/v1/fs/write", {
        actionId: actionIdFor(toolCallId + ":" + operation),
        path: p,
        content: String(content),
        operation,
        ...(operation === "edit" && hashCache?.has(p) ? { expectedSha256: hashCache.get(p) } : {}),
      });
    },
    async mkdir(dir) {
      // The broker performs policy/scope validation here; real parent directories
      // are created atomically inside the approved write to avoid double prompts.
      await callJson("/v1/fs/mkdir", { path: dir });
    },
  };
}

export function createEditReadOps({ callJson, toolCallId, hashCache }) {
  const readOps = createReadOps({ callJson, toolCallId, allowImages: false, hashCache });
  return {
    async readFile(p) {
      return readOps.readFile(p);
    },
    async access(p) {
      await callJson("/v1/fs/access", { path: p, write: true });
    },
  };
}

export function createEditOps({ callJson, toolCallId, hashCache }) {
  const editRead = createEditReadOps({ callJson, toolCallId, hashCache });
  const writeOps = createWriteOps({
    callJson,
    toolCallId,
    operation: "edit",
    hashCache,
  });
  return {
    readFile: editRead.readFile,
    access: editRead.access,
    writeFile: writeOps.writeFile,
  };
}

export function createLsOps({ callJson }) {
  return {
    async exists(p) {
      try {
        const r = await callJson("/v1/fs/stat", { path: p });
        return !!r?.exists;
      } catch {
        return false;
      }
    },
    async stat(p) {
      const r = await callJson("/v1/fs/stat", { path: p });
      if (!r?.exists) throw new Error("路径不存在: " + p);
      return { isDirectory: () => !!r.isDirectory };
    },
    async readdir(p) {
      const r = await callJson("/v1/fs/readdir", { path: p });
      return Array.isArray(r?.entries) ? r.entries.map(String) : [];
    },
  };
}

export function createFindOps({ callJson }) {
  return {
    async exists(p) {
      try {
        const r = await callJson("/v1/fs/stat", { path: p });
        return !!r?.exists;
      } catch {
        return false;
      }
    },
    // Pi's find factory passes options.limit = effectiveLimit + 1 and slices the
    // returned list itself to tell "exactly N" from "> N". Return up to limit
    // matches from the broker without pre-slicing to effectiveLimit - 1.
    async glob(pattern, cwd, options = {}) {
      const r = await callJson("/v1/fs/find", {
        pattern,
        path: cwd,
        limit: options.limit,
        ignore: options.ignore ?? [],
      });
      return Array.isArray(r?.paths) ? r.paths.map(String) : [];
    },
  };
}

export function formatGrepToolResult(payload, effectiveLimit, helpers) {
  const outputLines = Array.isArray(payload?.outputLines) ? payload.outputLines : [];
  const matchCount = typeof payload?.matchCount === "number" ? payload.matchCount : 0;
  if (matchCount === 0) {
    return { content: [{ type: "text", text: "No matches found" }], details: undefined };
  }

  const rawOutput = outputLines.join("\n");
  const truncation = helpers.truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  const details = {};
  const notices = [];
  let output = truncation.content;

  if (payload.limitReached) {
    details.matchLimitReached = effectiveLimit;
    notices.push(`${effectiveLimit} matches limit reached`);
  }
  if (payload.linesTruncated) {
    details.linesTruncated = true;
    notices.push("long lines truncated");
  }
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${helpers.formatSize(helpers.DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

function brokerError(status, payload, text) {
  const error = payload && typeof payload === "object" ? payload.error : undefined;
  const fromObject =
    error && typeof error === "object" && typeof error.message === "string"
      ? error.message
      : undefined;
  const code =
    error &&
    typeof error === "object" &&
    error.code !== undefined &&
    error.code !== null &&
    error.code !== ""
      ? error.code
      : undefined;
  const message =
    fromObject ||
    (typeof error === "string" && error ? error : undefined) ||
    (payload && typeof payload.message === "string" && payload.message
      ? payload.message
      : undefined) ||
    (typeof text === "string" && text.trim() ? text.trim().slice(0, 500) : undefined) ||
    `Workspace Broker HTTP ${status}`;
  return new Error(code !== undefined ? `${message} [${code}]` : message);
}

async function readBoundedText(response, limit) {
  const stream = response?.body;
  if (stream && typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let total = 0;
    try {
      while (total < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        text += decoder.decode(value, { stream: true });
        if (total >= limit) break;
      }
      text += decoder.decode();
      return text.slice(0, limit);
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation on an already-consumed body.
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors.
      }
    }
  }
  if (typeof response?.text === "function") {
    const text = await response.text();
    return String(text).slice(0, limit);
  }
  return "";
}
