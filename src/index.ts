import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { Elysia, t } from "elysia";
import { provisionMetaProviders } from "@vibecontrols/plugin-sdk";
import { PromptDatabase } from "./db/prompts.js";
import { ContextDatabase } from "./db/contexts.js";
import { SessionDatabase } from "./db/sessions.js";
import { LogDatabase } from "./db/logs.js";
import { DispatchedPromptDatabase } from "./db/dispatched-prompts.js";
import { QueueDatabase } from "./db/queue.js";
import { FileDatabase } from "./db/files.js";
import { InstructionManifestDatabase } from "./db/instruction-manifest.js";
import { LaneDatabase } from "./db/lanes.js";
import { BakeoffDatabase } from "./db/bakeoffs.js";
import { SessionGitDatabase } from "./db/session-git.js";
import { getDataDir } from "./db/data-dir.js";
import { LaneService } from "./services/lanes.js";
import {
  LaneInspector,
  LaneTracker,
  LocalOverlapService,
} from "./services/lane-tracking.js";
import { SessionGitTracker } from "./services/session-git.js";
import { createLaneRoutes } from "./routes/lanes.js";
import { CloudApplyService } from "./services/cloud-apply.js";
import { ProofPackDatabase, ProofSettingsDatabase } from "./db/proof.js";
import { ProofService } from "./services/proof.js";
import { createProofRoutes } from "./routes/proof.js";
import { createPromptRoutes } from "./routes/prompts.js";
import { createContextRoutes } from "./routes/contexts.js";
import { createSessionRoutes } from "./routes/sessions.js";
import { createDispatchRoutes } from "./routes/dispatch.js";
import { createQueueRoutes } from "./routes/queue.js";
import {
  createReportRoutes,
  type GitOpsPullRequestSource,
} from "./routes/reports.js";
import { createStatsRoutes } from "./routes/stats.js";
import { createApiDescriptorRoutes } from "./routes/api-descriptor.js";
import { createStreamRoutes } from "./routes/stream.js";
import { createFileRoutes } from "./routes/files.js";
import { createModelRoutes } from "./routes/models.js";
import { createCancelRoutes } from "./routes/cancel.js";
import { CancelLog } from "./services/partial-reply.js";
import { createMcpRoutes } from "./routes/mcp.js";
import { ActivityReporter } from "./services/activity-events.js";
import { ProviderPauses } from "./services/provider-limits.js";
import { createSearchRoutes } from "./routes/search.js";
import { createExportRoutes } from "./routes/export.js";
import { createPostureRoutes } from "./routes/posture.js";
import { AiPostureReporter } from "./services/ai-posture/reporter.js";
import { createRunRoutes } from "./routes/run.js";
import { createRuleSuggestRoutes } from "./routes/rule-suggest.js";
import {
  RuleSuggestService,
  type RuleSuggestProvider,
} from "./services/rule-suggest.js";
import { createBakeoffRoutes } from "./routes/bakeoffs.js";
import { BakeoffService, type InternalCall } from "./services/bakeoff.js";
import { ReplyTurnStore } from "./services/reply-turns.js";
import {
  runAiRunViaAgent,
  runAiSdkViaAgent,
  type AiRunCliOptions,
} from "./cli/ai-run-command.js";
import type {
  AIProviderRunCapable,
  AiRunLookups,
  SessionProviderLike,
} from "./services/ai-run.js";
import { createInstructionRoutes } from "./routes/instructions.js";
import { createContextFileRoutes } from "./routes/context-files.js";
import { QueueProcessor } from "./services/queue-processor.js";
import { buildToolRows } from "./services/ai-tools.js";
import { registerAiToolCommands } from "./services/ai-tool-commands.js";
import { registerAiLibraryCommands } from "./services/ai-library-commands.js";
import { inheritGlobalOutputFlags } from "./utils/global-output-flags.js";
import {
  ProviderStatusTracker,
  chooseDefaultProvider,
  type ReadinessSource,
} from "./services/provider-status.js";

/**
 * @vibecontrols/vibe-plugin-ai v4.0.0
 *
 * AI orchestration hub for VibeControls Agent.
 *
 * Features:
 *   - AI tool detection and management
 *   - Prompt templates with variable substitution
 *   - Context management (git repos, API calls, docs, commands, etc.)
 *   - AI session management (connects to provider plugins)
 *   - Prompt composition, dispatch, and queuing
 *   - Per-session logging with full visibility
 *   - Usage stats and monitoring
 *   - API descriptor for playground
 *
 * Supported provider plugins:
 *   - @vibecontrols/vibe-plugin-claude (Claude Code)
 *   - @vibecontrols/vibe-plugin-codex (OpenAI Codex CLI)
 *   - @vibecontrols/vibe-plugin-opencode (OpenCode)
 *   - @vibecontrols/vibe-plugin-copilot (GitHub Copilot)
 *   - @vibecontrols/vibe-plugin-gemini (Google Gemini/Vertex AI)
 */

// ── Plugin Interfaces ────────────────────────────────────────────────────
//
// Plugin contract / host service / capability types come from
// @vibecontrols/plugin-sdk — they are NOT redeclared here. The
// AI-domain types (AIProviderSummary, RegisteredAIProvider, etc.) and
// the agent-specific richer host surface (AIPluginHostServices) STAY
// inline because they are AI-domain shapes / agent-specific
// augmentations, not SDK surface.

import type {
  HostServices as SdkHostServices,
  MetaProviderRef,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";
import { TelemetryEmitter } from "@vibecontrols/plugin-sdk/telemetry";

import type { StorageProvider } from "./db/storage-provider-types.js";
import type {
  AIProviderCapabilities,
  PermissionMode,
  ProviderMode,
} from "./provider.js";
import { resolveProviderSupportedPermissionModes } from "./routes/permission-guard.js";

export type { ProfileContext, VibePlugin, VibePluginFactory };

/** How often idle and vanished lanes are pruned while the agent runs. */
const LANE_PRUNE_MS = 6 * 60 * 60 * 1000;

const PROVIDER_MODES: ProviderMode[] = ["sdk", "cli"];

export interface AIProviderSummary {
  pluginName: string;
  name: string;
  displayName: string;
  isDefault: boolean;
  currentMode: ProviderMode;
  defaultMode: ProviderMode;
  supportedModes: ProviderMode[];
  unsupportedModes: ProviderMode[];
  modes: Record<ProviderMode, boolean>;
  supportedPermissionModes: PermissionMode[];
  supportedPermissionModesByMode: Partial<
    Record<ProviderMode, PermissionMode[]>
  >;
  capabilities?: AIProviderCapabilities;
  prereqApiPrefix?: string;
  /** The default the agent registered (BOFF-33913); `isDefault` may differ when that provider cannot run. */
  configuredDefault: boolean;
  /** Whether the provider's CLI or SDK is present. Absent until the first status check. */
  installed?: boolean;
  /** Whether a session can start now (installed and, where the provider can tell, configured). */
  ready?: boolean;
  version?: string;
  statusMessage?: string;
  /** What the user should do to make the provider ready. */
  nextStep?: string;
  statusCheckedAt?: string;
  /**
   * True while a status check is still running (BOFF-37032). `installed`
   * and `ready` are then the last known answer, or absent when there is
   * none yet; a client shows "checking" and asks again.
   */
  statusChecking?: boolean;
}

interface RegisteredAIProvider extends ReadinessSource {
  readonly name?: string;
  getMode?: () => ProviderMode;
  getSupportedModes?: () => ProviderMode[];
  getSupportedPermissionModes?: (mode?: ProviderMode) => PermissionMode[];
  getCapabilities?: () => AIProviderCapabilities;
  getDisplayName?: () => string;
  getPrereqApiPrefix?: () => string;
}

/**
 * What the agent passes to status sections and doctor checks. Agents from
 * 2026.1225 add `profile` and `agentFetch`, a fetch that carries the agent
 * API key and uses the profile path; older agents pass only `agentUrl`.
 */
export interface CliContributorContext {
  agentUrl: string;
  profile?: string;
  agentFetch?: (path: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Call the agent's API from a CLI contributor: through `agentFetch` when the
 * agent provides it, else a plain request as before. Without the key the
 * agent answered 401, so `vibe doctor` warned on a healthy agent (BOFF-33912).
 */
export function callAgent(
  ctx: Partial<CliContributorContext> | undefined,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  if (ctx?.agentFetch) return ctx.agentFetch(path, init);
  const base = (
    ctx?.agentUrl ??
    process.env.AGENT_URL ??
    "http://localhost:3005"
  ).replace(/\/+$/, "");
  return fetch(`${base}${path}`, init);
}

export interface CliContributorRegistryLike {
  addStatusSection(section: {
    source: string;
    title: string;
    render: (ctx: CliContributorContext) => Promise<string | null>;
    json?: (ctx: CliContributorContext) => Promise<unknown>;
    jsonKey?: string;
  }): void;
  addDoctorCheck(check: {
    source: string;
    run: (ctx?: CliContributorContext) => Promise<
      Array<{
        name: string;
        ok: boolean;
        grade?: "warn";
        message: string;
        hint?: string;
      }>
    >;
  }): void;
}

/**
 * Agent's runtime ServiceRegistry surface — richer than the SDK's
 * structural minimum. The agent registry returns provider entries with
 * `pluginName` + `isDefault` (vs. SDK's `string[]`), and supports a
 * by-name `getProviderByName` lookup. Typed as a local extension to
 * the SDK contract; this is NOT a redeclaration of any SDK type — it
 * captures what the AI plugin reaches for at runtime against the
 * vibecontrols-agent host.
 */
export interface AIPluginServiceRegistry {
  registerService: (
    pluginName: string,
    serviceName: string,
    service: unknown,
  ) => void;
  getProviderByName: <T>(type: string, name: string) => T | undefined;
  /** A service another plugin or the agent registered (e.g. agent/bridge). */
  getService?: <T>(pluginName: string, serviceName: string) => T | undefined;
  listProvidersForType: (type: string) => Array<{
    pluginName: string;
    isDefault: boolean;
  }>;
}

/**
 * Agent-specific host surface extension. The SDK's `HostServices` is
 * the structural minimum every plugin can rely on; this plugin uses
 * the agent's richer string-typed `StorageProvider` (with
 * `list(): Promise<StorageEntry[]>`), the rich service registry above,
 * and the CLI contributors registry. Augmentation, NOT redeclaration.
 */
/**
 * Agent's runtime logger surface — every method is required (SDK's
 * SdkLogger has all-optional members). KVStore + QueueProcessor depend
 * on the strict shape; typed locally because it's the agent's runtime
 * contract, not an SDK redeclaration.
 */
export interface AIPluginLogger {
  info: (source: string, msg: string) => void;
  warn: (source: string, msg: string) => void;
  error: (source: string, msg: string) => void;
  debug: (source: string, msg: string) => void;
}

export interface HostServices extends Omit<
  SdkHostServices,
  "storage" | "serviceRegistry" | "logger"
> {
  storage?: StorageProvider;
  serviceRegistry?: AIPluginServiceRegistry;
  cliContributors?: CliContributorRegistryLike;
  logger?: AIPluginLogger;
  config?: Record<string, unknown>;
  /**
   * Host-evaluated local-only mutation gate (BOFF-25846 Phase 1, shipped in
   * vibecontrols-agent PR #163). Optional for backwards compatibility with
   * older agent versions (fail-closed when absent).
   */
  denyNonLocalMutation?: (envOverride: string) => Promise<string | null>;
}

/**
 * Plugin shape: extends SDK's `VibePlugin` with the AI-plugin-specific
 * hooks the agent's loader honours but that are not part of the SDK
 * contract: `createRoutes(deps)` accepts a deps argument, `onServerReady`
 * fires after start (queue processor needs it), and the lifecycle hooks
 * use the rich `HostServices` extension above.
 */
type AiVibePlugin = Omit<
  VibePlugin,
  "createRoutes" | "onServerStart" | "onCliSetup" | "cliCommand"
> & {
  cliCommand: string;
  description: string;
  createRoutes?: (deps?: { hostServices?: HostServices }) => unknown;
  onCliSetup: (program: Command, hostServices?: HostServices) => void;
  onServerStart?: (
    app: unknown,
    hostServices: SdkHostServices,
  ) => void | Promise<void>;
  onServerReady?: (app: unknown, hostServices?: HostServices) => void;
};

// ── Re-exports ───────────────────────────────────────────────────────────

export type * from "./provider.js";

export type {
  Prompt,
  PromptCategory,
  CreatePromptInput,
  UpdatePromptInput,
  PromptFilter,
} from "./db/prompts.js";

export type {
  AIContextRecord,
  ContextType,
  CreateContextInput,
  UpdateContextInput,
  ContextFilter,
} from "./db/contexts.js";

export type {
  AISessionRecord,
  SessionStatus,
  CreateSessionInput,
  UpdateSessionInput,
} from "./db/sessions.js";

export type {
  AILogRecord,
  LogType,
  CreateLogInput,
  LogFilter,
} from "./db/logs.js";

export type {
  DispatchedPromptRecord,
  DispatchStatus,
} from "./db/dispatched-prompts.js";

export type { QueueItem, QueueStatus } from "./db/queue.js";

export type { AIFileRecord, CreateFileInput } from "./db/files.js";

// ── Pure helpers (no state) ──────────────────────────────────────────────

function providerDisplayName(name: string): string {
  return name
    .replace(/^ai-/, "")
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function readinessFields(
  state: ReturnType<ProviderStatusTracker["get"]>,
  checking: boolean,
): Pick<
  AIProviderSummary,
  | "installed"
  | "ready"
  | "version"
  | "statusMessage"
  | "nextStep"
  | "statusCheckedAt"
  | "statusChecking"
> {
  const checkingField = checking ? { statusChecking: true } : {};
  if (!state) return checkingField;
  return {
    ...checkingField,
    installed: state.installed,
    ready: state.ready,
    ...(state.version ? { version: state.version } : {}),
    ...(state.message ? { statusMessage: state.message } : {}),
    ...(state.nextStep ? { nextStep: state.nextStep } : {}),
    statusCheckedAt: state.checkedAt,
  };
}

function normalizeModes(modes: ProviderMode[] | undefined): ProviderMode[] {
  const unique = new Set<ProviderMode>();
  for (const mode of modes ?? []) {
    if (PROVIDER_MODES.includes(mode)) unique.add(mode);
  }
  return [...unique];
}

// ── Plugin Export ────────────────────────────────────────────────────────

/**
 * Provider packages this meta routes to + per-platform defaults. The meta —
 * not the agent — installs/loads/prereqs/elects them via `provisionProviders`.
 */
const AI_PROVIDERS: ReadonlyArray<MetaProviderRef> = [
  {
    packageName: "@vibecontrols/vibe-plugin-ai-claude",
    pluginName: "claude",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-codex",
    pluginName: "codex",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-opencode",
    pluginName: "opencode",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-gemini",
    pluginName: "gemini",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-cursor",
    pluginName: "cursor",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-openrouter",
    pluginName: "openrouter",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-minimax",
    pluginName: "minimax",
  },
  {
    packageName: "@vibecontrols/vibe-plugin-ai-ollama",
    pluginName: "ollama",
  },
];

/**
 * Plugin Contract v2 factory.
 *
 * All per-profile state (7 DB handles, queueProcessor, hostServicesRef)
 * lives in the closure created by this function. Two daemons hosting
 * this plugin no longer share module-level state.
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  // ── Closure-bound state (was module-level) ──────────────────────────
  let promptDb: PromptDatabase | null = null;
  let contextDb: ContextDatabase | null = null;
  let sessionDb: SessionDatabase | null = null;
  let logDb: LogDatabase | null = null;
  let dispatchDb: DispatchedPromptDatabase | null = null;
  let queueDb: QueueDatabase | null = null;
  let fileDb: FileDatabase | null = null;
  let instructionManifestDb: InstructionManifestDatabase | null = null;
  let laneDb: LaneDatabase | null = null;
  let laneService: LaneService | null = null;
  let lanePruneTimer: ReturnType<typeof setInterval> | null = null;
  // Bake-offs (BOFF-23751): one prompt on several harnesses, each in a lane.
  let bakeoffDb: BakeoffDatabase | null = null;
  let bakeoffService: BakeoffService | null = null;
  // Background chat turns, shared by every router of this instance and by
  // the bake-off watcher, so a turn started on one router is seen on all.
  const replyTurns = new ReplyTurnStore();
  // Stops noted by the cancel route; the send and stream routes save a
  // stopped reply's text as stopped, not as a failure (BOFF-37032).
  const cancelLog = new CancelLog();
  // Overlap warnings and commit traces of lanes (BOFF-23752, BOFF-23758).
  let localOverlaps: LocalOverlapService | null = null;
  let laneTracker: LaneTracker | null = null;
  let sessionGitDb: SessionGitDatabase | null = null;
  let gitTracker: SessionGitTracker | null = null;
  // Proof packs (BOFF-23754): checks the agent runs itself on a lane.
  let proofSettingsDb: ProofSettingsDatabase | null = null;
  let proofPackDb: ProofPackDatabase | null = null;
  let proofService: ProofService | null = null;
  let queueProcessor: QueueProcessor | null = null;
  // AI tool posture (BOFF-23757): reports only while the owner shares it.
  let postureReporter: AiPostureReporter | null = null;
  // Providers whose usage limit is used up (BOFF-23759), shared by the
  // queue processor and the queue routes of this profile.
  const providerPauses = new ProviderPauses();
  let hostServicesRef: HostServices | null = null;
  // AI tool activity events (BOFF-25859). Reads the host lazily so it
  // follows hostServicesRef through restarts.
  const activity = new ActivityReporter(() => hostServicesRef);

  function requireDb<T extends object | null>(
    db: T,
    name: string,
  ): NonNullable<T> {
    if (!db) {
      throw new Error(
        `AI plugin: ${name} accessed before onServerStart hydrated storage`,
      );
    }
    return db as NonNullable<T>;
  }

  const getPromptDb = (): PromptDatabase =>
    requireDb(promptDb, "PromptDatabase");
  const getContextDb = (): ContextDatabase =>
    requireDb(contextDb, "ContextDatabase");
  const getSessionDb = (): SessionDatabase =>
    requireDb(sessionDb, "SessionDatabase");
  const getLogDb = (): LogDatabase => requireDb(logDb, "LogDatabase");
  const getDispatchDb = (): DispatchedPromptDatabase =>
    requireDb(dispatchDb, "DispatchedPromptDatabase");
  const getQueueDb = (): QueueDatabase => requireDb(queueDb, "QueueDatabase");
  const getFileDb = (): FileDatabase => requireDb(fileDb, "FileDatabase");
  const getInstructionManifestDb = (): InstructionManifestDatabase =>
    requireDb(instructionManifestDb, "InstructionManifestDatabase");

  // True once onServerStart has run for this instance. Tables opened after
  // that are hydrated when they are opened.
  let lifecycleStarted = false;

  /** Warm the in-memory cache of every table from the agent's storage. */
  const hydrateDatabases = async (): Promise<void> => {
    await Promise.all(
      [
        laneDb,
        bakeoffDb,
        sessionGitDb,
        proofSettingsDb,
        proofPackDb,
        promptDb,
        contextDb,
        sessionDb,
        logDb,
        dispatchDb,
        queueDb,
        fileDb,
        instructionManifestDb,
      ].map((db) => db?.hydrate()),
    );
  };

  /**
   * Open the tables of this plugin instance once and share them.
   *
   * The agent calls createRoutes more than once for the same instance: once
   * for the main router, once for the profile router
   * (`/api/profiles/<profile>/...`) and again whenever it rebuilds its
   * routers after a runtime plugin install. Building new tables on each call
   * left the routers that were built first holding tables that onServerStart
   * never hydrated, so after every agent restart those routes listed no
   * lanes, prompts or sessions although the records were still in storage
   * (BOFF-23750). Every router now reads and writes the same tables.
   *
   * Returns true when this call opened the tables.
   */
  const openDatabases = (
    storage: StorageProvider,
    kvLogger: HostServices["logger"] | undefined,
  ): boolean => {
    if (
      promptDb &&
      contextDb &&
      sessionDb &&
      logDb &&
      dispatchDb &&
      queueDb &&
      fileDb &&
      instructionManifestDb &&
      laneDb &&
      laneService &&
      bakeoffDb &&
      bakeoffService &&
      sessionGitDb &&
      gitTracker &&
      proofSettingsDb &&
      proofPackDb &&
      proofService
    ) {
      return false;
    }
    promptDb = new PromptDatabase(storage, kvLogger);
    contextDb = new ContextDatabase(storage, kvLogger);
    sessionDb = new SessionDatabase(storage, kvLogger);
    logDb = new LogDatabase(storage, kvLogger);
    dispatchDb = new DispatchedPromptDatabase(storage, kvLogger);
    queueDb = new QueueDatabase(storage, kvLogger);
    fileDb = new FileDatabase(storage, kvLogger);
    instructionManifestDb = new InstructionManifestDatabase(storage, kvLogger);
    laneDb = new LaneDatabase(storage, kvLogger);
    const sessions = sessionDb;
    laneService = new LaneService({
      db: laneDb,
      dataDir: getDataDir(),
      audit: () => hostServicesRef?.audit,
      sessionActivity: (id) => sessions.getById(id)?.updatedAt ?? null,
      sessionBusy: (id) => sessions.getById(id)?.status === "processing",
    });
    bakeoffDb = new BakeoffDatabase(storage, kvLogger);
    const logs = logDb;
    const lanesForBakeoff = laneService;
    bakeoffService = new BakeoffService({
      db: bakeoffDb,
      laneDb,
      lanes: lanesForBakeoff,
      sessionDb: sessions,
      logDb: logs,
      replyTurns,
      getAIProvider: (name) => getAIProvider(name),
      readiness: async (harness) => {
        const providers = await listAIProvidersWithStatus();
        const p = providers.find(
          (x) => x.name === harness || x.pluginName === harness,
        );
        if (!p) return null;
        return {
          // Unknown state (no status check yet) is not treated as "not ready".
          ready: p.ready !== false && p.installed !== false,
          installed: p.installed !== false,
          displayName: p.displayName,
          ...(p.nextStep ? { nextStep: p.nextStep } : {}),
          ...(p.statusMessage ? { statusMessage: p.statusMessage } : {}),
        };
      },
      audit: () => hostServicesRef?.audit,
      logger: {
        warn: (msg) => hostServicesRef?.logger?.warn("ai-plugin", msg),
      },
    });
    const inspector = new LaneInspector();
    localOverlaps = new LocalOverlapService(laneDb, inspector);
    laneTracker = new LaneTracker({
      laneDb,
      sessionDb,
      inspector,
      bridge: () =>
        hostServicesRef?.serviceRegistry?.getService?.<unknown>(
          "agent",
          "bridge",
        ),
      toolVersion: readPackageVersion(),
      log: (level, msg) =>
        level === "warn"
          ? hostServicesRef?.logger?.warn("ai-plugin", msg)
          : hostServicesRef?.logger?.info("ai-plugin", msg),
    });
    // Session git links (BOFF-23756): which branches a session worked on,
    // read when it produces output, so it can be matched to its PR. Opened
    // once with the other tables so the listeners are registered once.
    const gitDb = new SessionGitDatabase(storage, kvLogger);
    const tracker = new SessionGitTracker({ sessionDb, gitDb });
    logDb.onAppend((rec) => {
      if (rec.type === "output") tracker.observe(rec.sessionId);
    });
    sessionDb.onPurge((id) => tracker.forget(id));
    sessionGitDb = gitDb;
    gitTracker = tracker;
    proofSettingsDb = new ProofSettingsDatabase(storage, kvLogger);
    proofPackDb = new ProofPackDatabase(storage, kvLogger);
    proofService = new ProofService({
      settingsDb: proofSettingsDb,
      packDb: proofPackDb,
      laneDb,
      logger: kvLogger,
    });
    return true;
  };

  const getAIProvider = (agentType: string): unknown | undefined =>
    hostServicesRef?.serviceRegistry?.getProviderByName("ai", agentType);

  const providerStatus = new ProviderStatusTracker();

  /**
   * Refresh the install/readiness state of every registered provider
   * (cached for 30 s; `force` asks again, e.g. after a prereq install).
   */
  const refreshProviderStatus = async (
    options: { force?: boolean; waitMs?: number } = {},
  ): Promise<void> => {
    const registry = hostServicesRef?.serviceRegistry;
    if (!registry) return;
    await providerStatus.refresh(
      registry.listProvidersForType("ai").map((entry) => ({
        name: entry.pluginName,
        provider: registry.getProviderByName<RegisteredAIProvider>(
          "ai",
          entry.pluginName,
        ),
      })),
      options,
    );
  };

  const listAIProviders = (): AIProviderSummary[] => {
    const registry = hostServicesRef?.serviceRegistry;
    if (!registry) return [];

    const entries = registry.listProvidersForType("ai");
    const effectiveDefault = chooseDefaultProvider(entries, (name) =>
      providerStatus.get(name),
    );

    return entries.map((entry) => {
      const provider = registry.getProviderByName<RegisteredAIProvider>(
        "ai",
        entry.pluginName,
      );
      const currentMode = provider?.getMode?.() ?? "cli";
      const supportedModes = normalizeModes(provider?.getSupportedModes?.());
      if (supportedModes.length === 0) supportedModes.push(currentMode);

      const unsupportedModes = PROVIDER_MODES.filter(
        (mode) => !supportedModes.includes(mode),
      );
      const defaultMode = supportedModes.includes(currentMode)
        ? currentMode
        : (supportedModes[0] ?? "cli");

      const supportedPermissionModes = resolveProviderSupportedPermissionModes(
        provider,
        currentMode,
      );
      const supportedPermissionModesByMode: Partial<
        Record<ProviderMode, PermissionMode[]>
      > = {};
      for (const m of supportedModes) {
        supportedPermissionModesByMode[m] =
          resolveProviderSupportedPermissionModes(provider, m);
      }
      const rawCapabilities = provider?.getCapabilities?.();
      const capabilities: AIProviderCapabilities | undefined = rawCapabilities
        ? {
            ...rawCapabilities,
            supportedPermissionModes,
          }
        : undefined;

      return {
        pluginName: entry.pluginName,
        name: provider?.name ?? entry.pluginName,
        displayName:
          provider?.getDisplayName?.() ?? providerDisplayName(entry.pluginName),
        isDefault: entry.pluginName === effectiveDefault,
        configuredDefault: entry.isDefault,
        currentMode,
        defaultMode,
        supportedModes,
        unsupportedModes,
        modes: {
          sdk: supportedModes.includes("sdk"),
          cli: supportedModes.includes("cli"),
        },
        supportedPermissionModes,
        supportedPermissionModesByMode,
        ...(capabilities ? { capabilities } : {}),
        prereqApiPrefix: provider?.getPrereqApiPrefix?.(),
        ...readinessFields(
          providerStatus.get(entry.pluginName),
          providerStatus.isChecking(entry.pluginName),
        ),
      };
    });
  };

  const listAIProvidersWithStatus = async (
    options: {
      force?: boolean;
      /** Longest wait for slow checks; they go on in the background. */
      waitMs?: number;
    } = {},
  ): Promise<AIProviderSummary[]> => {
    await refreshProviderStatus(options);
    return listAIProviders();
  };

  /**
   * Log ingester service registered via ServiceRegistry.
   * Provider plugins call this to log AI interactions.
   */
  const logIngester = {
    append(input: {
      sessionId: string;
      type: "input" | "output" | "thinking" | "event" | "error" | "metadata";
      content: string;
      tokenCount?: number;
      model?: string;
      durationMs?: number;
      agentMetadata?: Record<string, unknown>;
    }) {
      const db = getLogDb();
      return db.append(input);
    },
  };

  const pickFirstSessionProvider = (): SessionProviderLike | undefined => {
    const registry = hostServicesRef?.serviceRegistry;
    if (!registry) return undefined;
    for (const entry of registry.listProvidersForType("session")) {
      const provider = registry.getProviderByName<SessionProviderLike>(
        "session",
        entry.pluginName,
      );
      if (provider) return provider;
    }
    return undefined;
  };

  // What `/api/ai/run/*` reads from the agent's registry (BOFF-33909).
  const runLookups: AiRunLookups = {
    getAiProvider: (name) =>
      hostServicesRef?.serviceRegistry?.getProviderByName<AIProviderRunCapable>(
        "ai",
        name,
      ),
    listAiProviders: () =>
      hostServicesRef?.serviceRegistry?.listProvidersForType("ai") ?? [],
    getSessionProvider: () => pickFirstSessionProvider(),
  };

  // "Suggest rules" (BOFF-23755): one service per plugin instance, so a run
  // started through one createRoutes call is readable through the next.
  let ruleSuggest: RuleSuggestService | null = null;
  const isSuggestProvider = (value: unknown): value is RuleSuggestProvider =>
    typeof value === "object" && value !== null;
  const getRuleSuggest = (): RuleSuggestService => {
    ruleSuggest ??= new RuleSuggestService({
      listSessions: () => getSessionDb().store.all(),
      listInputLogs: (sessionId) =>
        getLogDb().getBySession(sessionId, { types: ["input"], limit: 2000 })
          .items,
      getProvider: (name) => {
        const provider = getAIProvider(name);
        return isSuggestProvider(provider) ? provider : undefined;
      },
      listProviders: () =>
        listAIProviders().map((p) => {
          const provider = getAIProvider(p.pluginName);
          const hasSdk =
            isSuggestProvider(provider) &&
            typeof provider.sdkOneShot === "function" &&
            p.modes.sdk;
          return {
            name: p.pluginName,
            displayName: p.displayName,
            ready: p.ready ?? null,
            canSuggest: hasSdk,
            ...(p.statusMessage ? { statusMessage: p.statusMessage } : {}),
          };
        }),
      audit: () => hostServicesRef?.audit,
    });
    return ruleSuggest;
  };

  const PLUGIN_NAME = "ai";
  function readPackageVersion(): string {
    try {
      const pkgPath = new URL("../package.json", import.meta.url);
      const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      /* fallback below if package.json is unavailable */
    }
    return "0.0.0";
  }

  const PLUGIN_VERSION = readPackageVersion();

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.meta.ready",
    onInit: async (hostServices: SdkHostServices) => {
      // The agent injects the richer AIPluginHostServices at runtime; the
      // SDK's HostServices is the structural minimum.
      const hs = hostServices as unknown as HostServices;
      hostServicesRef = hs;

      const log = new BoundLogger(hs.logger, "ai-plugin");

      // Open the tables here when createRoutes has not run for this
      // instance yet. On boot the agent builds the routes first, but a live
      // install or update starts the new instance (onServerStart, then
      // onServerReady) before it rebuilds the routers, and a failed update
      // starts the stopped instance again after onServerStop closed its
      // tables. Without this, onServerReady found no QueueDatabase and the
      // agent reported the update as failed although the new release was
      // running (BOFF-33909). A later createRoutes reuses these tables.
      if (hs.storage) openDatabases(hs.storage, hs.logger);

      // Hydrate all KV tables from the agent's encrypted storage before
      // handling any requests; here we warm the in-memory cache.
      await hydrateDatabases();
      lifecycleStarted = true;

      // Register log ingester service for provider plugins.
      hs.serviceRegistry?.registerService(
        PLUGIN_NAME,
        "log-ingester",
        logIngester,
      );

      // Lanes (BOFF-23750): find lanes whose folder vanished and worktrees
      // left without a record while the agent was down.
      if (laneService) {
        try {
          const scan = await laneService.recover();
          if (scan.missing.length > 0 || scan.recovered.length > 0) {
            log.info(
              `Lanes: ${scan.missing.length} missing, ${scan.recovered.length} recovered after restart`,
            );
          }
        } catch (err) {
          log.warn(`Lane recovery scan failed: ${String(err)}`);
        }
        // Stale-lane pruning: now, then every six hours while the agent runs.
        const pruneLanes = async () => {
          const lanes = laneService;
          if (!lanes) return;
          try {
            const pruned = await lanes.prune();
            if (
              pruned.finishedStale.length > 0 ||
              pruned.markedMissing.length > 0 ||
              pruned.closedMissing.length > 0 ||
              pruned.removedRecords > 0
            ) {
              log.info(
                `Lanes pruned: ${pruned.finishedStale.length} idle finished, ${pruned.markedMissing.length} newly missing (closed after a day), ${pruned.closedMissing.length} missing closed, ${pruned.removedRecords} old records dropped, ${pruned.kept.length} idle kept with work`,
              );
            }
          } catch (err) {
            log.warn(`Lane pruning failed: ${String(err)}`);
          }
        };
        await pruneLanes();
        if (lanePruneTimer) clearInterval(lanePruneTimer);
        lanePruneTimer = setInterval(() => void pruneLanes(), LANE_PRUNE_MS);
        lanePruneTimer.unref?.();
      }
      // Bake-offs (BOFF-23751): entrants that ran when the agent stopped are
      // marked interrupted; their lanes and branches are kept.
      if (bakeoffService) {
        try {
          const { interrupted } = await bakeoffService.recover();
          if (interrupted > 0) {
            log.info(
              `Bake-offs: ${interrupted} entrants marked interrupted after restart`,
            );
          }
        } catch (err) {
          log.warn(`Bake-off recovery failed: ${String(err)}`);
        }
      }
      // Overlap reports and commit traces; both stay off until the service
      // says a vibe turned them on.
      laneTracker?.start();

      // AI tool posture (BOFF-23757): asks the workspace whether the owner
      // shares posture, now and every six hours; reads nothing while not.
      postureReporter?.stop();
      postureReporter = new AiPostureReporter(hs);
      postureReporter.start();

      // Proof packs (BOFF-23754): runs cut short by the restart are marked
      // interrupted; packs past their retention are removed.
      if (proofService) {
        try {
          const proofScan = await proofService.recover();
          if (proofScan.interrupted > 0 || proofScan.expired > 0) {
            log.info(
              `Proof packs: ${proofScan.interrupted} interrupted by the restart, ${proofScan.expired} expired and removed`,
            );
          }
        } catch (err) {
          log.warn(`Proof pack recovery failed: ${String(err)}`);
        }
      }

      log.info("AI orchestration hub started — all databases hydrated");
    },
    onShutdown: () => {
      // Stop queue processor
      if (queueProcessor) {
        queueProcessor.stop();
        queueProcessor = null;
      }

      // Close all databases
      if (promptDb) {
        promptDb.close();
        promptDb = null;
      }
      if (contextDb) {
        contextDb.close();
        contextDb = null;
      }
      if (sessionDb) {
        sessionDb.close();
        sessionDb = null;
      }
      if (logDb) {
        logDb.close();
        logDb = null;
      }
      if (dispatchDb) {
        dispatchDb.close();
        dispatchDb = null;
      }
      if (queueDb) {
        queueDb.close();
        queueDb = null;
      }
      if (fileDb) {
        fileDb.close();
        fileDb = null;
      }
      if (instructionManifestDb) {
        instructionManifestDb.close();
        instructionManifestDb = null;
      }
      if (lanePruneTimer) {
        clearInterval(lanePruneTimer);
        lanePruneTimer = null;
      }
      bakeoffService?.stop();
      bakeoffService = null;
      if (bakeoffDb) {
        bakeoffDb.close();
        bakeoffDb = null;
      }
      postureReporter?.stop();
      postureReporter = null;
      laneTracker?.stop();
      laneTracker = null;
      localOverlaps = null;
      if (laneService) {
        // Stop setup commands with the agent; the lane records them as
        // stopped on the next start.
        void laneService.stopSetups();
      }
      if (laneDb) {
        laneDb.close();
        laneDb = null;
      }
      laneService = null;
      sessionGitDb = null;
      gitTracker = null;
      if (proofService) {
        // Stop running checks with the agent; their packs are recorded as
        // cancelled.
        void proofService.stopAll();
        proofService = null;
      }
      proofSettingsDb = null;
      proofPackDb = null;

      hostServicesRef = null;
    },
  });

  const vibePlugin: AiVibePlugin = {
    capabilities: {
      storage: "rw",
      secrets: "read",
      subprocess: true,
      gateway: true,
      broadcast: true,
      audit: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "AI orchestration hub — prompt templates, context management, session dispatch, logging, and stats",
    tags: ["backend", "cli", "integration"],
    cliCommand: "ai",
    apiPrefix: "/api/ai",
    metaProviders: AI_PROVIDERS,
    provisionProviders: (hostServices: SdkHostServices) =>
      provisionMetaProviders(hostServices, AI_PROVIDERS),

    createRoutes(deps?: { hostServices?: HostServices }) {
      // Build all sub-routes first, then compose into a single Elysia
      // NOTE: We use Elysia.mount() pattern instead of .use() chaining
      // because deeply nested .use() breaks route resolution in some
      // Elysia versions when the parent router also uses .use() nesting.
      //
      // Storage provider comes from the agent's PluginRouteDeps
      // (passed by plugin-router.ts). DBs are instantiated here with
      // an empty cache — hydration happens async in onServerStart.
      const storage = deps?.hostServices?.storage;
      if (!storage) {
        throw new Error(
          "vibe-plugin-ai: hostServices.storage is required but missing — " +
            "the agent must pass a StorageProvider via PluginRouteDeps.",
        );
      }
      hostServicesRef = deps?.hostServices || null;
      const kvLogger = deps?.hostServices?.logger;

      const opened = openDatabases(storage, kvLogger);
      if (opened && lifecycleStarted) {
        // Opened after onServerStart (the agent stopped this instance and
        // built its routes again): hydrate now so the new tables do not
        // start empty.
        void hydrateDatabases().catch((err: unknown) =>
          kvLogger?.error(
            "ai-plugin",
            `Hydrating AI storage after a route rebuild failed: ${String(err)}`,
          ),
        );
      }
      const lanesDb = requireDb(laneDb, "LaneDatabase");
      const lanes = requireDb(laneService, "LaneService");
      const proof = requireDb(proofService, "ProofService");

      const gitDb = requireDb(sessionGitDb, "SessionGitDatabase");
      const tracker = requireDb(gitTracker, "SessionGitTracker");

      const app = new Elysia();
      const internalCall: InternalCall = async (method, path, body) => {
        const res = await app.handle(
          new Request(`http://vibe-plugin-ai.internal${path}`, {
            method,
            ...(body
              ? {
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }
              : {}),
          }),
        );
        // An unknown route answers with plain text: read it as no body.
        const json: unknown = await res.json().catch(() => null);
        return {
          status: res.status,
          json:
            json !== null && typeof json === "object" && !Array.isArray(json)
              ? (json as Record<string, unknown>)
              : {},
        };
      };

      // Tool detection: the registered AI providers with their live state,
      // plus the known tools whose provider plugin is not installed yet
      // (BOFF-33913). Same rows as `vibe ai list`.
      app.get(
        "/tools",
        async ({ query }) => {
          const force = query.refresh === "1" || query.refresh === "true";
          const providers = await listAIProvidersWithStatus({ force });
          return {
            tools: buildToolRows(providers, process.cwd()),
          };
        },
        { query: t.Object({ refresh: t.Optional(t.String()) }) },
      );

      // Mount sub-route modules
      const subRoutes = [
        createSessionRoutes({
          sessionDb: getSessionDb(),
          logDb: getLogDb(),
          dispatchDb: getDispatchDb(),
          fileDb: getFileDb(),
          queueDb: getQueueDb(),
          getAIProvider,
          listAIProviders,
          listAIProvidersWithStatus,
          hostServices: deps?.hostServices,
          activity,
          lanes,
          replyTurns,
          cancelLog,
        }),
        createLaneRoutes({
          laneDb: lanesDb,
          lanes,
          overlaps: () => localOverlaps,
          tracker: () => laneTracker,
          cloudApply: new CloudApplyService({
            lanes,
            audit: () => deps?.hostServices?.audit,
          }),
          sessionDb: getSessionDb(),
          hostServices: deps?.hostServices,
          proof,
        }),
        createProofRoutes({ proof }),
        createDispatchRoutes({
          dispatchDb: getDispatchDb(),
          promptDb: getPromptDb(),
          contextDb: getContextDb(),
          sessionDb: getSessionDb(),
          logDb: getLogDb(),
          queueDb: getQueueDb(),
          getAIProvider,
          hostServices: deps?.hostServices,
          activity,
        }),
        createPromptRoutes(getPromptDb()),
        createContextRoutes(getContextDb()),
        createStreamRoutes({
          sessionDb: getSessionDb(),
          logDb: getLogDb(),
          fileDb: getFileDb(),
          getAIProvider,
          hostServices: deps?.hostServices,
          activity,
          cancelLog,
        }),
        createFileRoutes({
          sessionDb: getSessionDb(),
          fileDb: getFileDb(),
        }),
        createCancelRoutes({
          sessionDb: getSessionDb(),
          getAIProvider,
          cancelLog,
          replyTurns,
        }),
        createPostureRoutes(() => postureReporter),
        createExportRoutes({
          sessionDb: getSessionDb(),
          logDb: getLogDb(),
        }),
        createModelRoutes({
          getAIProvider,
          listAIProviders,
        }),
        createMcpRoutes({
          sessionDb: getSessionDb(),
        }),
        createSearchRoutes({
          logDb: getLogDb(),
        }),
        createQueueRoutes({
          queueDb: getQueueDb(),
          dispatchDb: getDispatchDb(),
          sessionDb: getSessionDb(),
          pauses: providerPauses,
        }),
        createStatsRoutes(getSessionDb(), getLogDb()),
        createReportRoutes({
          sessionDb: getSessionDb(),
          logDb: getLogDb(),
          gitDb,
          tracker,
          getAIProvider,
          getGitOpsProvider: (host) => {
            const registry = hostServicesRef?.serviceRegistry;
            return (
              registry?.getProviderByName<GitOpsPullRequestSource>(
                "gitops",
                `gitops-${host}`,
              ) ??
              registry?.getProviderByName<GitOpsPullRequestSource>(
                "gitops",
                host,
              )
            );
          },
        }),
        createApiDescriptorRoutes(),
        createInstructionRoutes({
          sessionDb: getSessionDb(),
          manifestDb: getInstructionManifestDb(),
        }),
        createContextFileRoutes({ sessionDb: getSessionDb() }),
        createRunRoutes(runLookups),
        createRuleSuggestRoutes(getRuleSuggest),
        createBakeoffRoutes({
          bakeoffs: () => bakeoffService,
          internal: () => internalCall,
        }),
      ];

      for (const subRoute of subRoutes) {
        app.use(subRoute);
      }

      // Bake-offs start sessions and proof checks through these same
      // routes, so every check of a normal session applies to each entrant.
      bakeoffService?.setInternalCall(internalCall);

      return app;
    },

    onServerStart: lifecycle.onServerStart,

    onServerReady(_app, hostServices) {
      // Start queue processor (extra hook beyond the SDK contract — the
      // agent's loader fires this after onServerStart so plugins can
      // schedule background work after the Elysia app is ready).
      queueProcessor = new QueueProcessor({
        queueDb: getQueueDb(),
        dispatchDb: getDispatchDb(),
        sessionDb: getSessionDb(),
        logDb: getLogDb(),
        getAIProvider,
        activity,
        pauses: providerPauses,
        logger: hostServices?.logger,
      });
      // Event-driven now — `start()` defaults to a 60s safety drain.
      queueProcessor.start();

      const log = new BoundLogger(hostServices?.logger, "ai-plugin");
      log.info("Queue processor started (event-driven)");

      // Contribute a context provider so the LLM Context feature can
      // surface AI plugin state. Redacted by design: NO api keys, NO
      // prompt content; only structural metadata. Late-resolve to be
      // tolerant of SDK versions that predate `registerContextProvider`.
      void (async () => {
        try {
          const sdkContext =
            (await import("@vibecontrols/plugin-sdk/context")) as {
              registerContextProvider?: (provider: {
                name: string;
                timeoutMs?: number;
                getContext: () => Promise<{
                  pluginName: string;
                  description?: string;
                  data: Record<string, unknown>;
                }>;
              }) => void;
            };
          sdkContext.registerContextProvider?.({
            name: "ai",
            timeoutMs: 1000,
            async getContext() {
              return {
                pluginName: "ai",
                description:
                  "AI orchestration plugin — configured provider flags only (api keys never leave the agent).",
                data: {
                  providers: {
                    anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
                    openai: Boolean(process.env.OPENAI_API_KEY),
                    openrouter: Boolean(process.env.OPENROUTER_API_KEY),
                    gemini: Boolean(process.env.GEMINI_API_KEY),
                  },
                  pluginVersion: PLUGIN_VERSION,
                },
              };
            },
          });
          log.info("Registered ai context provider");
        } catch (err) {
          log.warn("Context provider registration failed", {
            error: String(err),
          });
        }
      })();

      // Tag the ready event from the queue processor side (the lifecycle
      // helper already emitted ai.meta.ready on start). Cast through
      // `unknown` because the local `HostServices` extension narrows
      // `storage` to a string-typed shape that's structurally distinct
      // from the SDK's generic StorageProvider — the TelemetryEmitter
      // only reaches `hostServices.telemetry` so the storage divergence
      // is irrelevant at runtime.
      new TelemetryEmitter(
        PLUGIN_NAME,
        PLUGIN_VERSION,
        hostServices as unknown as SdkHostServices,
      ).emit("ai.queue.ready", {});
    },

    onServerStop: lifecycle.onServerStop,

    onCliSetup(program: Command, hostServices?: HostServices) {
      registerStatusContributors(hostServices);
      // Several plugins share the `vibe ai` command group (for example the
      // AI usage plugin). Commander throws on a duplicate command name and
      // the agent only logs that, so reuse the group when another plugin
      // already created it, and only set the description when we create it.
      const existingAiCmd = program.commands.find((c) => c.name() === "ai");
      const aiCmd =
        existingAiCmd ??
        program
          .command("ai")
          .description(
            "AI orchestration — tools, prompts, contexts, sessions, dispatch",
          );

      // `vibe ai list --json` and `vibe --json ai list`: the root command
      // takes a global --json/--plain, so hand it to the subcommand that
      // runs (BOFF-35902).
      inheritGlobalOutputFlags(aiCmd);

      // ── vibe ai list | check | install | init (BOFF-33913) ───────────
      registerAiToolCommands(aiCmd, { host: () => hostServices });

      // ── vibe ai prompts | contexts | sessions | stats (BOFF-25860) ──
      // The CLI process never runs onServerStart, so it asks the agent
      // that holds the hydrated tables instead of opening them here.
      registerAiLibraryCommands(aiCmd, { host: () => hostServices });

      // ── vibe ai run <harness> [-s session] [-- ...harnessArgs] ──────
      // Spawn an interactive AI harness binary inside a managed terminal
      // session. With `-s <name>` the session is reused (attach if running
      // the same harness, hard error on harness mismatch). Without `-s`
      // an anonymous `vibe-ai-<harness>-<short>` session is created.
      // The agent runs these (it has the AI providers and the session
      // manager); the CLI asks it through /api/ai/run (BOFF-33909).
      // passThroughOptions needs positional options on the parent, which
      // the agent's program does not turn on: without this commander
      // refused to register `run` and `sdk`, so `vibe ai run claude`
      // printed nothing. `ai` itself has no options, so this changes
      // nothing else.
      aiCmd.enablePositionalOptions();
      aiCmd
        .command("run [harness] [harnessArgs...]")
        .description(
          "Run an AI harness inside a session manager (creates or attaches); without a harness, list them",
        )
        .option(
          "-s, --session <name>",
          "Session name (attach if exists, create if not)",
        )
        .option("--list-harnesses", "List harnesses that support `vibe ai run`")
        .option("--json", "Emit JSON envelope on errors / list")
        .option(
          "--agent-url <url>",
          "Agent to talk to (default: the agent this CLI targets, else http://localhost:3005)",
        )
        .allowUnknownOption(true)
        .passThroughOptions()
        .action(
          async (
            harness: string | undefined,
            harnessArgs: string[] | undefined,
            opts: AiRunCliOptions,
          ) => {
            await runAiRunViaAgent(harness, harnessArgs ?? [], opts, {
              host: hostServices,
            });
          },
        );

      // ── vibe ai sdk <provider> [-- ...sdkArgs] ──────────────────────
      // One-shot non-interactive SDK call. `--prompt`, `--model`,
      // `--max-tokens` are parsed; everything else is forwarded as
      // `extras` to the provider.
      aiCmd
        .command("sdk <provider> [sdkArgs...]")
        .description("One-shot SDK prompt against an AI provider")
        .option("--json", "Emit JSON envelope")
        .option(
          "--agent-url <url>",
          "Agent to talk to (default: the agent this CLI targets, else http://localhost:3005)",
        )
        .allowUnknownOption(true)
        .passThroughOptions()
        .action(
          async (
            providerName: string,
            sdkArgs: string[] | undefined,
            opts: { json?: boolean; agentUrl?: string },
          ) => {
            await runAiSdkViaAgent(providerName, sdkArgs ?? [], opts, {
              host: hostServices,
            });
          },
        );
    },
  };

  // The agent's loader honours the AiVibePlugin extras (rich
  // `createRoutes(deps)`, `onServerReady`, `onCliSetup` with a
  // commander `Command`) — these are agent-host extensions to the
  // SDK's `VibePlugin` contract. Casting through `unknown` so the
  // factory return-type stays SDK-compatible while exposing our
  // richer surface to the host.
  return vibePlugin as unknown as VibePlugin;
};

export default createPlugin;

// `vibe ai run` / `vibe ai sdk`: the logic lives in services/ai-run.ts, the
// agent route in routes/run.ts (BOFF-33909).
export {
  runAiRunCore,
  runAiSdkCore,
  type AiRunDeps,
  type AiSdkDeps,
} from "./services/ai-run.js";

function registerStatusContributors(hostServices?: HostServices): void {
  const reg = hostServices?.cliContributors;
  if (!reg) return; // older agent without contributor registry — graceful no-op

  reg.addStatusSection({
    source: "ai",
    title: "AI",
    render: async (ctx) => {
      try {
        const res = await callAgent(ctx, "/api/ai/sessions");
        if (!res.ok) return null;
        const data = (await res.json()) as unknown;
        const list = Array.isArray(data)
          ? data
          : Array.isArray((data as { sessions?: unknown[] })?.sessions)
            ? ((data as { sessions: unknown[] }).sessions as unknown[])
            : [];
        if (list.length === 0) return "\x1b[2m(none)\x1b[22m";
        const providers = new Set<string>();
        for (const item of list) {
          const p =
            (item as { provider?: string; agentType?: string })?.provider ??
            (item as { agentType?: string })?.agentType;
          if (p) providers.add(p);
        }
        const providerList =
          providers.size > 0 ? ` (${[...providers].join(", ")})` : "";
        return `\x1b[32m${list.length} active\x1b[39m${providerList}`;
      } catch {
        return null;
      }
    },
    json: async (ctx) => {
      try {
        const res = await callAgent(ctx, "/api/ai/sessions");
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    },
    jsonKey: "ai",
  });

  reg.addDoctorCheck({
    source: "ai",
    run: async (ctx) => {
      try {
        const res = await callAgent(ctx, "/api/ai/providers");
        if (!res.ok) {
          return [
            {
              name: "AI providers",
              ok: false,
              grade: "warn" as const,
              message: `/api/ai/providers returned ${res.status}`,
            },
          ];
        }
        const body = (await res.json()) as unknown;
        const list = Array.isArray(body)
          ? body
          : Array.isArray((body as { providers?: unknown[] })?.providers)
            ? ((body as { providers: unknown[] }).providers as unknown[])
            : [];
        if (list.length === 0) {
          return [
            {
              name: "AI providers",
              ok: false,
              grade: "warn" as const,
              message: "no AI providers configured",
              hint: "Install one, e.g. `vibe plugin install @vibecontrols/vibe-plugin-ai-claude`.",
            },
          ];
        }
        return [
          {
            name: "AI providers",
            ok: true,
            message: `${list.length} provider(s) configured`,
          },
        ];
      } catch {
        return [];
      }
    },
  });
}
