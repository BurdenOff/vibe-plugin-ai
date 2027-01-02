/**
 * AI Session REST API Routes
 *
 * Elysia routes for AI session management. Sessions connect to
 * AI provider plugins via the ServiceRegistry.
 * Mounted at /api/ai/sessions by the plugin system.
 */

import { Elysia, t } from "elysia";
import { existsSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { SessionDatabase, SessionStatus } from "../db/sessions.js";
import type { LogDatabase } from "../db/logs.js";
import type { DispatchedPromptDatabase } from "../db/dispatched-prompts.js";
import type { FileDatabase } from "../db/files.js";
import type { QueueDatabase } from "../db/queue.js";
import { getDataDir } from "../db/data-dir.js";
import type {
  AIProviderCapabilities,
  PermissionMode,
  ProviderMode,
} from "../provider.js";
import {
  checkRemoteFullAutoGate,
  isValidPermissionMode,
  laneSetupCommandsAllowed,
  resolveProviderSupportedPermissionModes,
  validatePermissionModeForProvider,
  type PermissionAwareProvider,
  type RemoteGateHostServices,
} from "./permission-guard.js";
import {
  resolveAttachmentContexts,
  sanitizeClientContexts,
} from "../services/attachments.js";
import {
  applySessionMcpSelection,
  providerSessionConfig,
  withoutAgentOwnedConfig,
} from "../services/session-mcp.js";
import {
  sessionAttentionFields,
  trackActivity,
  type ActivityReporter,
} from "../services/activity-events.js";
import {
  protectLaneConfig,
  type LaneRecord,
  type LaneService,
} from "../services/lanes.js";
import { laneErrorResponse } from "./lanes.js";
import {
  ReplyTurnBusyError,
  providerErrorDetails,
  ReplyTurnStore,
  type ReplyTurnSnapshot,
} from "../services/reply-turns.js";
import { CancelLog, recordIncompleteReply } from "../services/partial-reply.js";
import {
  runProviderStreamWithResult,
  type ProviderStreamPrompt,
} from "./stream.js";

interface AIProviderSummary {
  pluginName: string;
  name?: string;
  displayName?: string;
  isDefault: boolean;
  currentMode?: ProviderMode;
  defaultMode?: ProviderMode;
  supportedModes?: ProviderMode[];
  unsupportedModes?: ProviderMode[];
  supportedPermissionModes?: PermissionMode[];
  supportedPermissionModesByMode?: Partial<
    Record<ProviderMode, PermissionMode[]>
  >;
  capabilities?: AIProviderCapabilities;
  configuredDefault?: boolean;
  installed?: boolean;
  ready?: boolean;
  version?: string;
  statusMessage?: string;
  nextStep?: string;
  statusCheckedAt?: string;
  statusChecking?: boolean;
}

/**
 * Longest wait of the provider list for slow status checks (BOFF-37032).
 * The web app reads the list through the VibeControls service, which ends a
 * slow answer; on a loaded agent the first list call used to wait for every
 * provider's check (about 20 s) and failed there. Checks that take longer go
 * on in the background and the list marks those providers `statusChecking`.
 * `?wait=<ms>` asks for a different wait (at most the tracker's timeout).
 */
export const PROVIDER_LIST_WAIT_MS = 3_000;

function listWaitMs(wait: string | undefined): number {
  if (wait === undefined || wait.trim() === "") return PROVIDER_LIST_WAIT_MS;
  const ms = Number(wait);
  return Number.isFinite(ms) && ms >= 0 ? ms : PROVIDER_LIST_WAIT_MS;
}

interface ModeAwareProvider extends PermissionAwareProvider {
  setMode?: (mode: ProviderMode) => void;
  getSupportedModes?: () => ProviderMode[];
}

function isProviderMode(mode: unknown): mode is ProviderMode {
  return mode === "sdk" || mode === "cli";
}

function providerSupportsMode(
  provider: ModeAwareProvider,
  mode: ProviderMode,
): boolean {
  const modes = provider.getSupportedModes?.();
  return !modes || modes.includes(mode);
}

/** `?after=` as a non-negative whole number; anything else reads as 0. */
function parseAfter(raw: string | undefined): number {
  if (!raw) return 0;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export interface SessionRouteDeps {
  sessionDb: SessionDatabase;
  logDb: LogDatabase;
  dispatchDb?: DispatchedPromptDatabase;
  fileDb?: FileDatabase;
  queueDb?: QueueDatabase;
  getAIProvider: (agentType: string) => unknown | undefined;
  listAIProviders: () => AIProviderSummary[];
  /**
   * Same list with each provider's install/readiness state checked first
   * (BOFF-33913). Falls back to `listAIProviders` when not wired.
   */
  listAIProvidersWithStatus?: (options?: {
    force?: boolean;
    waitMs?: number;
  }) => Promise<AIProviderSummary[]>;
  hostServices?: RemoteGateHostServices | null;
  /** Reports task.started / completed / failed to the workspace. */
  activity?: ActivityReporter;
  /** Git worktree lanes (BOFF-23750); sessions may start in a new lane. */
  lanes?: LaneService;
  /**
   * Background chat turns (BOFF-36183). One store per route set; tests pass
   * their own to control time and ids.
   */
  replyTurns?: ReplyTurnStore;
  /**
   * When sessions were asked to stop (BOFF-37032), shared with the cancel
   * route, so a stopped reply is saved as stopped, not as a failure.
   */
  cancelLog?: CancelLog;
}

/**
 * Permanently purge a session and all related local artifacts:
 * attachment files on disk, attachment metadata, session logs, dispatched
 * prompt copies, queue entries, and finally the session record itself.
 *
 * The session record is deleted LAST so that if any dependent erasure step
 * fails, the session remains addressable and the caller can safely retry.
 */
async function purgeSessionCascade(
  sessionId: string,
  agentType: string,
  deps: SessionRouteDeps,
): Promise<{
  logsDeleted: number;
  dispatchedPromptsDeleted: number;
  filesDeleted: number;
  queueItemsDeleted: number;
}> {
  const provider = deps.getAIProvider(agentType) as
    | {
        cancelRequest?: (sessionId: string) => Promise<void>;
        destroySession?: (sessionId: string) => Promise<void>;
      }
    | undefined;

  // Quiesce any in-flight writer before purging records so late completions
  // cannot re-persist orphaned logs for the deleted session.
  deps.logDb.markSessionPurged(sessionId);

  if (provider?.cancelRequest) {
    try {
      await provider.cancelRequest(sessionId);
    } catch {
      // Best-effort cancellation of any active prompt request
    }
  }

  if (provider?.destroySession) {
    try {
      await provider.destroySession(sessionId);
    } catch {
      // Best-effort provider runtime teardown
    }
  }

  let filesDeleted = 0;
  if (deps.fileDb) {
    const files = deps.fileDb.list(sessionId);
    for (const file of files) {
      try {
        if (existsSync(file.path)) {
          unlinkSync(file.path);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw new Error(
            `Failed to delete attachment file '${file.filename}': ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
      }
    }
    const sessionFilesDir = join(getDataDir(), "ai-files", sessionId);
    if (existsSync(sessionFilesDir)) {
      rmSync(sessionFilesDir, { recursive: true, force: true });
    }
    filesDeleted = await deps.fileDb.deleteBySessionDurable(sessionId);
  }

  const logsDeleted = await deps.logDb.deleteBySessionDurable(sessionId);
  const dispatchedPromptsDeleted = deps.dispatchDb
    ? await deps.dispatchDb.deleteBySessionDurable(sessionId)
    : 0;
  const queueItemsDeleted = deps.queueDb
    ? await deps.queueDb.deleteBySessionDurable(sessionId)
    : 0;

  await deps.sessionDb.purge(sessionId);

  return {
    logsDeleted,
    dispatchedPromptsDeleted,
    filesDeleted,
    queueItemsDeleted,
  };
}

export function createSessionRoutes(deps: SessionRouteDeps) {
  const {
    sessionDb,
    logDb,
    fileDb,
    getAIProvider,
    listAIProviders,
    listAIProvidersWithStatus,
    hostServices,
    activity,
    lanes,
  } = deps;
  const replyTurns = deps.replyTurns ?? new ReplyTurnStore();
  const cancelLog = deps.cancelLog ?? new CancelLog();

  const providersWithStatus = async (query: {
    refresh?: string;
    wait?: string;
  }): Promise<AIProviderSummary[]> => {
    if (!listAIProvidersWithStatus) return listAIProviders();
    const force = query.refresh === "1" || query.refresh === "true";
    return listAIProvidersWithStatus({ force, waitMs: listWaitMs(query.wait) });
  };

  const resolveEffectiveExecMode = (
    provider: ModeAwareProvider,
    explicitMode: unknown,
    fallbackMode?: unknown,
  ): ProviderMode => {
    if (isProviderMode(explicitMode)) return explicitMode;
    if (isProviderMode(fallbackMode)) return fallbackMode;
    return provider.getMode?.() ?? "cli";
  };

  return (
    new Elysia()
      // ── GET /sessions — List sessions ─────────────────────────────────
      .get(
        "/sessions",
        ({ query }) => {
          const filter: {
            agentType?: string;
            status?: SessionStatus;
            search?: string;
            vibeId?: string;
            agentId?: string;
            contextLevel?: string;
          } = {};
          if (query.agentType) filter.agentType = query.agentType;
          if (query.status) filter.status = query.status as SessionStatus;
          if (query.search) filter.search = query.search;
          if (query.vibeId) filter.vibeId = query.vibeId;
          if (query.agentId) filter.agentId = query.agentId;
          if (query.contextLevel) filter.contextLevel = query.contextLevel;

          const pagination = {
            limit: query.limit ? parseInt(query.limit, 10) : 50,
            offset: query.offset ? parseInt(query.offset, 10) : 0,
          };

          return sessionDb.list(
            Object.keys(filter).length > 0 ? filter : undefined,
            pagination,
          );
        },
        {
          query: t.Object({
            agentType: t.Optional(t.String()),
            status: t.Optional(t.String()),
            search: t.Optional(t.String()),
            vibeId: t.Optional(t.String()),
            agentId: t.Optional(t.String()),
            contextLevel: t.Optional(t.String()),
            limit: t.Optional(t.String()),
            offset: t.Optional(t.String()),
          }),
        },
      )

      // ── GET /sessions/providers — List available AI providers ──────────
      // Each entry carries installed/ready/nextStep; `?refresh=1` re-checks
      // instead of using the 30 s cache (BOFF-33913). Slow checks do not hold
      // the answer longer than PROVIDER_LIST_WAIT_MS (BOFF-37032).
      .get(
        "/sessions/providers",
        async ({ query }) => ({
          providers: await providersWithStatus(query),
        }),
        {
          query: t.Object({
            refresh: t.Optional(t.String()),
            wait: t.Optional(t.String()),
          }),
        },
      )

      // ── GET /providers — Alias listing available AI providers ─────────
      .get(
        "/providers",
        async ({ query }) => ({
          providers: await providersWithStatus(query),
        }),
        {
          query: t.Object({
            refresh: t.Optional(t.String()),
            wait: t.Optional(t.String()),
          }),
        },
      )

      // ── GET /capabilities — Provider capability + permission metadata ─
      .get("/capabilities", () => {
        const providers = listAIProviders().map((p) => ({
          pluginName: p.pluginName,
          name: p.name ?? p.pluginName,
          displayName: p.displayName ?? p.pluginName,
          currentMode: p.currentMode ?? "cli",
          supportedModes: p.supportedModes ?? [],
          supportedPermissionModes: p.supportedPermissionModes ?? [],
          supportedPermissionModesByMode:
            p.supportedPermissionModesByMode ?? {},
          capabilities: p.capabilities,
        }));
        return { providers };
      })

      // ── GET /capabilities/:provider — Single provider capabilities ────
      .get(
        "/capabilities/:provider",
        ({ params, set }) => {
          const found = listAIProviders().find(
            (p) =>
              p.pluginName === params.provider || p.name === params.provider,
          );
          if (!found) {
            set.status = 404;
            return {
              error: `Provider '${params.provider}' not found`,
              availableProviders: listAIProviders().map((p) => p.pluginName),
            };
          }
          return {
            pluginName: found.pluginName,
            name: found.name ?? found.pluginName,
            displayName: found.displayName ?? found.pluginName,
            currentMode: found.currentMode ?? "cli",
            supportedModes: found.supportedModes ?? [],
            supportedPermissionModes: found.supportedPermissionModes ?? [],
            supportedPermissionModesByMode:
              found.supportedPermissionModesByMode ?? {},
            capabilities: found.capabilities,
          };
        },
        { params: t.Object({ provider: t.String() }) },
      )

      // ── GET /sessions/:id — Get session detail ────────────────────────
      .get(
        "/sessions/:id",
        ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }
          return session;
        },
        { params: t.Object({ id: t.String() }) },
      )

      // ── POST /sessions — Create session ───────────────────────────────
      .post(
        "/sessions",
        async ({ body, set }) => {
          // Check if provider is available
          const provider = getAIProvider(body.agentType) as
            | {
                createSession?: (
                  config: Record<string, unknown>,
                ) => Promise<unknown>;
                setMode?: (mode: ProviderMode) => void;
                getSupportedModes?: () => ProviderMode[];
              }
            | undefined;

          if (!provider) {
            set.status = 400;
            return {
              error: `No AI provider registered for agent type '${body.agentType}'. Install the corresponding plugin (e.g., @vibecontrols/vibe-plugin-${body.agentType}).`,
              availableProviders: listAIProviders(),
            };
          }

          // Stamp the conversation's "context bucket" identity into config so the
          // list endpoint can filter by it (vibe / agent context). These survive
          // on the durable session record; the agent does not auth per-user — any
          // vibe member who reaches this agent sees the vibe's sessions, matching
          // the SHARED_WITH_VIBE semantics of the backend's linked entities.
          const contextPatch: Record<string, unknown> = {};
          if (body.vibeId) contextPatch.vibeId = body.vibeId;
          if (body.agentId) contextPatch.agentId = body.agentId;
          if (body.contextLevel) contextPatch.contextLevel = body.contextLevel;
          if (body.workspaceId) contextPatch.workspaceId = body.workspaceId;
          if (body.createdByUserId)
            contextPatch.createdByUserId = body.createdByUserId;
          // mcpConfig and additionalDirectories are agent-owned (see
          // AGENT_OWNED_SESSION_CONFIG_KEYS): a client value is dropped.
          // `lane` is agent-owned too: only a lane created below sets it.
          const config = protectLaneConfig({
            ...withoutAgentOwnedConfig(
              body.config as Record<string, unknown> | undefined,
            ),
            ...contextPatch,
          });
          const providerConfig =
            typeof config.providerConfig === "object" &&
            config.providerConfig !== null
              ? (config.providerConfig as Record<string, unknown>)
              : {};
          const requestedMode = config["mode"];
          if (isProviderMode(requestedMode)) {
            if (!providerSupportsMode(provider, requestedMode)) {
              set.status = 400;
              return {
                error: `Provider '${body.agentType}' does not support ${requestedMode.toUpperCase()} mode`,
                availableProviders: listAIProviders(),
              };
            }
          }

          // Validate permissionMode against provider capabilities BEFORE
          // mutating provider mode or creating a session (BOFF-25846).
          const effectiveExecMode = resolveEffectiveExecMode(
            provider as ModeAwareProvider,
            requestedMode,
          );
          if (config["permissionMode"] !== undefined) {
            const pmCheck = validatePermissionModeForProvider({
              permissionMode: config["permissionMode"],
              provider: provider as ModeAwareProvider,
              agentType: body.agentType,
              execMode: effectiveExecMode,
              allowSdkDefaultAcceptEdits: true,
            });
            if (!pmCheck.ok) {
              set.status = pmCheck.status;
              return {
                error: pmCheck.error,
                supportedPermissionModes: pmCheck.supportedPermissionModes,
              };
            }
            if (pmCheck.mode === undefined) {
              delete config["permissionMode"];
            } else {
              config["permissionMode"] = pmCheck.mode;
            }

            if (pmCheck.mode === "fullAuto") {
              const denied = await checkRemoteFullAutoGate(hostServices);
              if (denied) {
                hostServices?.audit?.emit?.("ai.permission.full_auto_denied", {
                  route: "POST /sessions",
                  agentType: body.agentType,
                });
                set.status = 403;
                return {
                  error: "Forbidden",
                  code: "REMOTE_FULL_AUTO_DENIED",
                  message: denied,
                };
              }
            }
          }

          // Start in a new lane (BOFF-23750): a branch in its own worktree,
          // so this session never shares a working copy with another one.
          let lane: LaneRecord | null = null;
          if (body.lane) {
            if (!lanes) {
              set.status = 501;
              return {
                error: "This agent's AI plugin cannot create lanes.",
                code: "LANES_UNAVAILABLE",
                nextStep:
                  "Update the AI plugin on the agent: vibe plugin update @vibecontrols/vibe-plugin-ai",
              };
            }
            try {
              lane = await lanes.create({
                repoPath: body.lane.repoPath,
                baseRef: body.lane.baseRef,
                branch: body.lane.branch,
                name: body.name,
                vibeId: body.vibeId ?? null,
                createdByUserId: body.createdByUserId ?? null,
                allowSetupCommands:
                  await laneSetupCommandsAllowed(hostServices),
              });
            } catch (err) {
              return laneErrorResponse(err, set);
            }
            config["workingDirectory"] = lane.worktreePath;
            config["lane"] = {
              id: lane.id,
              branch: lane.branch,
              baseRef: lane.baseRef,
              repoRoot: lane.repoRoot,
            };
          }

          if (isProviderMode(requestedMode)) {
            provider.setMode?.(requestedMode);
          }

          // Create local record. Durable to disk before returning so the
          // sessionId we hand back is immediately readable by a CLI/SDK.
          const session = await sessionDb.create({
            name: body.name,
            agentType: body.agentType,
            providerPlugin: body.agentType,
            config,
          });

          // Initialize provider session
          try {
            if (provider.createSession) {
              await provider.createSession({
                ...config,
                name: body.name,
                agentType: body.agentType,
                providerConfig: {
                  ...providerConfig,
                  sessionId: session.id,
                },
              });
            }
            sessionDb.update(session.id, { status: "active" });
            if (lane && lanes) await lanes.attachSession(lane.id, session.id);
            set.status = 201;
            return sessionDb.getById(session.id);
          } catch (err) {
            sessionDb.update(session.id, { status: "error" });
            if (lane && lanes) {
              // Nothing ran in the new lane yet; do not leave it behind.
              await lanes.finish(lane.id).catch(() => undefined);
            }
            set.status = 500;
            return {
              error:
                err instanceof Error
                  ? err.message
                  : "Failed to initialize AI session",
              session: sessionDb.getById(session.id),
            };
          }
        },
        {
          body: t.Object({
            name: t.String({ minLength: 1 }),
            agentType: t.String({ minLength: 1 }),
            config: t.Optional(t.Record(t.String(), t.Any())),
            // Context-bucket identity (folded into config; see above).
            vibeId: t.Optional(t.String()),
            agentId: t.Optional(t.String()),
            contextLevel: t.Optional(t.String()),
            workspaceId: t.Optional(t.String()),
            createdByUserId: t.Optional(t.String()),
            // Start the session in a new lane (BOFF-23750).
            lane: t.Optional(
              t.Object({
                repoPath: t.String({ minLength: 1 }),
                baseRef: t.Optional(t.String()),
                branch: t.Optional(t.String()),
              }),
            ),
          }),
        },
      )

      // ── POST /sessions/:id/send — Send prompt to session ──────────────
      .post(
        "/sessions/:id/send",
        async ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }
          if (session.status === "terminated") {
            set.status = 400;
            return { error: "Session is terminated" };
          }
          // While a background turn (BOFF-36183) is still being written in
          // this session, any other send is refused, background or not (an
          // older app in a second tab sends without it), so two replies never
          // mix in one session.
          const background = body.background === true;
          const runningTurn = replyTurns.activeTurnId(params.id);
          if (runningTurn) {
            set.status = 409;
            return {
              error: "A reply is still being written in this session",
              code: "TURN_IN_PROGRESS",
              turnId: runningTurn,
            };
          }

          // Allow per-message provider override (for multi-harness sessions)
          const targetAgentType =
            ((body as Record<string, unknown>).agentType as string) ||
            session.agentType;

          const provider = getAIProvider(targetAgentType) as
            | {
                sendPrompt?: (
                  sessionId: string,
                  prompt: string,
                  context?: unknown[],
                ) => Promise<unknown>;
                createSession?: (
                  config: Record<string, unknown>,
                ) => Promise<unknown>;
              }
            | undefined;

          if (!provider?.sendPrompt) {
            set.status = 500;
            return { error: `Provider '${targetAgentType}' not available` };
          }

          // Files attached to this message (BOFF-25851). Resolve them before
          // anything runs so a missing file fails the message instead of
          // being dropped silently.
          const attachments = resolveAttachmentContexts(
            fileDb,
            params.id,
            body.attachmentIds,
          );
          if (!attachments.ok) {
            set.status = 400;
            return { error: attachments.error, missing: attachments.missing };
          }
          const messageContexts: unknown[] = [
            ...sanitizeClientContexts(body.contexts),
            ...attachments.contexts,
          ];

          // Switch provider mode if requested (sdk/cli)
          const modeOverride = (body as Record<string, unknown>).mode;
          if (isProviderMode(modeOverride)) {
            if (
              !providerSupportsMode(provider as ModeAwareProvider, modeOverride)
            ) {
              set.status = 400;
              return {
                error: `Provider '${targetAgentType}' does not support ${modeOverride.toUpperCase()} mode`,
                availableProviders: listAIProviders(),
              };
            }
          }

          // Validate permissionMode BEFORE switching mode, mutating config, or
          // executing the prompt (BOFF-25846). Never silently downgrade `plan`
          // to unrestricted execution, and enforce the host-evaluated remote
          // fullAuto gate via HostServices.denyNonLocalMutation.
          const effectiveExecMode = resolveEffectiveExecMode(
            provider as ModeAwareProvider,
            modeOverride,
            (session.config as Record<string, unknown> | undefined)?.["mode"],
          );
          const modelOverride = (body as Record<string, unknown>).model as
            string | undefined;
          const rawPermissionModeOverride = (body as Record<string, unknown>)
            .permissionMode;
          let permissionModeOverride: PermissionMode | undefined;
          if (rawPermissionModeOverride !== undefined) {
            const pmCheck = validatePermissionModeForProvider({
              permissionMode: rawPermissionModeOverride,
              provider: provider as ModeAwareProvider,
              agentType: targetAgentType,
              execMode: effectiveExecMode,
            });
            if (!pmCheck.ok) {
              set.status = pmCheck.status;
              return {
                error: pmCheck.error,
                supportedPermissionModes: pmCheck.supportedPermissionModes,
              };
            }
            permissionModeOverride = pmCheck.mode;
          }

          const storedPermissionMode = (
            session.config as Record<string, unknown> | undefined
          )?.["permissionMode"];
          const effectivePermissionMode =
            permissionModeOverride ??
            (isValidPermissionMode(storedPermissionMode)
              ? storedPermissionMode
              : undefined);

          // If the session already carries `plan`, refuse to run on a provider
          // or mode that does not genuinely enforce `plan` (never silently
          // downgrade read-only protection).
          if (effectivePermissionMode === "plan") {
            const supported = resolveProviderSupportedPermissionModes(
              provider as ModeAwareProvider,
              effectiveExecMode,
            );
            if (!supported.includes("plan")) {
              set.status = 400;
              return {
                error: `Provider '${targetAgentType}' does not support permissionMode 'plan' in '${effectiveExecMode}' mode`,
                supportedPermissionModes: supported,
              };
            }
          }

          // Gate `fullAuto` (whether passed per-request or persisted on the
          // session) behind HostServices.denyNonLocalMutation.
          if (effectivePermissionMode === "fullAuto") {
            const denied = await checkRemoteFullAutoGate(hostServices);
            if (denied) {
              logDb.append({
                sessionId: params.id,
                type: "event",
                content: "Blocked remote fullAuto execution",
              });
              hostServices?.audit?.emit?.("ai.permission.full_auto_denied", {
                route: "POST /sessions/:id/send",
                sessionId: params.id,
                agentType: targetAgentType,
              });
              set.status = 403;
              return {
                error: "Forbidden",
                code: "REMOTE_FULL_AUTO_DENIED",
                message: denied,
              };
            }
          }

          if (isProviderMode(modeOverride)) {
            // Call setMode on the provider object to preserve `this` binding
            (provider as ModeAwareProvider).setMode?.(modeOverride);
          }

          if (
            modelOverride ||
            permissionModeOverride ||
            targetAgentType !== session.agentType
          ) {
            const configureSession = (provider as Record<string, unknown>)
              .configureSession as
              | ((
                  sessionId: string,
                  config: Record<string, unknown>,
                ) => Promise<void>)
              | undefined;
            if (configureSession) {
              try {
                await configureSession.call(provider, params.id, {
                  model: modelOverride || undefined,
                  agentType: targetAgentType,
                  // `undefined` is harmless in a config object; the outer `if`
                  // already guards the whole block.
                  permissionMode: permissionModeOverride,
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!msg.toLowerCase().includes("not found")) {
                  set.status = 400;
                  return { error: msg };
                }
              }
            }
            // Persist permissionMode into stored session config AND refresh the
            // in-memory `session.config` — the recovery path (ensureProviderSession)
            // spreads `session.config`, so without this the prompt that requested
            // the new autonomy could recreate the provider with the stale mode.
            if (permissionModeOverride) {
              const nextConfig = {
                ...(session.config as Record<string, unknown>),
                permissionMode: permissionModeOverride,
              };
              session.config = nextConfig;
              sessionDb.update(params.id, { config: nextConfig });
              // Audit trail for autonomy escalation (esp. fullAuto).
              logDb.append({
                sessionId: params.id,
                type: "event",
                content: `permissionMode set to ${permissionModeOverride}`,
              });
            }
          }

          sessionDb.update(params.id, { status: "processing" });

          // Log input
          logDb.append({
            sessionId: params.id,
            type: "input",
            content: body.prompt,
            tokenCount: body.prompt.length, // approximate, provider will give exact
          });

          // MCP servers chosen for this session (BOFF-25852).
          const createConfig = providerSessionConfig(
            provider,
            session.config as Record<string, unknown> | undefined,
          );

          // Helper: ensure provider session exists (re-create if lost after restart)
          const ensureProviderSession = async () => {
            if (provider.createSession) {
              try {
                await provider.createSession({
                  ...createConfig,
                  name: session.name,
                  agentType: targetAgentType,
                  model:
                    modelOverride ||
                    ((session.config as Record<string, unknown>)
                      ?.model as string) ||
                    undefined,
                  providerConfig: {
                    ...((session.config?.providerConfig as Record<
                      string,
                      unknown
                    >) || {}),
                    sessionId: params.id,
                  },
                });
              } catch {
                // Already exists or creation failed — proceed anyway
              }
            }
          };

          // Build prompt with conversation history context
          let fullPrompt = body.prompt;
          const history = (body as Record<string, unknown>)
            .conversationHistory as
            Array<{ role: string; content: string }> | undefined;
          if (history && history.length > 0) {
            const historyText = history
              .map((msg) => `[${msg.role.toUpperCase()}]: ${msg.content}`)
              .join("\n\n");
            fullPrompt = `--- Conversation History ---\n${historyText}\n--- End History ---\n\n${body.prompt}`;
          }

          // Pre-create provider session when switching to a different provider
          if (targetAgentType !== session.agentType) {
            await ensureProviderSession();
          }
          await applySessionMcpSelection(
            provider,
            params.id,
            session.config as Record<string, unknown> | undefined,
          );

          const finishActivity = trackActivity(activity, {
            agentType: targetAgentType,
            sessionId: params.id,
            sessionName: session.name,
            origin: "chat",
            model:
              modelOverride ||
              ((session.config as Record<string, unknown> | undefined)
                ?.model as string | undefined),
            ...sessionAttentionFields(
              session.config as Record<string, unknown> | undefined,
              effectivePermissionMode,
            ),
          });

          const sendPrompt = provider.sendPrompt.bind(provider);
          const streamPrompt = (
            provider as { streamPrompt?: ProviderStreamPrompt }
          ).streamPrompt?.bind(provider);

          // One provider call. With `append`, a provider that reports chunks
          // is asked to stream, and every text chunk is handed on.
          const callProvider = async (
            append?: (text: string) => void,
          ): Promise<unknown> => {
            if (append && streamPrompt) {
              const { response } = await runProviderStreamWithResult(
                streamPrompt,
                params.id,
                fullPrompt,
                messageContexts,
                (chunk) => {
                  if (chunk.type === "text") append(chunk.content);
                },
              );
              return response;
            }
            return sendPrompt(params.id, fullPrompt, messageContexts);
          };

          const runProvider = async (
            append?: (text: string) => void,
          ): Promise<unknown> => {
            // Remember whether part of a background reply was already handed
            // on: a retry then would write the reply a second time after the
            // first part, so it is not retried (same rule as the stream route).
            let appended = false;
            const track = append
              ? (text: string) => {
                  if (text) appended = true;
                  append(text);
                }
              : undefined;
            try {
              return await callProvider(track);
            } catch (firstErr) {
              // If session not found in provider (lost after restart), re-create and retry
              const errMsg = firstErr instanceof Error ? firstErr.message : "";
              if (
                !appended &&
                (errMsg.includes("not found") || errMsg.includes("Not found"))
              ) {
                await ensureProviderSession();
                return await callProvider(append);
              }
              throw firstErr;
            }
          };

          // A turn that Stop already ended (BOFF-37066) may finish late,
          // while a new turn runs: its result is still logged, but it must
          // not change the session's status any more.
          let keepStatus = () => false;
          const setStatus = (status: "active" | "error") => {
            if (!keepStatus()) sessionDb.update(params.id, { status });
          };

          const recordReply = (response: unknown) => {
            setStatus("active");

            // Log output
            const resp = (
              response !== null && typeof response === "object" ? response : {}
            ) as Record<string, unknown>;
            logDb.append({
              sessionId: params.id,
              type: "output",
              content:
                typeof resp.content === "string"
                  ? resp.content
                  : JSON.stringify(resp),
              tokenCount: (resp.outputTokens as number) || undefined,
              model: (resp.model as string) || undefined,
              durationMs: (resp.durationMs as number) || undefined,
            });

            finishActivity({ response });
          };

          const recordFailure = (err: unknown) => {
            finishActivity({ error: err });
            setStatus("error");

            logDb.append({
              sessionId: params.id,
              type: "error",
              content: err instanceof Error ? err.message : "Unknown error",
            });
          };

          /**
           * A background reply that ended before it finished (BOFF-37032).
           * The text written so far is saved, so it is still there after a
           * reload. A reply the user stopped is not a failure: the session
           * stays usable and no error is logged for it.
           */
          const recordUnfinished = (
            err: unknown,
            text: string,
            startedAt: number,
          ) => {
            const cancelled = cancelLog.since(params.id, startedAt);
            recordIncompleteReply(logDb, {
              sessionId: params.id,
              text,
              reason: cancelled ? "cancelled" : "error",
            });
            if (!cancelled) {
              recordFailure(err);
              return;
            }
            finishActivity({ error: err });
            setStatus("active");
          };

          if (background) {
            // Answer at once; the reply is written on its own and saved in
            // the session log when it ends, watched or not (BOFF-36183).
            try {
              const startedAt = Date.now();
              const { turnId } = replyTurns.start(
                params.id,
                async (append, turn) => {
                  keepStatus = () => turn.released;
                  let written = "";
                  try {
                    const response = await runProvider((text) => {
                      written += text;
                      append(text);
                    });
                    recordReply(response);
                    const resp = (
                      response !== null && typeof response === "object"
                        ? response
                        : {}
                    ) as Record<string, unknown>;
                    return {
                      content:
                        typeof resp.content === "string" ? resp.content : "",
                      response: resp,
                    };
                  } catch (err) {
                    recordUnfinished(err, written, startedAt);
                    throw err;
                  }
                },
              );
              set.status = 202;
              return {
                background: true,
                turnId,
                sessionId: params.id,
                status: "running",
              };
            } catch (err) {
              if (err instanceof ReplyTurnBusyError) {
                set.status = 409;
                return {
                  error: err.message,
                  code: "TURN_IN_PROGRESS",
                  turnId: err.activeTurnId,
                };
              }
              throw err;
            }
          }

          try {
            const response = await runProvider();
            recordReply(response);
            return response;
          } catch (err) {
            recordFailure(err);

            set.status = 500;
            return {
              error:
                err instanceof Error ? err.message : "Failed to send prompt",
              ...providerErrorDetails(err),
            };
          }
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            prompt: t.String({ minLength: 1 }),
            contexts: t.Optional(t.Array(t.Any())),
            attachmentIds: t.Optional(
              t.Array(t.String({ minLength: 1, maxLength: 128 }), {
                maxItems: 20,
              }),
            ),
            agentType: t.Optional(t.String()),
            model: t.Optional(t.String()),
            mode: t.Optional(t.String()),
            permissionMode: t.Optional(t.String()),
            conversationHistory: t.Optional(
              t.Array(
                t.Object({
                  role: t.String(),
                  content: t.String(),
                }),
              ),
            ),
            /**
             * Answer at once with a turn id and write the reply in the
             * background (BOFF-36183). Older agents ignore this field and
             * answer with the whole reply, which clients still accept.
             */
            background: t.Optional(t.Boolean()),
          }),
        },
      )

      // ── GET /sessions/:id/turns/active — The running or newest turn ───
      // Lets a client that reloaded find the reply that is being written.
      .get(
        "/sessions/:id/turns/active",
        ({ params, query, set }) => {
          if (!sessionDb.getById(params.id)) {
            set.status = 404;
            return { error: "Session not found" };
          }
          const snapshot = replyTurns.latest(
            params.id,
            parseAfter(query.after),
          );
          return { turn: snapshot ?? null };
        },
        {
          params: t.Object({ id: t.String() }),
          query: t.Object({ after: t.Optional(t.String()) }),
        },
      )

      // ── GET /sessions/:id/turns/:turnId — Follow one turn ─────────────
      // `after` is the number of characters the client already has; the
      // answer carries the text from there on and the new length.
      .get(
        "/sessions/:id/turns/:turnId",
        ({ params, query, set }): ReplyTurnSnapshot | { error: string } => {
          const snapshot = replyTurns.read(
            params.id,
            params.turnId,
            parseAfter(query.after),
          );
          if (!snapshot) {
            set.status = 404;
            return { error: "Turn not found" };
          }
          return snapshot;
        },
        {
          params: t.Object({ id: t.String(), turnId: t.String() }),
          query: t.Object({ after: t.Optional(t.String()) }),
        },
      )

      // ── GET /sessions/:id/logs — Get session logs ─────────────────────
      .get(
        "/sessions/:id/logs",
        ({ params, query, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          return logDb.getBySession(params.id, {
            types: query.types
              ? (query.types.split(",") as Array<
                  | "input"
                  | "output"
                  | "thinking"
                  | "event"
                  | "error"
                  | "metadata"
                >)
              : undefined,
            startDate: query.startDate || undefined,
            endDate: query.endDate || undefined,
            search: query.search || undefined,
            limit: query.limit ? parseInt(query.limit, 10) : undefined,
            offset: query.offset ? parseInt(query.offset, 10) : undefined,
          });
        },
        {
          params: t.Object({ id: t.String() }),
          query: t.Object({
            types: t.Optional(t.String()),
            startDate: t.Optional(t.String()),
            endDate: t.Optional(t.String()),
            search: t.Optional(t.String()),
            limit: t.Optional(t.String()),
            offset: t.Optional(t.String()),
          }),
        },
      )

      // ── GET /sessions/:id/stats — Get session stats ───────────────────
      .get(
        "/sessions/:id/stats",
        ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const logStats = logDb.getSessionStats(params.id);
          return {
            session: {
              id: session.id,
              name: session.name,
              agentType: session.agentType,
              status: session.status,
              createdAt: session.createdAt,
            },
            stats: {
              ...session.stats,
              ...logStats,
            },
          };
        },
        { params: t.Object({ id: t.String() }) },
      )

      // ── PUT /sessions/:id/config — Update session config ──────────────
      .put(
        "/sessions/:id/config",
        async ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const provider = getAIProvider(session.agentType) as
            | (ModeAwareProvider & {
                configureSession?: (
                  sessionId: string,
                  config: Record<string, unknown>,
                ) => Promise<void>;
              })
            | undefined;

          // mcpConfig and additionalDirectories are agent-owned (see
          // AGENT_OWNED_SESSION_CONFIG_KEYS): a client value is dropped.
          const incomingConfig = protectLaneConfig(
            withoutAgentOwnedConfig(
              body.config as Record<string, unknown> | undefined,
            ),
            session.config as Record<string, unknown> | undefined,
          );
          if (incomingConfig["permissionMode"] !== undefined) {
            const effectiveExecMode = resolveEffectiveExecMode(
              provider ?? {},
              incomingConfig["mode"],
              (session.config as Record<string, unknown> | undefined)?.["mode"],
            );
            const pmCheck = validatePermissionModeForProvider({
              permissionMode: incomingConfig["permissionMode"],
              provider,
              agentType: session.agentType,
              execMode: effectiveExecMode,
            });
            if (!pmCheck.ok) {
              set.status = pmCheck.status;
              return {
                error: pmCheck.error,
                supportedPermissionModes: pmCheck.supportedPermissionModes,
              };
            }
            if (pmCheck.mode === "fullAuto") {
              const denied = await checkRemoteFullAutoGate(hostServices);
              if (denied) {
                hostServices?.audit?.emit?.("ai.permission.full_auto_denied", {
                  route: "PUT /sessions/:id/config",
                  sessionId: params.id,
                  agentType: session.agentType,
                });
                set.status = 403;
                return {
                  error: "Forbidden",
                  code: "REMOTE_FULL_AUTO_DENIED",
                  message: denied,
                };
              }
            }
          }

          // Update local config
          const mergedConfig = withoutAgentOwnedConfig({
            ...(session.config as Record<string, unknown> | undefined),
            ...incomingConfig,
          });
          sessionDb.update(params.id, {
            name: body.name,
            config: mergedConfig,
          });

          // Notify provider
          if (provider?.configureSession) {
            try {
              await provider.configureSession(params.id, mergedConfig);
            } catch {
              // Non-fatal: local config is still updated
            }
          }

          return sessionDb.getById(params.id);
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            name: t.Optional(t.String({ minLength: 1 })),
            config: t.Optional(t.Record(t.String(), t.Any())),
          }),
        },
      )

      // ── DELETE /sessions/:id — Purge session & related content ────────
      .delete(
        "/sessions/:id",
        async ({ params, query, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          // Explicit terminate-only mode preserves the record as terminated;
          // default DELETE permanently erases the session and all stored content.
          if (query?.mode === "terminate") {
            const provider = getAIProvider(session.agentType) as
              | {
                  destroySession?: (sessionId: string) => Promise<void>;
                }
              | undefined;
            if (provider?.destroySession) {
              try {
                await provider.destroySession(params.id);
              } catch {
                // Best-effort cleanup
              }
            }
            sessionDb.terminate(params.id);
            return { success: true, terminated: true, purged: false };
          }

          try {
            replyTurns.forgetSession(params.id);
            cancelLog.forget(params.id);
            const purged = await purgeSessionCascade(
              params.id,
              session.agentType,
              deps,
            );
            return { success: true, purged: true, ...purged };
          } catch (err) {
            set.status = 500;
            return {
              success: false,
              error:
                err instanceof Error ? err.message : "Failed to delete session",
            };
          }
        },
        {
          params: t.Object({ id: t.String() }),
          query: t.Optional(
            t.Object({
              mode: t.Optional(
                t.Union([t.Literal("purge"), t.Literal("terminate")]),
              ),
            }),
          ),
        },
      )

      // ── PUT /sessions/:id/name — Rename session ─────────────────────
      .put(
        "/sessions/:id/name",
        ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          sessionDb.update(params.id, { name: body.name });
          return sessionDb.getById(params.id);
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({ name: t.String({ minLength: 1 }) }),
        },
      )

      // ── PUT /sessions/:id/model — Switch model ──────────────────────
      .put(
        "/sessions/:id/model",
        ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const mergedConfig = { ...session.config, model: body.model };
          sessionDb.update(params.id, { config: mergedConfig });
          return sessionDb.getById(params.id);
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({ model: t.String({ minLength: 1 }) }),
        },
      )

      // ── PUT /sessions/:id/sdk — Switch SDK/provider ─────────────────
      .put(
        "/sessions/:id/sdk",
        ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          // Validate that the provider exists
          const provider = getAIProvider(body.sdk);
          if (!provider) {
            set.status = 400;
            return {
              error: `No AI provider registered for '${body.sdk}'`,
              availableProviders: listAIProviders(),
            };
          }

          sessionDb.update(params.id, {
            config: { ...session.config, sdk: body.sdk },
          });
          return sessionDb.getById(params.id);
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({ sdk: t.String({ minLength: 1 }) }),
        },
      )

      // ── PUT /sessions/:id/mode — Switch provider mode ───────────────
      .put(
        "/sessions/:id/mode",
        ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          if (body.mode !== "sdk" && body.mode !== "cli") {
            set.status = 400;
            return { error: "Mode must be 'sdk' or 'cli'" };
          }

          sessionDb.update(params.id, {
            config: { ...session.config, mode: body.mode },
          });
          return sessionDb.getById(params.id);
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            mode: t.Union([t.Literal("sdk"), t.Literal("cli")]),
          }),
        },
      )

      // ── POST /sessions/bulk-delete — Purge multiple sessions ──────────
      .post(
        "/sessions/bulk-delete",
        async ({ body, set }) => {
          if (!body.ids || body.ids.length === 0) {
            set.status = 400;
            return { error: "No session IDs provided" };
          }

          const results: Array<{
            id: string;
            success: boolean;
            error?: string;
          }> = [];

          for (const id of body.ids) {
            const session = sessionDb.getById(id);
            if (!session) {
              results.push({ id, success: false, error: "Not found" });
              continue;
            }

            try {
              replyTurns.forgetSession(id);
              cancelLog.forget(id);
              await purgeSessionCascade(id, session.agentType, deps);
              results.push({ id, success: true });
            } catch (err) {
              results.push({
                id,
                success: false,
                error:
                  err instanceof Error
                    ? err.message
                    : "Failed to purge session",
              });
            }
          }

          return {
            deleted: results.filter((r) => r.success).length,
            failed: results.filter((r) => !r.success).length,
            results,
          };
        },
        {
          body: t.Object({
            ids: t.Array(t.String(), { minItems: 1 }),
          }),
        },
      )

      // ── GET /sessions/:id/messages — Get conversation messages ───────
      .get(
        "/sessions/:id/messages",
        ({ params, query, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const limit = query.limit ? parseInt(query.limit, 10) : 100;
          const offset = query.offset ? parseInt(query.offset, 10) : 0;

          const logs = logDb.getBySession(params.id, {
            types: ["input", "output"],
            limit: limit * 2, // Fetch double to ensure we get paired messages
            offset,
          });

          // Pair input/output into messages
          const messages: Array<{
            id: string;
            role: "user" | "assistant";
            content: string;
            model?: string | null;
            tokenCount?: number | null;
            durationMs?: number | null;
            createdAt: string;
          }> = [];

          for (const log of logs.items) {
            messages.push({
              id: log.id,
              role: log.type === "input" ? "user" : "assistant",
              content: log.content,
              model: log.model,
              tokenCount: log.tokenCount,
              durationMs: log.durationMs,
              createdAt: log.createdAt,
            });
          }

          return {
            messages: messages.slice(0, limit),
            total: logs.total,
            hasMore: logs.hasMore,
          };
        },
        {
          params: t.Object({ id: t.String() }),
          query: t.Object({
            limit: t.Optional(t.String()),
            offset: t.Optional(t.String()),
          }),
        },
      )
  );
}
