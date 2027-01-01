import { Inject, Injectable, Optional } from "@nestjs/common";
import type {
  DiscoveredModel,
  ModelDefinition,
  ModelDiscoveryErrorCode,
  ModelDiscoveryRequest,
  ModelDiscoveryResult,
  ModelDraftValidationRequest,
  ModelDraftValidationResult,
  ModelValidationCategory,
  ModelValidationError,
  ModelValidationErrorCode,
  ModelValidationRequest,
  ModelValidationResult,
  WorkerModelApi,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { nowIso } from "../persistence/time";
import { assertSafeOutboundUrl, fetchSafeOutbound } from "../security/outbound";
import type { ModelCredentialProvider } from "./credential-provider";
import {
  MODEL_UPSTREAM_SECURITY,
  ModelProviderService,
  normalizeApi,
  normalizeBaseUrl,
  normalizeCredentialCapability,
  normalizeModelCredentialId,
  normalizeModels,
  type ResolvedModel,
} from "./model-provider.service";
import { MODEL_CREDENTIAL_PROVIDER } from "./tokens";

export const MODEL_VALIDATION_OPTIONS = Symbol("AGENT_IN_BOX_MODEL_VALIDATION_OPTIONS");

export interface ModelValidationOptions {
  fetchImpl?: typeof fetch;
  /** Hard deadline for connecting, sending, and draining the upstream response. */
  timeoutMs?: number;
  /** Maximum success-body bytes read; larger responses fail validation. */
  maxResponseBytes?: number;
  /** Maximum upstream error-body bytes inspected for classification hints. */
  maxErrorBodyBytes?: number;
  /** Maximum model-list bytes read during discovery. */
  maxDiscoveryBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MAX_ERROR_BODY_BYTES = 8 * 1024;
const DEFAULT_MAX_DISCOVERY_BYTES = 1024 * 1024;
const MAX_DISCOVERED_MODELS = 1000;
const VALIDATION_PROMPT = "ping";
const VALIDATION_MAX_OUTPUT_TOKENS = 16;
const PROBE_MAX_OUTPUT_TOKENS = 64;
const ANTHROPIC_VERSION = "2023-06-01";
const PROBE_TOOL_NAME = "ping_probe";
// 32x32 solid red PNG generated offline; tiny enough for every vision endpoint.
const PROBE_IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==";
const PROBE_IMAGE_DATA_URL = `data:image/png;base64,${PROBE_IMAGE_BASE64}`;
const INVALID_SUCCESS_MESSAGE =
  "模型服务返回了空响应、HTML 或无法识别的对话结果，请检查 Base URL、API 类型与模型 ID";

type ProbeKind = "text" | "tools" | "image";

interface UpstreamTarget {
  baseUrl: string;
  api: WorkerModelApi;
  secret: string | null;
}

type ProbeOutcome =
  | { ok: true; upstreamStatus: number; latencyMs: number }
  | {
      ok: false;
      error: ModelValidationError;
      upstreamStatus: number | null;
      latencyMs: number | null;
    };

const ERROR_DETAILS: Record<
  ModelValidationErrorCode,
  { category: ModelValidationCategory; message: string }
> = {
  model_not_configured: {
    category: "validation_failed",
    message: "尚未配置可用的模型 Provider，或所选模型不在 Provider 白名单中",
  },
  credential_missing: {
    category: "validation_failed",
    message: "未找到该 Provider 的有效凭据，请重新填写 API Key",
  },
  credential_unavailable: {
    category: "unavailable",
    message: "无法读取模型凭据，请确认系统安全存储或凭据桥可用",
  },
  provider_authentication_failed: {
    category: "validation_failed",
    message: "模型服务鉴权失败，请检查 API Key 是否有效",
  },
  provider_access_denied: {
    category: "validation_failed",
    message: "模型服务拒绝访问，请检查账号权限、区域或工作区设置",
  },
  model_not_found: {
    category: "validation_failed",
    message: "模型不存在或当前账号无权使用该模型，请检查模型 ID",
  },
  model_invalid_request: {
    category: "validation_failed",
    message: "模型服务拒绝了验证请求，请检查模型 ID 和 Provider API 配置",
  },
  provider_rate_limited: {
    category: "unavailable",
    message: "模型服务当前限流，请稍后重试",
  },
  provider_timeout: {
    category: "unavailable",
    message: "模型服务响应超时，请检查网络后重试",
  },
  provider_unreachable: {
    category: "unavailable",
    message: "无法连接模型服务，请检查网络和 Provider Base URL",
  },
  provider_unavailable: {
    category: "unavailable",
    message: "模型服务暂时不可用，请稍后重试",
  },
  provider_response_too_large: {
    category: "unavailable",
    message: "模型服务响应超出验证上限，请检查 Base URL 是否指向了正确的模型接口",
  },
};

/**
 * Discovery reuses the upstream classification above; only these codes need a
 * wording of their own. Every failure still tells the operator to type IDs.
 */
function discoveryMessage(code: ModelDiscoveryErrorCode): string {
  switch (code) {
    case "credential_missing":
      return "未找到该服务商的有效凭据，请重新填写 API Key 后拉取";
    case "provider_response_too_large":
      return "模型列表超出读取上限，请手动填写模型 ID";
    case "models_endpoint_unsupported":
      return "服务商未提供模型列表接口（GET /models），请手动填写模型 ID";
    case "models_response_invalid":
      return "模型列表格式无法识别，请手动填写模型 ID";
    default:
      return ERROR_DETAILS[code].message;
  }
}

/**
 * Performs one minimal, non-streaming upstream request so an operator can tell
 * whether the stored credential and declared model actually work, and lists the
 * models a provider offers. Both reuse ModelProviderService normalization and
 * the same host credential bridge as the Model Broker. The secret is only ever
 * placed in an authentication header; it is never returned, stored, or logged.
 */
@Injectable()
export class ModelValidationService {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxErrorBodyBytes: number;
  private readonly maxDiscoveryBytes: number;

  constructor(
    private readonly providers: ModelProviderService,
    @Inject(MODEL_CREDENTIAL_PROVIDER) private readonly credentials: ModelCredentialProvider,
    @Optional()
    @Inject(MODEL_VALIDATION_OPTIONS)
    options: ModelValidationOptions = {},
  ) {
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => fetchSafeOutbound(String(input), init ?? {}, MODEL_UPSTREAM_SECURITY));
    this.timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.maxResponseBytes = positiveInteger(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
    this.maxErrorBodyBytes = positiveInteger(
      options.maxErrorBodyBytes,
      DEFAULT_MAX_ERROR_BODY_BYTES,
    );
    this.maxDiscoveryBytes = positiveInteger(
      options.maxDiscoveryBytes,
      DEFAULT_MAX_DISCOVERY_BYTES,
    );
  }

  async validate(request: ModelValidationRequest = {}): Promise<ModelValidationResult> {
    const requestedProviderId = normalizeRequestedId(request.providerId, "Provider 标识");
    const requestedModel = normalizeRequestedId(request.model, "模型 ID");
    const requested = {
      providerId: requestedProviderId ?? null,
      model: requestedModel ?? null,
    };

    let resolved: ResolvedModel;
    try {
      resolved = await this.providers.resolve(requestedProviderId, requestedModel, "worker");
    } catch (error) {
      return this.failure(requested, false, configurationError(error), null, null);
    }

    const ref = { providerId: resolved.provider.id, model: resolved.model.id };
    const supportsImage = declaredImageSupport(resolved.model);
    let secret: string | null = null;
    if (resolved.provider.credentialCapability !== "none") {
      try {
        secret = await this.credentials.getSecret(resolved.provider.credentialProviderId);
      } catch (error) {
        const code: ModelValidationErrorCode =
          error instanceof PersistenceError && error.code === "unavailable"
            ? "credential_unavailable"
            : "credential_missing";
        return this.failure(ref, supportsImage, code, null, null);
      }
    }

    const outcome = await this.runProbe(
      { baseUrl: resolved.provider.baseUrl, api: resolved.provider.api, secret },
      resolved.model.id,
      "text",
    );
    if (!outcome.ok) {
      return this.failure(
        ref,
        supportsImage,
        outcome.error,
        outcome.upstreamStatus,
        outcome.latencyMs,
      );
    }
    return {
      ok: true,
      providerId: ref.providerId,
      model: ref.model,
      supportsImage,
      checkedAt: nowIso(),
      latencyMs: outcome.latencyMs,
      upstreamStatus: outcome.upstreamStatus,
      error: null,
    };
  }

  /**
   * Validates an unsaved provider/model draft. Nothing is written to SQLite or
   * the credential bridge: a typed key only travels in the upstream auth header.
   * `ok` reflects the minimal text completion; optional tool/image probes are
   * reported independently through `toolsVerified` and `imageVerified`.
   */
  async validateDraft(request: ModelDraftValidationRequest): Promise<ModelDraftValidationResult> {
    if (!isRecord(request)) {
      throw new PersistenceError("validation_failed", "草稿验证请求必须是 JSON 对象");
    }
    const draft = request.provider as unknown;
    if (!isRecord(draft)) {
      throw new PersistenceError("validation_failed", "Provider 草稿必须是 JSON 对象");
    }
    const baseUrl = normalizeBaseUrl(draft.baseUrl);
    const api = normalizeApi(draft.api);
    const credentialCapability = normalizeCredentialCapability(
      draft.credentialCapability,
      "main_only",
    );
    const models = normalizeModels(draft.models);
    const modelId = normalizeRequestedId(request.model, "模型 ID");
    if (!modelId) {
      throw new PersistenceError("validation_failed", "模型 ID 不能为空");
    }
    const probeTools = optionalBoolean(request.probeTools, "probeTools");
    const probeImage = optionalBoolean(request.probeImage, "probeImage");
    const secretOverride = normalizeDiscoverySecret(request.secret);

    const rawCredentialRef: unknown =
      request.credentialProviderId !== undefined
        ? request.credentialProviderId
        : draft.credentialProviderId;
    let credentialProviderId: string | null = null;
    if (rawCredentialRef !== undefined && rawCredentialRef !== "") {
      credentialProviderId = normalizeModelCredentialId(rawCredentialRef);
    } else if (credentialCapability !== "none" && secretOverride === undefined) {
      throw new PersistenceError(
        "validation_failed",
        "读取已保存密钥需要提供有效的 credentialProviderId",
      );
    }

    const rawProviderId: unknown =
      (request as unknown as Record<string, unknown>).providerId ?? draft.id;
    const providerId =
      typeof rawProviderId === "string" && rawProviderId.trim() ? rawProviderId.trim() : null;
    const ref = { providerId, model: modelId };
    const modelDefinition = models.find((model) => model.id === modelId);
    if (!modelDefinition) {
      return {
        ...this.failure(
          ref,
          false,
          {
            code: "model_not_configured",
            category: "validation_failed",
            message: `模型 ${modelId} 不在 Provider 草稿的白名单中`,
          },
          null,
          null,
        ),
        ...requestedProbeFlags(probeTools, probeImage, false, false),
      };
    }

    const supportsImage = declaredImageSupport(modelDefinition);
    let secret: string | null = null;
    if (credentialCapability !== "none") {
      if (secretOverride !== undefined) {
        secret = secretOverride;
      } else if (credentialProviderId !== null) {
        try {
          secret = await this.credentials.getSecret(credentialProviderId);
        } catch (error) {
          const code: ModelValidationErrorCode =
            error instanceof PersistenceError && error.code === "unavailable"
              ? "credential_unavailable"
              : "credential_missing";
          return {
            ...this.failure(ref, supportsImage, code, null, null),
            ...requestedProbeFlags(probeTools, probeImage, false, false),
          };
        }
      }
    }

    const target: UpstreamTarget = { baseUrl, api, secret };
    const startedAt = Date.now();
    const baseOutcome = await this.runProbe(target, modelId, "text");
    if (!baseOutcome.ok) {
      return {
        ...this.failure(
          ref,
          supportsImage,
          baseOutcome.error,
          baseOutcome.upstreamStatus,
          baseOutcome.latencyMs,
        ),
        ...requestedProbeFlags(probeTools, probeImage, false, false),
      };
    }

    const result: ModelDraftValidationResult = {
      ok: true,
      providerId: ref.providerId,
      model: ref.model,
      supportsImage,
      checkedAt: nowIso(),
      latencyMs: baseOutcome.latencyMs,
      upstreamStatus: baseOutcome.upstreamStatus,
      error: null,
    };
    if (probeTools) {
      const toolOutcome = await this.runProbe(target, modelId, "tools");
      result.toolsVerified = toolOutcome.ok;
    }
    if (probeImage) {
      const imageOutcome = await this.runProbe(target, modelId, "image");
      result.imageVerified = imageOutcome.ok;
    }
    if (probeTools || probeImage) {
      result.latencyMs = Date.now() - startedAt;
    }
    return result;
  }

  /** Alias matching the web/controller action name. */
  async validateModelDraft(
    request: ModelDraftValidationRequest,
  ): Promise<ModelDraftValidationResult> {
    return this.validateDraft(request);
  }

  /**
   * Executes one non-streaming POST to the chat/messages endpoint and verifies
   * that a 2xx response is a real, non-empty JSON completion (never HTML or an
   * error envelope with status 200). Bodies and hints are bounded and discarded.
   */
  private async runProbe(
    target: UpstreamTarget,
    model: string,
    kind: ProbeKind,
  ): Promise<ProbeOutcome> {
    const startedAt = Date.now();
    try {
      await assertSafeOutboundUrl(target.baseUrl, MODEL_UPSTREAM_SECURITY);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "provider_unreachable",
          category: "validation_failed",
          message: safeOutboundErrorMessage(error, target.secret),
        },
        upstreamStatus: null,
        latencyMs: null,
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${target.baseUrl}/${endpointFor(target.api)}`, {
          method: "POST",
          headers: requestHeaders(target.api, target.secret),
          body: JSON.stringify(requestBody(target.api, model, kind)),
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        return {
          ok: false,
          error: errorDetail(timedOut ? "provider_timeout" : "provider_unreachable"),
          upstreamStatus: null,
          latencyMs: Date.now() - startedAt,
        };
      }

      if (!response.ok) {
        // The body is only used for a short classification hint. It is bounded,
        // never returned, and never logged because providers may echo metadata.
        let hint = "";
        try {
          hint = await readErrorHint(response, this.maxErrorBodyBytes);
        } catch {
          // The status code alone still yields a stable classification.
        }
        const code = classifyUpstreamStatus(response.status, hint);
        return {
          ok: false,
          error: errorDetail(code),
          upstreamStatus: response.status,
          latencyMs: Date.now() - startedAt,
        };
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
        // Never block on stream cancel: a tee'd or slow body can keep the
        // cancel promise pending even after the caller is done with it.
        void response.body?.cancel().catch(() => undefined);
        return invalidSuccessOutcome(response.status, Date.now() - startedAt);
      }

      let body: Buffer | null;
      try {
        body = await readBoundedBody(response, this.maxResponseBytes);
      } catch {
        return {
          ok: false,
          error: errorDetail(timedOut ? "provider_timeout" : "provider_unavailable"),
          upstreamStatus: response.status,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (body === null) {
        return {
          ok: false,
          error: errorDetail("provider_response_too_large"),
          upstreamStatus: response.status,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (!isValidCompletionBody(body, target.api, kind)) {
        return invalidSuccessOutcome(response.status, Date.now() - startedAt);
      }
      return {
        ok: true,
        upstreamStatus: response.status,
        latencyMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Lists the models a provider offers with one `GET {baseUrl}/models`
   * request. The key is either typed in the editor or read from the host
   * credential store; either way it only ever goes into an auth header.
   */
  async discover(
    request: ModelDiscoveryRequest = {} as ModelDiscoveryRequest,
  ): Promise<ModelDiscoveryResult> {
    const baseUrl = normalizeBaseUrl(request?.baseUrl);
    const api = normalizeApi(request?.api);
    const secretOverride = normalizeDiscoverySecret(request?.secret);
    const credentialProviderId =
      request?.credentialProviderId === undefined
        ? undefined
        : normalizeModelCredentialId(request.credentialProviderId);

    let secret: string | null = null;
    if (secretOverride !== undefined) {
      secret = secretOverride;
    } else if (credentialProviderId !== undefined) {
      try {
        secret = await this.credentials.getSecret(credentialProviderId);
      } catch (error) {
        return this.discoveryFailure(
          error instanceof PersistenceError && error.code === "unavailable"
            ? "credential_unavailable"
            : "credential_missing",
          null,
          null,
        );
      }
    }

    const startedAt = Date.now();
    try {
      await assertSafeOutboundUrl(baseUrl, MODEL_UPSTREAM_SECURITY);
    } catch (error) {
      return {
        ok: false,
        models: [],
        checkedAt: nowIso(),
        latencyMs: null,
        upstreamStatus: null,
        error: {
          code: "provider_unreachable",
          message: error instanceof Error ? error.message : "Provider 地址不安全",
        },
      };
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${baseUrl}/models`, {
          method: "GET",
          headers: requestHeaders(api, secret),
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        return this.discoveryFailure(
          timedOut ? "provider_timeout" : "provider_unreachable",
          null,
          Date.now() - startedAt,
        );
      }

      if (!response.ok) {
        // Same bounded, never-returned classification hint as validate().
        let hint = "";
        try {
          hint = await readErrorHint(response, this.maxErrorBodyBytes);
        } catch {
          // The status code alone still yields a stable classification.
        }
        return this.discoveryFailure(
          discoveryCode(classifyUpstreamStatus(response.status, hint)),
          response.status,
          Date.now() - startedAt,
        );
      }

      let body: Buffer | null;
      try {
        body = await readBoundedBody(response, this.maxDiscoveryBytes);
      } catch {
        return this.discoveryFailure(
          timedOut ? "provider_timeout" : "provider_unavailable",
          response.status,
          Date.now() - startedAt,
        );
      }
      if (body === null) {
        return this.discoveryFailure(
          "provider_response_too_large",
          response.status,
          Date.now() - startedAt,
        );
      }
      const models = parseDiscoveredModels(body);
      if (models === null) {
        return this.discoveryFailure(
          "models_response_invalid",
          response.status,
          Date.now() - startedAt,
        );
      }
      return {
        ok: true,
        models,
        checkedAt: nowIso(),
        latencyMs: Date.now() - startedAt,
        upstreamStatus: response.status,
        error: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private discoveryFailure(
    code: ModelDiscoveryErrorCode,
    upstreamStatus: number | null,
    latencyMs: number | null,
  ): ModelDiscoveryResult {
    return {
      ok: false,
      models: [],
      checkedAt: nowIso(),
      latencyMs,
      upstreamStatus,
      error: { code, message: discoveryMessage(code) },
    };
  }

  private failure(
    ref: { providerId: string | null; model: string | null },
    supportsImage: boolean,
    error: ModelValidationErrorCode | ModelValidationError,
    upstreamStatus: number | null,
    latencyMs: number | null,
  ): ModelValidationResult {
    const normalized: ModelValidationError = typeof error === "string" ? errorDetail(error) : error;
    return {
      ok: false,
      providerId: ref.providerId,
      model: ref.model,
      supportsImage,
      checkedAt: nowIso(),
      latencyMs,
      upstreamStatus,
      error: normalized,
    };
  }
}

function normalizeRequestedId(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new PersistenceError("validation_failed", `${label}必须是字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw new PersistenceError("validation_failed", `${label}长度必须在 1 到 200 个字符之间`);
  }
  return trimmed;
}

function endpointFor(api: WorkerModelApi): "chat/completions" | "messages" {
  return api === "openai-completions" ? "chat/completions" : "messages";
}

function requestHeaders(api: WorkerModelApi, secret: string | null): Record<string, string> {
  const common = { accept: "application/json", "content-type": "application/json" };
  if (secret === null) {
    return api === "openai-completions"
      ? common
      : { ...common, "anthropic-version": ANTHROPIC_VERSION };
  }
  return api === "openai-completions"
    ? { ...common, authorization: `Bearer ${secret}` }
    : { ...common, "x-api-key": secret, "anthropic-version": ANTHROPIC_VERSION };
}

function requestBody(api: WorkerModelApi, model: string, kind: ProbeKind): Record<string, unknown> {
  if (kind === "tools") return toolProbeBody(api, model);
  if (kind === "image") return imageProbeBody(api, model);
  return api === "openai-completions"
    ? {
        model,
        messages: [{ role: "user", content: VALIDATION_PROMPT }],
        max_tokens: VALIDATION_MAX_OUTPUT_TOKENS,
        stream: false,
      }
    : {
        model,
        max_tokens: VALIDATION_MAX_OUTPUT_TOKENS,
        messages: [{ role: "user", content: VALIDATION_PROMPT }],
        stream: false,
      };
}

function toolProbeBody(api: WorkerModelApi, model: string): Record<string, unknown> {
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  };
  const prompt = `Call the ${PROBE_TOOL_NAME} tool with {"ok":true} to verify connectivity.`;
  if (api === "openai-completions") {
    return {
      model,
      max_tokens: PROBE_MAX_OUTPUT_TOKENS,
      stream: false,
      messages: [{ role: "user", content: prompt }],
      tools: [
        {
          type: "function",
          function: {
            name: PROBE_TOOL_NAME,
            description: "Probe tool used only to verify tool-calling support.",
            parameters: schema,
          },
        },
      ],
      tool_choice: "auto",
    };
  }
  return {
    model,
    max_tokens: PROBE_MAX_OUTPUT_TOKENS,
    stream: false,
    messages: [{ role: "user", content: prompt }],
    tools: [
      {
        name: PROBE_TOOL_NAME,
        description: "Probe tool used only to verify tool-calling support.",
        input_schema: schema,
      },
    ],
  };
}

function imageProbeBody(api: WorkerModelApi, model: string): Record<string, unknown> {
  const prompt = "What color is this image? Reply briefly.";
  const content =
    api === "openai-completions"
      ? [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: PROBE_IMAGE_DATA_URL } },
        ]
      : [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: PROBE_IMAGE_BASE64 },
          },
          { type: "text", text: prompt },
        ];
  return {
    model,
    max_tokens: PROBE_MAX_OUTPUT_TOKENS,
    stream: false,
    messages: [{ role: "user", content }],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A 2xx status alone does not prove a model call succeeded: captive portals,
 * misconfigured reverse proxies, and some gateways return HTML, an empty body,
 * `{}` or an error JSON with status 200. Only accept real completion shapes.
 */
function isValidCompletionBody(body: Buffer, api: WorkerModelApi, kind: ProbeKind): boolean {
  const text = body.toString("utf8").trim();
  if (!text || text.startsWith("<")) return false;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(payload) || payload.type === "error") return false;
  if (payload.error !== undefined && payload.error !== null && payload.error !== false) {
    return false;
  }

  if (api === "openai-completions") {
    if (!Array.isArray(payload.choices) || payload.choices.length === 0) return false;
    const choice: unknown = payload.choices[0];
    if (!isRecord(choice) || !isRecord(choice.message)) return false;
    const message = choice.message;
    if (kind === "tools") return hasOpenAiToolCall(message);
    return hasOpenAiText(message);
  }

  if (!Array.isArray(payload.content) || payload.content.length === 0) return false;
  if (kind === "tools") {
    return payload.content.some(
      (block) =>
        isRecord(block) &&
        block.type === "tool_use" &&
        typeof block.name === "string" &&
        block.name.trim().length > 0,
    );
  }
  return payload.content.some(
    (block) =>
      isRecord(block) &&
      (((block.type === "text" || block.type === undefined) &&
        typeof block.text === "string" &&
        block.text.trim().length > 0) ||
        (block.type === "thinking" &&
          typeof block.thinking === "string" &&
          block.thinking.trim().length > 0)),
  );
}

function hasOpenAiToolCall(message: Record<string, unknown>): boolean {
  if (Array.isArray(message.tool_calls)) {
    const found = message.tool_calls.some(
      (call) =>
        isRecord(call) &&
        isRecord(call.function) &&
        typeof call.function.name === "string" &&
        call.function.name.trim().length > 0,
    );
    if (found) return true;
  }
  return (
    isRecord(message.function_call) &&
    typeof message.function_call.name === "string" &&
    message.function_call.name.trim().length > 0
  );
}

function hasOpenAiText(message: Record<string, unknown>): boolean {
  if (typeof message.content === "string" && message.content.trim().length > 0) return true;
  if (Array.isArray(message.content)) {
    const found = message.content.some(
      (part) =>
        isRecord(part) &&
        typeof part.text === "string" &&
        part.text.trim().length > 0 &&
        part.type !== "image_url" &&
        part.type !== "image",
    );
    if (found) return true;
  }
  // Reasoning models can exhaust the tiny validation token budget before
  // producing visible content; a non-empty reasoning trace still proves the
  // model accepted and answered the request.
  return (
    typeof message.reasoning_content === "string" && message.reasoning_content.trim().length > 0
  );
}

function errorDetail(code: ModelValidationErrorCode): ModelValidationError {
  return { code, ...ERROR_DETAILS[code] };
}

function invalidSuccessOutcome(upstreamStatus: number, latencyMs: number): ProbeOutcome {
  return {
    ok: false,
    error: {
      code: "model_invalid_request",
      category: "validation_failed",
      message: INVALID_SUCCESS_MESSAGE,
    },
    upstreamStatus,
    latencyMs,
  };
}

function optionalBoolean(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new PersistenceError("validation_failed", `${label} 必须是布尔值`);
  }
  return value;
}

function requestedProbeFlags(
  probeTools: boolean,
  probeImage: boolean,
  toolsVerified: boolean,
  imageVerified: boolean,
): { toolsVerified?: boolean; imageVerified?: boolean } {
  return {
    ...(probeTools ? { toolsVerified } : {}),
    ...(probeImage ? { imageVerified } : {}),
  };
}

function safeOutboundErrorMessage(error: unknown, secret: string | null): string {
  const raw = error instanceof Error && error.message ? error.message : "Provider 地址不安全";
  const redacted = secret ? raw.split(secret).join("[REDACTED]") : raw;
  return (
    redacted
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .trim()
      .slice(0, 300) || "Provider 地址不安全"
  );
}

function declaredImageSupport(model: ModelDefinition): boolean {
  // Undeclared input defaults to text+image, matching ModelDefinition.
  return (model.input ?? ["text", "image"]).includes("image");
}

function configurationError(error: unknown): ModelValidationError {
  if (error instanceof PersistenceError && error.code === "validation_failed") {
    return {
      code: "model_not_configured",
      category: "validation_failed",
      // Resolution messages are local, Chinese, and contain no credential.
      message: error.message,
    };
  }
  return {
    code: "provider_unavailable",
    category: "unavailable",
    message: "无法读取模型 Provider 配置，请稍后重试",
  };
}

function classifyUpstreamStatus(status: number, hint: string): ModelValidationErrorCode {
  switch (status) {
    case 401:
      return "provider_authentication_failed";
    case 403:
      return "provider_access_denied";
    case 404:
      return "model_not_found";
    case 408:
    case 504:
      return "provider_timeout";
    case 429:
      return "provider_rate_limited";
    default:
      break;
  }
  if (status >= 500) return "provider_unavailable";

  const text = hint.toLowerCase();
  if (/(api.?key|unauthori[sz]ed|authenticat|invalid token)/.test(text)) {
    return "provider_authentication_failed";
  }
  if (/(permission|access denied|forbidden|region|workspace)/.test(text)) {
    return "provider_access_denied";
  }
  if (
    /(model|模型)/.test(text) &&
    /(not found|not exist|does not exist|unknown|invalid|unsupported|no such)/.test(text)
  ) {
    return "model_not_found";
  }
  if (status >= 400 && status < 500) return "model_invalid_request";
  return "provider_unavailable";
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/** Reads only a short prefix of an upstream error body for classification. */
async function readErrorHint(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const take = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(take);
      total += take.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // The stream is already closed or tearing down.
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

/** A typed key follows the same length rule as the credential bridge. */
function normalizeDiscoverySecret(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") {
    throw new PersistenceError("validation_failed", "API Key 必须是字符串");
  }
  const secret = value.trim();
  if (secret.length < 8 || secret.length > 16_384) {
    throw new PersistenceError("validation_failed", "API Key 长度应为 8 至 16384 个字符");
  }
  return secret;
}

function discoveryCode(code: ModelValidationErrorCode): ModelDiscoveryErrorCode {
  switch (code) {
    case "model_not_configured":
    case "model_not_found":
    case "model_invalid_request":
      // 404 and other client errors mean this base URL has no models listing.
      return "models_endpoint_unsupported";
    default:
      return code;
  }
}

/** Parses an OpenAI- or Anthropic-shaped model list; null when unrecognizable. */
function parseDiscoveredModels(body: Buffer): DiscoveredModel[] | null {
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  const list = Array.isArray(payload) ? payload : (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const item of list) {
    const model = discoveredModel(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
    if (models.length >= MAX_DISCOVERED_MODELS) break;
  }
  return models;
}

function discoveredModel(item: unknown): DiscoveredModel | null {
  if (typeof item !== "object" || item === null) return null;
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string") return null;
  const id = record.id.trim();
  if (!id || id.length > 200) return null;
  const name = displayText(record.display_name) ?? displayText(record.name);
  const contextWindow =
    positiveCount(record.context_length) ??
    positiveCount(record.context_window) ??
    positiveCount(record.contextWindow) ??
    positiveCount(record.max_model_len);
  // Only fields that name output explicitly: a bare max_tokens may be a
  // mislabelled context length, and too large a value breaks real requests.
  const topProvider =
    typeof record.top_provider === "object" && record.top_provider !== null
      ? (record.top_provider as Record<string, unknown>)
      : {};
  const maxTokens =
    positiveCount(record.max_completion_tokens) ??
    positiveCount(record.max_output_tokens) ??
    positiveCount(topProvider.max_completion_tokens);
  return {
    id,
    ...(name && name !== id ? { name } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    // Keep the pair valid for ModelDefinition, which caps output at the window.
    ...(maxTokens !== undefined && (contextWindow === undefined || maxTokens <= contextWindow)
      ? { maxTokens }
      : {}),
  };
}

function displayText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text ? text.slice(0, 200) : undefined;
}

function positiveCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Reads a whole upstream body, or null once it exceeds maxBytes. */
async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (Number.isFinite(length) && length > maxBytes) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream is already closed or tearing down.
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}
