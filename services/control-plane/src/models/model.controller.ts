import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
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
  ModelProviderUpsert,
  ModelProviderView,
  ModelRequestRecord,
  ModelValidationRequest,
  ModelValidationResult,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { SettingsService } from "../settings/settings.service";
import { ModelAnalyticsService } from "./model-analytics.service";
import { ModelBrokerService } from "./model-broker.service";
import { ModelProviderService } from "./model-provider.service";
import { ModelTokenService } from "./model-token.service";
import { ModelValidationService } from "./model-validation.service";

/**
 * Provider configuration contains no secret. The long-lived key stays in the
 * Electron safeStorage credential bridge and is never returned by this route.
 * Discover alone accepts a key typed in the editor, which is only forwarded
 * upstream in an authentication header.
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
  async configuration(): Promise<ModelConfigurationView> {
    const [providers, selection] = await Promise.all([
      this.providers.list(),
      this.settings.modelSelection(),
    ]);
    return {
      providers,
      selection,
      routerLockedByEnv: routerSelectionLockedByEnv(),
    };
  }

  @Put("configuration")
  async updateConfiguration(
    @Body() input: ModelConfigurationUpdate,
  ): Promise<ModelConfigurationView> {
    if (routerSelectionLockedByEnv() && input?.router !== undefined) {
      throw new PersistenceError(
        "conflict",
        "Router 模型由 AGENT_IN_BOX_ROUTER_PROVIDER/MODEL 环境变量锁定，不能在界面切换",
      );
    }
    const patch: {
      worker?: { providerId: string; model: string } | null;
      router?: { providerId: string; model: string } | null;
    } = {};
    if (input?.worker !== undefined) {
      if (input.worker !== null) await this.providers.validateSelection(input.worker);
      patch.worker = input.worker;
    }
    if (input?.router !== undefined) {
      if (input.router !== null) await this.providers.validateSelection(input.router);
      patch.router = input.router;
    }
    const selection = await this.settings.updateModelSelection(patch);
    return {
      providers: await this.providers.list(),
      selection,
      routerLockedByEnv: routerSelectionLockedByEnv(),
    };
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

  /**
   * Lists the models an endpoint offers so the editor can offer them as
   * choices. The key is a credential reference or a value typed in the editor;
   * it is only forwarded upstream and never returned by this route.
   */
  @Post("discover")
  @HttpCode(HttpStatus.OK)
  discoverModels(@Body() body: unknown): Promise<ModelDiscoveryResult> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
    }
    return this.validation.discover(body as ModelDiscoveryRequest);
  }

  @Put("providers/:id")
  upsertProvider(
    @Param("id") id: string,
    @Body() input: ModelProviderUpsert,
  ): Promise<ModelProviderView> {
    return this.providers.upsert(id, input);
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
}

function validationRequest(body: unknown): ModelValidationRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
  }
  const input = body as Record<string, unknown>;
  const request: ModelValidationRequest = {};
  if (input.providerId !== undefined) {
    if (typeof input.providerId !== "string") {
      throw new PersistenceError("validation_failed", "Provider 标识必须是字符串");
    }
    request.providerId = input.providerId;
  }
  if (input.model !== undefined) {
    if (typeof input.model !== "string") {
      throw new PersistenceError("validation_failed", "模型 ID 必须是字符串");
    }
    request.model = input.model;
  }
  return request;
}

function routerSelectionLockedByEnv(): boolean {
  return Boolean(
    process.env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim() ||
    process.env.AGENT_IN_BOX_ROUTER_MODEL?.trim(),
  );
}
