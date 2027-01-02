import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  PiWorkerEngine,
  type WorkerEngine,
  type WorkerEngineEvent,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import type {
  ModelDefinition,
  ModelSelection,
  ModelSelectionSource,
  RouterConfigUpdate,
  RouterMessageRecord,
  RouterMessageSource,
  RouterPrincipleRecord,
  RouterSendResult,
  RouterStatus,
  RouterToolCallRecord,
  RouterView,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { toRouterMessageRecord } from "../persistence/mappers";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { PeriodicTask } from "../runtime/periodic-task";
import { KYSELY } from "../persistence/tokens";
import { DatabaseService } from "../persistence/database.service";
import { ModelBrokerService } from "../models/model-broker.service";
import { ModelProviderService } from "../models/model-provider.service";
import { ModelRouterRuntimeRegistry } from "../models/model-router-runtime";
import { resolveEffectiveRouterModel } from "../models/router-model-selection";
import { ModelTokenService } from "../models/model-token.service";
import { SettingsService } from "../settings/settings.service";
import { DecisionRequestService } from "../governance/decision-request.service";
import { PrincipleService } from "../governance/principle.service";
import { buildRouterSystemPrompt } from "./router-prompt";
import { learnFromHumanUserMessage } from "./router-preference-learning";
import { buildLoadedSkillsSection, isRouterSkillId, selectTurnSkills } from "./skills";
import {
  ActivityHintThrottle,
  TURN_ACTIVITY_HINT_INTERVAL_MS,
  TURN_ACTIVITY_HINT_TOPIC,
  turnActivityView,
} from "../runtime/turn-activity";
import { RouterToolBrokerService } from "./router-tool-broker.service";
import { RouterToolService } from "./router-tool.service";
import { routerExtensionSource } from "./router-extension";
import { preflightRouterRuntime } from "./router-runtime.preflight";
import {
  DEFAULT_SYSTEM_PROMPT,
  createRouterSessionSpec,
  formatTurnSourceNotice,
  normalizeStatus,
  parseArgsPrefix,
  parseJson,
  priorConversationSummary as formatPriorConversationSummary,
  selectRouterSelection,
  validateRouterMessageSource,
  validateRouterText,
} from "./router-runtime.policy";

export const ROUTER_RUNTIME_OPTIONS = Symbol("AGENT_IN_BOX_ROUTER_RUNTIME_OPTIONS");

export interface RouterConnectionFactoryInput {
  sessionRoot: string;
  extensionPath: string;
  piBinary: string;
  piArgsPrefix: readonly string[];
  env: NodeJS.ProcessEnv;
}

export interface RouterRuntimeOptions {
  dataRoot?: string;
  piBinary?: string;
  piArgsPrefix?: readonly string[];
  extensionPath?: string;
  env?: NodeJS.ProcessEnv;
  toolTokenTtlMs?: number;
  turnTimeoutMs?: number;
  now?: () => Date;
  connectionFactory?: (input: RouterConnectionFactoryInput) => WorkerEngine;
}

export interface RouterSendOptions {
  /** Persisted message provenance. Defaults to human_user; autonomy passes system_event. */
  source?: RouterMessageSource;
  /** Trusted built-in skill IDs to load on this turn (strict allowlist, never host paths). */
  skillIds?: readonly string[];
  /** Lifecycle event kind whose mandatory skills are force-loaded by the program. */
  eventKind?: string | null;
}

interface ActiveRouter {
  engine: WorkerEngine;
  sessionId: string;
  providerId: string;
  modelId: string;
  modelTokenId: string;
  toolToken: string;
  toolTokenExpiresAt: number;
  textBuffer: string;
  aborting: boolean;
  lastTool: string | null;
  /** ISO start time of the running turn; null when idle. */
  turnStartedAt: string | null;
  /** Throttled live-activity invalidation hints for the running turn. */
  activityHints: ActivityHintThrottle;
  turnTimer: NodeJS.Timeout | null;
  /** Current Router/Bot turn, echoed in message and status events. */
  turnId: string | null;
  /** Signature of the active principles baked into this process's system prompt. */
  principlesKey: string;
  /** Detaches this session engine's listener when the session is replaced. */
  unsubscribe: () => void;
}

@Injectable()
export class RouterRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RouterRuntimeService.name);
  private readonly dataRoot: string;
  private readonly piBinary: string;
  private readonly piArgsPrefix: readonly string[];
  private readonly extensionPathOverride?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly toolTokenTtlMs: number;
  private readonly turnTimeoutMs: number;
  private readonly now: () => Date;
  private readonly connectionFactory: (input: RouterConnectionFactoryInput) => WorkerEngine;
  private active: ActiveRouter | null = null;
  private conversationId: string | null = null;
  private conversationPromise: Promise<string> | null = null;
  private sessionPromise: Promise<ActiveRouter> | null = null;
  private unregisterModelBridge: (() => void) | null = null;
  private readonly renewTask = new PeriodicTask({
    name: "router.token-renewal",
    intervalMs: 5 * 60_000,
    logger: this.logger,
    task: () => this.renewTokens(),
  });
  private stopped = false;
  private turnInFlight = false;
  private lastTurnPrinciplesKey: string | null = null;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly database: DatabaseService,
    private readonly providers: ModelProviderService,
    private readonly tokens: ModelTokenService,
    private readonly broker: ModelBrokerService,
    private readonly toolBroker: RouterToolBrokerService,
    private readonly tools: RouterToolService,
    private readonly outbox: OutboxRepository,
    private readonly principles: PrincipleService,
    @Optional() @Inject(ROUTER_RUNTIME_OPTIONS) options: RouterRuntimeOptions = {},
    @Optional() private readonly settings?: SettingsService,
    @Optional() private readonly decisionRequests?: DecisionRequestService,
    @Optional() private readonly modelRouterRegistry?: ModelRouterRuntimeRegistry,
  ) {
    this.dataRoot = options.dataRoot ?? database.layout.root;
    this.piBinary = options.piBinary ?? process.env.AGENT_IN_BOX_ROUTER_PI_BINARY?.trim() ?? "pi";
    this.piArgsPrefix =
      options.piArgsPrefix ?? parseArgsPrefix(process.env.AGENT_IN_BOX_ROUTER_PI_ARGS);
    if (options.extensionPath) this.extensionPathOverride = options.extensionPath;
    this.env = options.env ?? process.env;
    this.toolTokenTtlMs = Math.max(60_000, options.toolTokenTtlMs ?? 8 * 60 * 60_000);
    this.turnTimeoutMs = Math.max(1_000, options.turnTimeoutMs ?? 10 * 60_000);
    this.now = options.now ?? (() => new Date());
    this.connectionFactory =
      options.connectionFactory ??
      ((input) =>
        new PiWorkerEngine({
          sessionRoot: input.sessionRoot,
          piBinary: input.piBinary,
          extensionPath: input.extensionPath,
          env: input.env,
          argsPrefix: input.piArgsPrefix,
          engineVersion: PI_ENGINE_VERSION,
          sessionVersion: PI_SESSION_FORMAT_VERSION,
        }));
    this.unregisterModelBridge =
      this.modelRouterRegistry?.register({
        assertCanApplyModelSelection: (selection) => this.assertCanApplyModelSelection(selection),
        applyModelSelection: (selection) => this.applyModelSelection(selection),
      }) ?? null;
  }

  async onModuleInit(): Promise<void> {
    await this.db
      .updateTable("router_sessions")
      .set({
        status: "failed",
        last_error: "control_plane_restarted",
        tool_token_hash: null,
        tool_token_expires_at: null,
        updated_at: nowIso(),
      })
      .where("status", "in", ["starting", "running"])
      .execute();
    // An idle session row may outlive its process. Clear every tool token so a
    // Router Pi that survived a crash cannot keep calling tools after restart.
    await this.db
      .updateTable("router_sessions")
      .set({
        tool_token_hash: null,
        tool_token_expires_at: null,
        updated_at: nowIso(),
      })
      .where("status", "=", "idle")
      .execute();
    this.renewTask.start();
  }

  async onModuleDestroy(): Promise<void> {
    this.unregisterModelBridge?.();
    this.unregisterModelBridge = null;
    this.stopped = true;
    this.turnInFlight = false;
    this.renewTask.stop();
    const active = this.active;
    this.active = null;
    if (!active) return;
    active.unsubscribe();
    active.activityHints.clear();
    if (active.turnTimer) clearTimeout(active.turnTimer);
    await active.engine.dispose?.().catch(() => undefined);
    await this.tokens.revokeRouter(active.modelTokenId, "router_stopped").catch(() => undefined);
    await this.db
      .updateTable("router_sessions")
      .set({
        status: "failed",
        last_error: "control_plane_stopped",
        tool_token_hash: null,
        tool_token_expires_at: null,
        updated_at: nowIso(),
      })
      .where("conversation_id", "=", this.conversationId ?? "")
      .execute()
      .catch(() => undefined);
  }

  /**
   * A bounded liveness check for the host Router Pi runtime. It proves the
   * configured executable/script exists and reports its version without
   * starting a model session or touching provider credentials.
   */
  async preflight(timeoutMs = 10_000): Promise<{ ok: boolean; message: string | null }> {
    return preflightRouterRuntime({
      piBinary: this.piBinary,
      piArgsPrefix: this.piArgsPrefix,
      env: this.env,
      timeoutMs,
    });
  }

  /** The Router's single host conversation, created lazily on first use. */
  async mainConversationId(): Promise<string> {
    return this.ensureConversation();
  }

  /** True while a turn is in flight or a Router session is still starting. */
  isBusy(): boolean {
    return this.turnInFlight || this.sessionPromise !== null;
  }

  async view(): Promise<RouterView> {
    const conversationId = await this.ensureConversation();
    const row = await this.requireSessionRow(conversationId);
    const messageCount = await this.db
      .selectFrom("router_messages")
      .select((builder) => builder.fn.countAll<number>().as("count"))
      .where("conversation_id", "=", conversationId)
      .executeTakeFirst();
    const selection = await this.selectionInfo();
    const active = this.active;
    const activity = active
      ? turnActivityView({
          turnId: active.turnId,
          startedAt: active.turnStartedAt,
          lastTool: active.lastTool,
          textBuffer: active.textBuffer,
        })
      : null;
    return {
      ...(activity ? { activity } : {}),
      conversationId,
      status: this.turnInFlight ? "running" : normalizeStatus(row.status),
      providerId: row.provider_id,
      modelId: row.model_id,
      selectedProviderId: selection.providerId,
      selectedModelId: selection.modelId,
      selectionSource: selection.source,
      selectionLockedByEnv: selection.locked,
      engineVersion: row.engine_version,
      sessionVersion: row.session_version,
      lastError: row.last_error,
      lastActiveAt: row.last_active_at,
      tools: this.tools.definitions(),
      messageCount: Number(messageCount?.count ?? 0),
    };
  }

  private async selectionInfo(): Promise<{
    providerId: string | null;
    modelId: string | null;
    source: ModelSelectionSource;
    locked: boolean;
  }> {
    const envProvider = this.env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim();
    const envModel = this.env.AGENT_IN_BOX_ROUTER_MODEL?.trim();
    const environment = selectRouterSelection({ envProvider, envModel, providers: [] });
    if (environment.source === "env") {
      try {
        const resolved = await resolveEffectiveRouterModel(this.providers, this.settings, this.env);
        return {
          providerId: resolved.provider.id,
          modelId: resolved.model.id,
          source: "env",
          locked: true,
        };
      } catch {
        return environment;
      }
    }
    const saved = (await this.settings?.modelSelection())?.router ?? null;
    const providers = saved ? [] : await this.providers.list();
    return selectRouterSelection({ envProvider, envModel, saved, providers });
  }

  async messages(limit = 100): Promise<RouterMessageRecord[]> {
    const conversationId = await this.ensureConversation();
    const rows = await this.db
      .selectFrom("router_messages")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(200, limit)))
      .execute();
    return rows.reverse().map(toRouterMessageRecord);
  }

  async toolCalls(limit = 50): Promise<RouterToolCallRecord[]> {
    const conversationId = await this.ensureConversation();
    const rows = await this.db
      .selectFrom("router_tool_calls")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(200, limit)))
      .execute();
    return rows.reverse().map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      toolName: row.tool_name,
      args: parseJson(row.args_json),
      status: row.status === "ok" ? "ok" : "error",
      errorCode: row.error_code,
      errorMessage: row.error_message,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
    }));
  }

  async send(
    textInput: unknown,
    turnIdInput?: string | null,
    options?: RouterSendOptions,
  ): Promise<RouterSendResult> {
    const text = validateRouterText(textInput);
    const requestedTurn = typeof turnIdInput === "string" ? turnIdInput.trim() : "";
    if (requestedTurn && !/^[A-Za-z0-9._:-]{1,200}$/.test(requestedTurn)) {
      throw new PersistenceError("validation_failed", "Router turnId 格式无效");
    }
    const source = validateRouterMessageSource(options?.source);
    const explicitSkillIds = options?.skillIds ?? [];
    if (
      !Array.isArray(explicitSkillIds) ||
      explicitSkillIds.some((id) => typeof id !== "string" || !isRouterSkillId(id))
    ) {
      throw new PersistenceError("validation_failed", "包含未知或不受信任的 Router 内置技能 ID");
    }
    const eventKind =
      typeof options?.eventKind === "string" && options.eventKind.trim()
        ? options.eventKind.trim().slice(0, 80)
        : null;
    // Resolve skills before mutating session state: strict allowlist only.
    const turnSkills = selectTurnSkills({
      text,
      source,
      eventKind,
      skillIds: explicitSkillIds,
    });

    const turnId = requestedTurn || randomUUID();
    const conversationId = await this.ensureConversation();
    const current = await this.requireSessionRow(conversationId);
    if (this.turnInFlight || current.status === "running") {
      throw new PersistenceError("conflict", "Router 仍在处理上一条消息，请稍候或中止");
    }
    this.turnInFlight = true;
    let active: ActiveRouter | null = null;
    try {
      const activePrinciples = await this.principles.activeForPrompt().catch(() => []);
      const principlesKey = principlesSignature(activePrinciples);
      const previousTurnPrinciplesKey = this.lastTurnPrinciplesKey;
      // A running Pi process receives --system-prompt only at launch. When
      // principles were approved, edited or deprecated, reload the native
      // session with an updated system prompt instead of serving stale rules.
      if (this.active && this.active.principlesKey !== principlesKey) {
        await this.recycleSessionForPrinciplesRefresh(conversationId, this.active);
      }

      const messageRole: "user" | "assistant" = source === "router" ? "assistant" : "user";
      const userMessage = await this.appendMessage(
        conversationId,
        messageRole,
        text,
        turnId,
        source,
      );
      await this.db
        .updateTable("router_sessions")
        .set({
          status: "running",
          active_turn_id: turnId,
          last_error: null,
          last_active_at: nowIso(),
          updated_at: nowIso(),
        })
        .where("conversation_id", "=", conversationId)
        .execute();
      await this.outbox.append(
        "router.status_changed",
        { conversationId, status: "running", error: null, turnId },
        nowIso(),
      );
      const session = await this.ensureSession(conversationId);
      active = session;
      session.turnId = turnId;
      session.textBuffer = "";
      session.aborting = false;
      session.lastTool = null;
      session.turnStartedAt = nowIso();
      await this.db
        .updateTable("router_sessions")
        .set({ status: "running", last_error: null, updated_at: nowIso() })
        .where("conversation_id", "=", conversationId)
        .execute();
      if (session.turnTimer) clearTimeout(session.turnTimer);
      session.turnTimer = setTimeout(
        () => void this.timeoutTurn(conversationId, session),
        this.turnTimeoutMs,
      );
      session.turnTimer.unref();

      const promptBlocks = [
        formatTurnSourceNotice(source, eventKind),
        buildLoadedSkillsSection(turnSkills),
      ].filter((block) => block.length > 0);
      if (
        (previousTurnPrinciplesKey !== null && previousTurnPrinciplesKey !== principlesKey) ||
        session.principlesKey !== principlesKey
      ) {
        promptBlocks.push(buildPrinciplesRefreshBlock(activePrinciples));
      }
      session.principlesKey = principlesKey;
      this.lastTurnPrinciplesKey = principlesKey;
      const engineText = promptBlocks.length > 0 ? `${promptBlocks.join("\n\n")}\n\n${text}` : text;

      await session.engine.prompt(session.sessionId, { text: engineText });

      if (turnSkills.length > 0) {
        await this.outbox
          .append(
            "router.skills_loaded",
            {
              conversationId,
              messageId: userMessage.id,
              turnId,
              source,
              skills: turnSkills.map((skill) => ({ id: skill.id, version: skill.version })),
            },
            nowIso(),
          )
          .catch((error: unknown) => {
            this.logger.warn(`Router skill audit append failed: ${errorMessage(error)}`);
          });
      }
      if (source === "human_user") {
        const learned = await learnFromHumanUserMessage(this.principles, {
          text,
          messageId: userMessage.id,
          turnId,
        }).catch((error: unknown) => {
          this.logger.warn(`Router preference learning failed: ${errorMessage(error)}`);
          return null;
        });
        if (learned && learned.proposed.length > 0) {
          this.logger.log(
            `Proposed ${learned.proposed.length} candidate preference principle(s) from human message ${userMessage.id}`,
          );
        }
      }
      return {
        conversationId,
        status: "running",
        message: userMessage,
      };
    } catch (error) {
      const message = errorMessage(error);
      await this.markFailed(conversationId, active, message);
      throw error instanceof PersistenceError
        ? error
        : new PersistenceError("unavailable", `Router 回合启动失败：${message}`);
    }
  }

  async abort(): Promise<RouterView> {
    const conversationId = await this.ensureConversation();
    const active = this.active;
    if (!active) {
      throw new PersistenceError("conflict", "Router 会话未连接");
    }
    this.toolBroker.cancel(conversationId);
    active.aborting = true;
    try {
      await active.engine.abort(active.sessionId);
    } catch (error) {
      this.logger.warn(`Router abort RPC failed: ${errorMessage(error)}`);
    }
    await this.finishTurn(conversationId, active, null);
    return this.view();
  }

  async configure(input: RouterConfigUpdate): Promise<RouterView> {
    const envProvider = this.env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim();
    const envModel = this.env.AGENT_IN_BOX_ROUTER_MODEL?.trim();
    if (envProvider || envModel) {
      throw new PersistenceError(
        "conflict",
        "Router 模型由 AGENT_IN_BOX_ROUTER_PROVIDER/MODEL 环境变量锁定，不能在界面切换",
      );
    }
    if (
      typeof input?.providerId !== "string" ||
      !input.providerId.trim() ||
      typeof input.model !== "string" ||
      !input.model.trim()
    ) {
      throw new PersistenceError("validation_failed", "必须选择 Provider 和模型");
    }
    if (!this.settings) {
      throw new PersistenceError("unavailable", "模型设置服务不可用");
    }
    const selection = {
      providerId: input.providerId.trim(),
      model: input.model.trim(),
    };
    await this.providers.resolve(selection.providerId, selection.model, "router");
    await this.assertRouterIdleForSwitch();

    await this.settings.updateModelSelection({ router: selection });
    await this.applyRouterSelectionToSessions(selection);
    return this.view();
  }

  /** Bridge preflight used by PUT /models/configuration before any write. */
  async assertCanApplyModelSelection(selection: ModelSelection): Promise<void> {
    const envProvider = this.env.AGENT_IN_BOX_ROUTER_PROVIDER?.trim();
    const envModel = this.env.AGENT_IN_BOX_ROUTER_MODEL?.trim();
    if (envProvider || envModel) {
      throw new PersistenceError(
        "conflict",
        "Router 模型由 AGENT_IN_BOX_ROUTER_PROVIDER/MODEL 环境变量锁定，不能在界面切换",
      );
    }
    if (
      !selection ||
      typeof selection.providerId !== "string" ||
      !selection.providerId.trim() ||
      typeof selection.model !== "string" ||
      !selection.model.trim()
    ) {
      throw new PersistenceError("validation_failed", "必须选择 Provider 和模型");
    }
    await this.providers.resolve(selection.providerId.trim(), selection.model.trim(), "router");
    await this.assertRouterIdleForSwitch();
  }

  /**
   * Bridge apply used after settings were written once. Never interrupts a turn
   * that started after preflight, and never rewrites model settings itself.
   */
  async applyModelSelection(selection: ModelSelection): Promise<void> {
    if (
      !selection ||
      typeof selection.providerId !== "string" ||
      !selection.providerId.trim() ||
      typeof selection.model !== "string" ||
      !selection.model.trim()
    ) {
      throw new PersistenceError("validation_failed", "必须选择 Provider 和模型");
    }
    const normalized = {
      providerId: selection.providerId.trim(),
      model: selection.model.trim(),
    };
    if (!(await this.isRouterIdleForSwitch())) return;
    await this.applyRouterSelectionToSessions(normalized);
  }

  private async assertRouterIdleForSwitch(): Promise<void> {
    if (!(await this.isRouterIdleForSwitch())) {
      throw new PersistenceError("conflict", "Router 正在处理回合，请稍候或中止后再切换模型");
    }
  }

  private async isRouterIdleForSwitch(): Promise<boolean> {
    if (this.turnInFlight || this.sessionPromise !== null) return false;
    const conversationId = await this.existingRouterConversationId();
    if (!conversationId) return true;
    const row = await this.db
      .selectFrom("router_sessions")
      .select("status")
      .where("conversation_id", "=", conversationId)
      .executeTakeFirst();
    return row?.status !== "running";
  }

  private async existingRouterConversationId(): Promise<string | null> {
    if (this.conversationId) return this.conversationId;
    const row = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("kind", "=", "router")
      .orderBy("last_message_at", "desc")
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * Restarts or resets only what the target selection actually invalidates:
   * - An active session already on the target model keeps running untouched.
   * - An active session on another model is disposed and its token revoked so
   *   the next message starts a fresh native session on the new model.
   * - With no live process, a persisted session handle is only cleared when its
   *   provider/model differs, so same-model native resume still works.
   */
  private async applyRouterSelectionToSessions(selection: ModelSelection): Promise<void> {
    const active = this.active;
    if (
      active &&
      active.providerId === selection.providerId &&
      active.modelId === selection.model
    ) {
      return;
    }

    if (active) {
      this.active = null;
      active.unsubscribe();
      active.activityHints.clear();
      if (active.turnTimer) clearTimeout(active.turnTimer);
      const activeConversationId =
        this.conversationId ?? (await this.existingRouterConversationId());
      if (activeConversationId) this.toolBroker.cancel(activeConversationId);
      await active.engine.dispose?.().catch(() => undefined);
      await this.tokens
        .revokeRouter(active.modelTokenId, "router_model_switched")
        .catch(() => undefined);
    }

    const conversationId = await this.existingRouterConversationId();
    if (!conversationId) return;
    const row = await this.db
      .selectFrom("router_sessions")
      .select(["session_ref", "provider_id", "model_id"])
      .where("conversation_id", "=", conversationId)
      .executeTakeFirst();
    if (!row) return;
    if (!active) {
      const persistedModelChanged =
        row.provider_id !== selection.providerId || row.model_id !== selection.model;
      if (!persistedModelChanged) return;
    }

    await this.db
      .updateTable("router_sessions")
      .set({
        status: "idle",
        active_turn_id: null,
        session_ref: null,
        provider_id: null,
        model_id: null,
        tool_token_hash: null,
        tool_token_expires_at: null,
        last_error: null,
        last_active_at: nowIso(),
        updated_at: nowIso(),
      })
      .where("conversation_id", "=", conversationId)
      .execute();
    await this.outbox.append(
      "router.status_changed",
      { conversationId, status: "idle", error: null },
      nowIso(),
    );
  }

  private async ensureSession(conversationId: string): Promise<ActiveRouter> {
    if (this.active) return this.active;
    if (this.sessionPromise) return this.sessionPromise;
    this.sessionPromise = this.startSession(conversationId).finally(() => {
      this.sessionPromise = null;
    });
    return this.sessionPromise;
  }

  private async startSession(conversationId: string): Promise<ActiveRouter> {
    if (this.stopped) throw new PersistenceError("unavailable", "Router 已停止");
    const model = await resolveEffectiveRouterModel(this.providers, this.settings, this.env);
    const toolToken = randomBytes(32).toString("base64url");
    const toolTokenExpiresAt = this.now().getTime() + this.toolTokenTtlMs;
    const routerDir = path.join(this.dataRoot, "router");
    const sessionRoot = path.join(routerDir, "pi");
    const workspacePath = path.join(routerDir, "workspace");
    const extensionPath = this.extensionPathOverride ?? path.join(routerDir, "router-extension.js");
    await mkdir(sessionRoot, { recursive: true, mode: 0o700 });
    await mkdir(workspacePath, { recursive: true, mode: 0o700 });
    if (!this.extensionPathOverride) {
      await writeFile(extensionPath, routerExtensionSource(this.tools.definitions()), {
        mode: 0o600,
      });
    }
    await this.db
      .updateTable("router_sessions")
      .set({
        status: "starting",
        tool_token_hash: hash(toolToken),
        tool_token_expires_at: new Date(toolTokenExpiresAt).toISOString(),
        provider_id: model.provider.id,
        model_id: model.model.id,
        last_error: null,
        updated_at: nowIso(),
      })
      .where("conversation_id", "=", conversationId)
      .execute();
    const token = await this.tokens.issueRouter({
      conversationId,
      providerId: model.provider.id,
      model: model.model.id,
    });
    const recovered = await this.priorConversationSummary(conversationId);
    const pendingAcceptance = await this.pendingAcceptanceTasks().catch(() => []);
    const pendingDecisions = await this.pendingDecisionRequests().catch(() => []);
    const activePrinciples = await this.principles.activeForPrompt().catch(() => []);
    const systemPrompt = buildRouterSystemPrompt({
      base: DEFAULT_SYSTEM_PROMPT,
      principles: activePrinciples,
      pendingAcceptance,
      pendingDecisions,
      includeSkillCatalog: true,
      recovered,
    });
    const spec = this.sessionSpec(
      conversationId,
      workspacePath,
      model.provider.id,
      model.model.id,
      token.token,
      model.provider.api,
      model.model.reasoning === true,
      systemPrompt,
      model.model,
    );
    const engine = this.connectionFactory({
      sessionRoot,
      extensionPath,
      piBinary: this.piBinary,
      piArgsPrefix: this.piArgsPrefix,
      env: {
        ...this.env,
        AGENT_IN_BOX_ROUTER_URL: `http://127.0.0.1:${this.toolBroker.port}`,
        AGENT_IN_BOX_ROUTER_TOKEN: toolToken,
      },
    });
    const existing = await this.requireSessionRow(conversationId);
    let handle: WorkerSessionHandle;
    try {
      handle = existing.session_ref
        ? await engine.resume(existing.session_ref, spec)
        : await engine.startSession(spec);
    } catch (error) {
      await engine.dispose?.().catch(() => undefined);
      if (!existing.session_ref) {
        await this.tokens.revokeRouter(token.context.id, "router_start_failed");
        throw error;
      }
      this.logger.warn(
        `Router session resume failed; clearing it so the next message starts a recovered session: ${errorMessage(error)}`,
      );
      await this.tokens.revokeRouter(token.context.id, "router_resume_failed");
      await this.db
        .updateTable("router_sessions")
        .set({
          status: "failed",
          session_ref: null,
          tool_token_hash: null,
          tool_token_expires_at: null,
          last_error: `Router 原生会话恢复失败：${errorMessage(error)}`,
          updated_at: nowIso(),
        })
        .where("conversation_id", "=", conversationId)
        .execute();
      throw new PersistenceError(
        "unavailable",
        `Router 原生会话恢复失败；下一次消息将使用最近对话摘要启动新会话：${errorMessage(error)}`,
      );
    }
    const active: ActiveRouter = {
      engine,
      sessionId: handle.sessionId,
      providerId: model.provider.id,
      modelId: model.model.id,
      modelTokenId: token.context.id,
      toolToken,
      toolTokenExpiresAt,
      textBuffer: "",
      aborting: false,
      lastTool: null,
      turnStartedAt: null,
      activityHints: new ActivityHintThrottle(TURN_ACTIVITY_HINT_INTERVAL_MS, () =>
        this.outbox.append(TURN_ACTIVITY_HINT_TOPIC, { conversationId }, nowIso()),
      ),
      turnTimer: null,
      turnId: null,
      principlesKey: principlesSignature(activePrinciples),
      unsubscribe: () => undefined,
    };
    active.unsubscribe = this.subscribe(active, conversationId, engine, handle);
    this.active = active;
    await this.db
      .updateTable("router_sessions")
      .set({
        status: "idle",
        session_ref: handle.archiveRef ?? existing.session_ref,
        engine_type: "pi-rpc",
        engine_version: handle.engineVersion ?? PI_ENGINE_VERSION,
        session_version: handle.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
        last_active_at: nowIso(),
        updated_at: nowIso(),
      })
      .where("conversation_id", "=", conversationId)
      .execute();
    if (this.active !== active) {
      throw new PersistenceError("unavailable", "Router 进程启动后立即退出，请检查日志");
    }
    return active;
  }

  private subscribe(
    active: ActiveRouter,
    conversationId: string,
    engine: WorkerEngine,
    handle: WorkerSessionHandle,
  ): () => void {
    return engine.subscribe(handle.sessionId, (event) => {
      void this.handleEvent(conversationId, active, event).catch((error: unknown) => {
        this.logger.error(`Router event handling failed: ${errorMessage(error)}`);
      });
    });
  }

  private async handleEvent(
    conversationId: string,
    expectedActive: ActiveRouter,
    event: WorkerEngineEvent,
  ): Promise<void> {
    const active = this.active;
    if (!active || active !== expectedActive) return;
    switch (event.type) {
      case "text_delta":
        active.textBuffer = `${active.textBuffer}${event.delta}`.slice(-200_000);
        if (active.turnId) active.activityHints.notify();
        return;
      case "tool_started":
        active.lastTool = event.toolName;
        if (active.turnId) active.activityHints.notify();
        return;
      case "tool_finished":
        active.lastTool = null;
        if (active.turnId) active.activityHints.notify();
        return;
      case "turn_finished":
        // An explicit Abort/timeout handler owns the resulting state.
        if (active.aborting) return;
        await this.finishTurn(conversationId, active, null);
        return;
      case "session_failed":
        await this.persistPartialText(conversationId, active);
        await this.markFailed(conversationId, active, event.message);
        return;
      case "session_ended":
        await this.persistPartialText(conversationId, active);
        await this.markFailed(
          conversationId,
          active,
          event.reason === "cancelled"
            ? "Router 进程已停止"
            : `Router 进程异常退出（${event.reason}）`,
        );
        return;
      default:
        return;
    }
  }

  private async timeoutTurn(conversationId: string, active: ActiveRouter): Promise<void> {
    if (this.active !== active || !this.turnInFlight) return;
    this.logger.warn(`Router turn exceeded ${this.turnTimeoutMs} ms; aborting it`);
    this.toolBroker.cancel(conversationId);
    active.aborting = true;
    try {
      await active.engine.abort(active.sessionId);
    } catch (error) {
      this.logger.warn(`Router timeout abort failed: ${errorMessage(error)}`);
    }
    if (this.active !== active) return;
    await this.persistPartialText(conversationId, active);
    await this.markFailed(conversationId, active, "Router 回合超过最大时长，已中止");
  }

  private async persistPartialText(conversationId: string, active: ActiveRouter): Promise<void> {
    if (this.active !== active) return;
    const text = active.textBuffer.trim();
    active.textBuffer = "";
    if (text)
      await this.appendMessage(conversationId, "assistant", text.slice(0, 100_000), active.turnId);
  }

  private async finishTurn(
    conversationId: string,
    active: ActiveRouter,
    errorCode: string | null,
  ): Promise<void> {
    if (this.active !== active) return;
    this.toolBroker.cancel(conversationId);
    active.aborting = false;
    this.turnInFlight = false;
    if (active.turnTimer) {
      clearTimeout(active.turnTimer);
      active.turnTimer = null;
    }
    const text = active.textBuffer.trim();
    active.textBuffer = "";
    if (text) {
      await this.appendMessage(conversationId, "assistant", text.slice(0, 100_000), active.turnId);
    }
    // A replacement session may have started while the message was appended.
    if (this.active !== active) return;
    const turnId = active.turnId;
    active.turnId = null;
    active.turnStartedAt = null;
    active.lastTool = null;
    active.activityHints.clear();
    const status: RouterStatus = errorCode ? "failed" : "idle";
    const error = errorCode ? (active.aborting ? "Router 回合已被用户中止" : errorCode) : null;
    let update = this.db
      .updateTable("router_sessions")
      .set({
        status,
        active_turn_id: null,
        last_error: error,
        last_active_at: nowIso(),
        updated_at: nowIso(),
      })
      .where("conversation_id", "=", conversationId);
    if (turnId) update = update.where("active_turn_id", "=", turnId);
    await update.execute();
    await this.outbox.append(
      "router.status_changed",
      { conversationId, status, error, ...(turnId ? { turnId } : {}) },
      nowIso(),
    );
  }

  private async markFailed(
    conversationId: string,
    expectedActive: ActiveRouter | null,
    message: string,
  ): Promise<void> {
    if (expectedActive ? this.active !== expectedActive : this.active !== null) return;
    this.turnInFlight = false;
    this.toolBroker.cancel(conversationId);
    const active = this.active;
    const failedTurnId = active?.turnId ?? null;
    this.active = null;
    if (active) {
      active.unsubscribe();
      active.activityHints.clear();
      active.turnStartedAt = null;
      active.lastTool = null;
      if (active.turnTimer) clearTimeout(active.turnTimer);
      try {
        await active.engine.dispose?.();
      } catch {
        // The process is already suspect; keep the persisted failure.
      }
      await this.tokens.revokeRouter(active.modelTokenId, "router_failed");
    }
    let update = this.db
      .updateTable("router_sessions")
      .set({
        status: "failed",
        active_turn_id: null,
        last_error: message.slice(0, 2000),
        tool_token_hash: null,
        tool_token_expires_at: null,
        last_active_at: nowIso(),
        updated_at: nowIso(),
      })
      .where("conversation_id", "=", conversationId);
    if (failedTurnId) update = update.where("active_turn_id", "=", failedTurnId);
    await update.execute();
    await this.outbox.append(
      "router.status_changed",
      {
        conversationId,
        status: "failed",
        error: message.slice(0, 2000),
        ...(failedTurnId ? { turnId: failedTurnId } : {}),
      },
      nowIso(),
    );
  }

  private async renewTokens(): Promise<void> {
    const active = this.active;
    if (!active || !this.conversationId) return;
    try {
      await this.tokens.renewRouter(active.modelTokenId);
      if (this.active !== active) return;
      const expiresAt = this.now().getTime() + this.toolTokenTtlMs;
      active.toolTokenExpiresAt = expiresAt;
      await this.db
        .updateTable("router_sessions")
        .set({
          tool_token_hash: hash(active.toolToken),
          tool_token_expires_at: new Date(expiresAt).toISOString(),
          updated_at: nowIso(),
        })
        .where("conversation_id", "=", this.conversationId)
        .execute();
    } catch (error) {
      this.logger.warn(`Router token renewal failed: ${errorMessage(error)}`);
    }
  }

  /**
   * Tasks whose Worker submitted completion and passed evidence verification
   * wait for Router acceptance. The prompt input is bounded to 20 tasks with
   * objectives truncated to 200 characters.
   */
  private async pendingAcceptanceTasks(): Promise<Array<{ id: string; objective: string }>> {
    const rows = await this.db
      .selectFrom("tasks")
      .select(["id", "objective"])
      .where("status", "=", "awaiting_acceptance")
      .orderBy("updated_at", "desc")
      .orderBy("id", "desc")
      .limit(20)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      objective: row.objective.length > 200 ? row.objective.slice(0, 199) + "…" : row.objective,
    }));
  }

  /**
   * Pending offline Worker decision requests wait for the Router. The prompt
   * input is bounded to 20 entries with truncated fields.
   */
  private async pendingDecisionRequests(): Promise<
    Array<{ id: string; taskId: string; what: string; impact: string }>
  > {
    if (!this.decisionRequests) return [];
    const records = await this.decisionRequests.listPending(20);
    const truncate = (value: string): string =>
      value.length > 200 ? value.slice(0, 199) + "…" : value;
    return records.map((record) => ({
      id: record.id,
      taskId: record.taskId,
      what: truncate(record.what),
      impact: truncate(record.impact),
    }));
  }

  /**
   * A fresh Router session cannot restore hidden model context. Re-inject a
   * bounded transcript summary so the user can continue without pretending it
   * was a lossless native resume. Non-human sources are labelled explicitly so
   * automated events are never replayed as user utterances.
   */
  private async priorConversationSummary(conversationId: string): Promise<string> {
    const rows = await this.db
      .selectFrom("router_messages")
      .select(["role", "content", "source"])
      .where("conversation_id", "=", conversationId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(12)
      .execute();
    return formatPriorConversationSummary(rows);
  }

  /**
   * Reloads the idle native Pi session so its launch-time `--system-prompt`
   * carries the current active principles. Keeps `session_ref` so native
   * history is resumed rather than discarded.
   */
  private async recycleSessionForPrinciplesRefresh(
    conversationId: string,
    active: ActiveRouter,
  ): Promise<void> {
    if (this.active !== active) return;
    this.active = null;
    active.unsubscribe();
    active.activityHints.clear();
    if (active.turnTimer) {
      clearTimeout(active.turnTimer);
      active.turnTimer = null;
    }
    await active.engine.dispose?.().catch(() => undefined);
    await this.tokens
      .revokeRouter(active.modelTokenId, "router_principles_refresh")
      .catch(() => undefined);
    this.logger.log(`Router principles changed; refreshing session context for ${conversationId}`);
  }

  private sessionSpec(
    conversationId: string,
    workspacePath: string,
    providerId: string,
    modelId: string,
    routerToken: string,
    api: "openai-completions" | "anthropic-messages",
    reasoning: boolean,
    systemPrompt?: string,
    modelFields?: Pick<ModelDefinition, "name" | "input" | "contextWindow" | "maxTokens">,
  ): WorkerSessionSpec {
    return createRouterSessionSpec({
      conversationId,
      workspacePath,
      providerId,
      modelId,
      routerToken,
      brokerBaseUrl: `http://127.0.0.1:${this.broker.port}`,
      api,
      reasoning,
      ...(modelFields?.name !== undefined ? { name: modelFields.name } : {}),
      ...(modelFields?.input !== undefined ? { input: modelFields.input } : {}),
      ...(modelFields?.contextWindow !== undefined
        ? { contextWindow: modelFields.contextWindow }
        : {}),
      ...(modelFields?.maxTokens !== undefined ? { maxTokens: modelFields.maxTokens } : {}),
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    });
  }

  private async ensureConversation(): Promise<string> {
    if (this.conversationId) return this.conversationId;
    if (this.conversationPromise) return this.conversationPromise;
    this.conversationPromise = this.loadOrCreateConversation().finally(() => {
      this.conversationPromise = null;
    });
    return this.conversationPromise;
  }

  private async loadOrCreateConversation(): Promise<string> {
    const existing = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("kind", "=", "router")
      .orderBy("last_message_at", "desc")
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (existing) {
      this.conversationId = existing.id;
      return existing.id;
    }
    const now = nowIso();
    const id = randomUUID();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("conversations")
        .values({
          id,
          kind: "router",
          project_id: null,
          title: "Router 主会话",
          created_at: now,
          last_message_at: now,
        })
        .execute();
      await trx
        .insertInto("router_sessions")
        .values({
          conversation_id: id,
          status: "idle",
          session_ref: null,
          engine_type: "pi-rpc",
          engine_version: PI_ENGINE_VERSION,
          session_version: PI_SESSION_FORMAT_VERSION,
          provider_id: null,
          model_id: null,
          tool_token_hash: null,
          tool_token_expires_at: null,
          last_active_at: now,
          last_error: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    this.conversationId = id;
    return id;
  }

  private async requireSessionRow(conversationId: string): Promise<{
    conversation_id: string;
    status: string;
    session_ref: string | null;
    provider_id: string | null;
    model_id: string | null;
    engine_version: string;
    session_version: string;
    last_error: string | null;
    last_active_at: string;
  }> {
    const row = await this.db
      .selectFrom("router_sessions")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .executeTakeFirst();
    if (row) return row;
    const now = nowIso();
    await this.db
      .insertInto("router_sessions")
      .values({
        conversation_id: conversationId,
        status: "idle",
        session_ref: null,
        engine_type: "pi-rpc",
        engine_version: PI_ENGINE_VERSION,
        session_version: PI_SESSION_FORMAT_VERSION,
        provider_id: null,
        model_id: null,
        tool_token_hash: null,
        tool_token_expires_at: null,
        last_active_at: now,
        last_error: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) => conflict.column("conversation_id").doNothing())
      .execute();
    return this.db
      .selectFrom("router_sessions")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .executeTakeFirstOrThrow();
  }

  private async appendMessage(
    conversationId: string,
    role: "user" | "assistant",
    content: string,
    turnId?: string | null,
    source?: RouterMessageSource,
  ): Promise<RouterMessageRecord> {
    const now = nowIso();
    const id = randomUUID();
    const resolvedSource: RouterMessageSource =
      source ?? (role === "assistant" ? "router" : "human_user");
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("router_messages")
        .values({
          id,
          conversation_id: conversationId,
          role,
          content: content.slice(0, 100_000),
          source: resolvedSource,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable("conversations")
        .set({ last_message_at: now })
        .where("id", "=", conversationId)
        .execute();
    });
    await this.outbox.append(
      "router.message",
      {
        conversationId,
        messageId: id,
        role,
        source: resolvedSource,
        ...(turnId ? { turnId } : {}),
      },
      now,
    );
    return {
      id,
      conversationId,
      role,
      content: content.slice(0, 100_000),
      source: resolvedSource,
      createdAt: now,
    };
  }
}

function principlesSignature(
  principles: readonly Pick<
    RouterPrincipleRecord,
    "id" | "version" | "priority" | "title" | "statement"
  >[],
): string {
  const canonical = principles.map((item) => [
    item.id,
    item.version,
    item.priority,
    item.title,
    item.statement,
  ]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

const PRINCIPLES_REFRESH_MAX_CHARS = 3_000;

function buildPrinciplesRefreshBlock(principles: readonly RouterPrincipleRecord[]): string {
  const lines: string[] = [
    "## 最新生效决策原则（覆盖此前快照）",
    "决策原则自本会话上次快照后已更新，以下清单为本轮及后续决策的最新依据；如与早期上下文冲突，以本清单为准。",
  ];
  let used = lines.join("\n").length;
  for (const principle of principles) {
    const line = `- [${principle.id}] ${principle.title}：${principle.statement}`;
    if (used + line.length + 1 > PRINCIPLES_REFRESH_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (principles.length === 0) {
    lines.push("- （当前没有生效中的自定义原则）");
  }
  return lines.join("\n");
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
