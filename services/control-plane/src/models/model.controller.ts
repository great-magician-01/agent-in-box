import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import type {
  ModelAnalyticsResponse,
  ModelConfigurationUpdate,
  ModelConfigurationView,
  ModelDiscoveryRequest,
  ModelDiscoveryResult,
  ModelDraftValidationRequest,
  ModelDraftValidationResult,
  ModelProviderUpsert,
  ModelProviderView,
  ModelRequestRecord,
  ModelSelection,
  ModelSelectionConfig,
  ModelValidationRequest,
  ModelValidationResult,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { SettingsService } from "../settings/settings.service";
import { ModelAnalyticsService } from "./model-analytics.service";
import { ModelBrokerService } from "./model-broker.service";
import { ModelProviderService } from "./model-provider.service";
import { ModelRouterRuntimeRegistry } from "./model-router-runtime";
import { ModelTokenService } from "./model-token.service";
import { ModelValidationService } from "./model-validation.service";
import { resolveEffectiveRouterModel } from "./router-model-selection";

/**
 * Provider configuration contains no secret. The long-lived key stays in the
 * Electron safeStorage credential bridge and is never returned by this route.
 * Discover and draft validation accept a key typed in the editor, which is only
 * forwarded upstream in an authentication header and never persisted here.
 */
@Controller("/api/v1/models")
export class ModelController {
  constructor(
    private readonly providers: ModelProviderService,
    private readonly broker: ModelBrokerService,
    private readonly tokens: ModelTokenService,
    private readonly settings: SettingsService,
    private readonly validation: ModelValidationService,
    private readonly analytics: ModelAnalyticsService,
    @Optional()
    private readonly routerRuntime?: ModelRouterRuntimeRegistry,
  ) {}

  @Get("analytics")
  modelAnalytics(
    @Query("dimension") dimension?: string,
    @Query("range") range?: string,
  ): Promise<ModelAnalyticsResponse> {
    return this.analytics.snapshot({ dimension, range });
  }

  @Get("providers")
  listProviders(): Promise<ModelProviderView[]> {
    return this.providers.list();
  }

  @Get("configuration")
  configuration(): Promise<ModelConfigurationView> {
    return this.configurationView();
  }

  /**
   * Writes the requested selection fields once after validating all of them.
   * With `applyRouter: true` the effective Router selection is also applied to
   * the Router session state (restarting only when needed). Worker-only updates
   * never touch Router settings or the live Router session.
   */
  @Put("configuration")
  async updateConfiguration(
    @Body() input: ModelConfigurationUpdate,
  ): Promise<ModelConfigurationView> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
    }
    if (input.applyRouter !== undefined && typeof input.applyRouter !== "boolean") {
      throw new PersistenceError("validation_failed", "applyRouter 必须是布尔值");
    }
    const applyRouter = input.applyRouter === true;
    const writesRouterSetting = input.router !== undefined && input.applyRouter !== false;
    const locked = routerSelectionLockedByEnv();
    if (locked && (writesRouterSetting || applyRouter)) {
      throw new PersistenceError(
        "conflict",
        "Router 模型由 AGENT_IN_BOX_ROUTER_PROVIDER/MODEL 环境变量锁定，不能在界面切换",
      );
    }

    const patch: {
      worker?: ModelSelection | null;
      router?: ModelSelection | null;
    } = {};
    if (input.worker !== undefined) {
      patch.worker =
        input.worker === null ? null : await this.checkedSelection(input.worker, "Worker");
    }
    if (writesRouterSetting) {
      patch.router =
        input.router === null ? null : await this.checkedSelection(input.router, "Router");
    }

    if (applyRouter) {
      const current = await this.settings.modelSelection();
      const targetRouter = patch.router !== undefined ? patch.router : current.router;
      if (!targetRouter) {
        throw new PersistenceError("validation_failed", "必须选择 Router Provider 和模型");
      }
      // Fail before any write when the Router is busy or env-locked.
      const bridge = this.routerRuntime?.current() ?? null;
      if (bridge) await bridge.assertCanApplyModelSelection(targetRouter);
      await this.settings.updateModelSelection(patch);
      if (bridge) await bridge.applyModelSelection(targetRouter);
    } else {
      await this.settings.updateModelSelection(patch);
    }
    return this.configurationView();
  }

  /**
   * Validates the selected (or explicitly supplied) provider and model with one
   * minimal upstream request. Upstream validation failures are returned as a
   * structured result; malformed request bodies still use the API error shape.
   */
  @Post("validate")
  @HttpCode(HttpStatus.OK)
  validateModel(@Body() body: unknown): Promise<ModelValidationResult> {
    return this.validation.validate(validationRequest(body));
  }

  /** Validates an unsaved provider/model draft without writing any state. */
  @Post("validate-draft")
  @HttpCode(HttpStatus.OK)
  validateModelDraft(@Body() body: unknown): Promise<ModelDraftValidationResult> {
    return this.validation.validateDraft(draftRequest(body));
  }

  /** Alternate nested route for clients that group validation endpoints. */
  @Post("validate/draft")
  @HttpCode(HttpStatus.OK)
  validateModelDraftNested(@Body() body: unknown): Promise<ModelDraftValidationResult> {
    return this.validation.validateDraft(draftRequest(body));
  }

  /** Alternate verb-first route kept for API callers. */
  @Post("draft/validate")
  @HttpCode(HttpStatus.OK)
  validateModelDraftVerbFirst(@Body() body: unknown): Promise<ModelDraftValidationResult> {
    return this.validation.validateDraft(draftRequest(body));
  }

  /**
   * Lists the models an endpoint offers so the editor can offer them as
   * choices. The key is a credential reference or a value typed in the editor;
   * it is only forwarded upstream and never returned by this route.
   */
  @Post("discover")
  @HttpCode(HttpStatus.OK)
  discoverModels(@Body() body: unknown): Promise<ModelDiscoveryResult> {
    if (!isPlainObject(body)) {
      throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
    }
    return this.validation.discover(body as unknown as ModelDiscoveryRequest);
  }

  @Put("providers/:id")
  upsertProvider(
    @Param("id") id: string,
    @Body() input: ModelProviderUpsert,
  ): Promise<ModelProviderView> {
    return this.providers.upsert(id, input);
  }

  @Delete("providers/:id")
  deleteProvider(@Param("id") id: string): Promise<{ deleted: true; id: string }> {
    return this.providers.remove(id);
  }

  @Get("requests")
  requests(
    @Query("workerId") workerId?: string,
    @Query("taskId") taskId?: string,
    @Query("limit") limit?: string,
  ): Promise<ModelRequestRecord[]> {
    const parsed = limit === undefined ? 50 : Number(limit);
    return this.broker.listRequests({
      ...(workerId ? { workerId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(Number.isFinite(parsed) ? { limit: parsed } : {}),
    });
  }

  @Post("tokens/:id/revoke")
  async revoke(
    @Param("id") id: string,
    @Body() body?: { reason?: string },
  ): Promise<{ revoked: boolean }> {
    return {
      revoked: await this.tokens.revoke(id, body?.reason?.trim() || "manual_revoke"),
    };
  }

  private async checkedSelection(value: unknown, label: string): Promise<ModelSelection> {
    if (!isPlainObject(value)) {
      throw new PersistenceError("validation_failed", `${label} 模型选择必须是对象`);
    }
    const providerId = typeof value.providerId === "string" ? value.providerId.trim() : "";
    const model = typeof value.model === "string" ? value.model.trim() : "";
    if (!providerId || !model || model.length > 200) {
      throw new PersistenceError("validation_failed", "必须选择 Provider 和模型");
    }
    const selection = { providerId, model };
    await this.providers.validateSelection(selection);
    return selection;
  }

  private async configurationView(): Promise<ModelConfigurationView> {
    const [providers, saved] = await Promise.all([
      this.providers.list(),
      this.settings.modelSelection(),
    ]);
    const locked = routerSelectionLockedByEnv();
    const selection: ModelSelectionConfig = locked
      ? {
          ...saved,
          router: await this.envRouterSelectionForDisplay(saved.router),
        }
      : saved;
    return {
      providers,
      selection,
      routerLockedByEnv: locked,
    };
  }

  /** When env-locked, surface the model the Router will actually resolve. */
  private async envRouterSelectionForDisplay(
    saved: ModelSelection | null,
  ): Promise<ModelSelection | null> {
    const envProvider = process.env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim() || undefined;
    const envModel = process.env.AGENT_IN_BOX_ROUTER_MODEL?.trim() || undefined;
    try {
      const resolved = await resolveEffectiveRouterModel(
        this.providers,
        this.settings,
        process.env,
      );
      return { providerId: resolved.provider.id, model: resolved.model.id };
    } catch {
      if (envProvider && envModel) return { providerId: envProvider, model: envModel };
      return saved;
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function draftRequest(body: unknown): ModelDraftValidationRequest {
  if (!isPlainObject(body)) {
    throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
  }
  return body as unknown as ModelDraftValidationRequest;
}

function validationRequest(body: unknown): ModelValidationRequest {
  if (!isPlainObject(body)) {
    throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
  }
  const request: ModelValidationRequest = {};
  if (body.providerId !== undefined) {
    if (typeof body.providerId !== "string") {
      throw new PersistenceError("validation_failed", "Provider 标识必须是字符串");
    }
    request.providerId = body.providerId;
  }
  if (body.model !== undefined) {
    if (typeof body.model !== "string") {
      throw new PersistenceError("validation_failed", "模型 ID 必须是字符串");
    }
    request.model = body.model;
  }
  return request;
}

function routerSelectionLockedByEnv(): boolean {
  return Boolean(
    process.env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim() ||
    process.env.AGENT_IN_BOX_ROUTER_MODEL?.trim(),
  );
}
