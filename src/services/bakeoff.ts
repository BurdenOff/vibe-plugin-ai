/**
 * Bake-off: one prompt on two or three AI harnesses at once, each in its
 * own lane from the same base commit, compared side by side (BOFF-23751).
 *
 * Rules (also written in the docs):
 * - Two or three entrants. More are refused here, whatever the client sends.
 * - A cost cap (USD, per entrant) and a time limit (minutes, per entrant)
 *   are required. An entrant whose estimated cost reaches the cap is stopped
 *   and marked "stopped at cap"; one that runs past the limit is stopped and
 *   marked "timed out". When a harness logs no token counts its cost is
 *   unknown, so only the time limit can stop it; the result says so.
 * - Every entrant needs a free lane: a bake-off that would pass the agent's
 *   lane limit is refused before anything starts. When starting one entrant
 *   fails, the lanes and sessions already made are removed again.
 * - Sessions are started through the agent's own session routes, so the
 *   permission-mode checks, the remote Full Auto gate and lane setup rules
 *   apply to every entrant exactly as to a normal session. A bake-off never
 *   raises the mode the user picked.
 * - Only the harnesses installed on this agent run, with the user's own
 *   keys or subscriptions. Nothing here calls a cloud service.
 * - A failed, crashed, timed-out or capped entrant is marked with its reason
 *   and never stops the others.
 * - Picking a winner keeps that lane and its branch, stops entrants still
 *   running and finishes the other lanes with the Finish-lane rules: their
 *   branches are kept, and uncommitted work is only discarded after the
 *   user confirmed it with the lanes' confirmation codes. Nothing is merged,
 *   pushed or turned into a pull request.
 * - The group, its measurements and the winner are stored on the agent, so
 *   they survive an agent restart. Entrants that were running when the agent
 *   stopped are marked "interrupted"; their lanes are kept.
 * - The comparison is one sample, not a benchmark. Nothing here ranks the
 *   harnesses.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  BakeoffDatabase,
  BakeoffEntrant,
  BakeoffEntrantStatus,
  BakeoffMetrics,
  BakeoffRecord,
} from "../db/bakeoffs.js";
import type { LaneDatabase } from "../db/lanes.js";
import type { LogDatabase } from "../db/logs.js";
import type { SessionDatabase } from "../db/sessions.js";
import {
  estimateSessionUsage,
  type ModelPrice,
  type UsageLog,
} from "./pr-cost-report.js";
import {
  type GitRunner,
  LaneError,
  type LaneService,
  isSafeRefInput,
  lossConfirmationCode,
  runGit,
  slugify,
} from "./lanes.js";
import type { ReplyTurnStore } from "./reply-turns.js";

// ── Limits ────────────────────────────────────────────────────────────

export const BAKEOFF_MIN_ENTRANTS = 2;
export const BAKEOFF_MAX_ENTRANTS = 3;
export const BAKEOFF_MAX_COST_CAP_USD = 500;
export const BAKEOFF_MAX_TIME_LIMIT_MINUTES = 240;
export const BAKEOFF_MAX_PROMPT_CHARS = 100_000;
/** Groups that may run on one agent at the same time. */
export const BAKEOFF_MAX_RUNNING_GROUPS = 1;
/** Recent sessions of a harness and model the estimate is taken from. */
export const BAKEOFF_ESTIMATE_SAMPLES = 20;
/** How often running entrants are checked. */
export const BAKEOFF_TICK_MS = 5_000;
/** How often the diff of a running entrant is measured again. */
const RUNNING_DIFF_EVERY_MS = 30_000;
const PRICE_CACHE_MS = 10 * 60_000;

const ENDED: ReadonlySet<BakeoffEntrantStatus> = new Set([
  "completed",
  "failed",
  "timed_out",
  "stopped_at_cap",
  "cancelled",
  "interrupted",
]);

export function entrantEnded(e: Pick<BakeoffEntrant, "status">): boolean {
  return ENDED.has(e.status);
}

// ── Errors ────────────────────────────────────────────────────────────

export type BakeoffErrorCode =
  | "BAKEOFF_INVALID"
  | "BAKEOFF_TOO_MANY_ENTRANTS"
  | "BAKEOFF_TOO_FEW_ENTRANTS"
  | "BAKEOFF_CAP_REQUIRED"
  | "BAKEOFF_TIME_LIMIT_REQUIRED"
  | "BAKEOFF_HARNESS_UNKNOWN"
  | "BAKEOFF_HARNESS_NOT_READY"
  | "BAKEOFF_HARNESS_CHAT_ONLY"
  | "BAKEOFF_NOT_GIT"
  | "BAKEOFF_BASE_NOT_FOUND"
  | "BAKEOFF_LANE_LIMIT"
  | "BAKEOFF_BUSY"
  | "BAKEOFF_START_FAILED"
  | "BAKEOFF_NOT_FOUND"
  | "BAKEOFF_ENTRANT_NOT_FOUND"
  | "BAKEOFF_DECIDED"
  | "BAKEOFF_WINNER_NOT_READY"
  | "BAKEOFF_CONFIRM_NEEDED";

const STATUS_BY_CODE: Record<BakeoffErrorCode, number> = {
  BAKEOFF_INVALID: 400,
  BAKEOFF_TOO_MANY_ENTRANTS: 400,
  BAKEOFF_TOO_FEW_ENTRANTS: 400,
  BAKEOFF_CAP_REQUIRED: 400,
  BAKEOFF_TIME_LIMIT_REQUIRED: 400,
  BAKEOFF_HARNESS_UNKNOWN: 400,
  BAKEOFF_HARNESS_NOT_READY: 409,
  BAKEOFF_HARNESS_CHAT_ONLY: 409,
  BAKEOFF_NOT_GIT: 409,
  BAKEOFF_BASE_NOT_FOUND: 400,
  BAKEOFF_LANE_LIMIT: 409,
  BAKEOFF_BUSY: 409,
  BAKEOFF_START_FAILED: 502,
  BAKEOFF_NOT_FOUND: 404,
  BAKEOFF_ENTRANT_NOT_FOUND: 404,
  BAKEOFF_DECIDED: 409,
  BAKEOFF_WINNER_NOT_READY: 409,
  BAKEOFF_CONFIRM_NEEDED: 409,
};

/** A refusal the routes return as `{ error, code, nextStep, ...details }`. */
export class BakeoffError extends Error {
  readonly status: number;
  constructor(
    readonly code: BakeoffErrorCode,
    message: string,
    readonly nextStep: string,
    readonly details: Record<string, unknown> = {},
    status?: number,
  ) {
    super(message);
    this.name = "BakeoffError";
    this.status = status ?? STATUS_BY_CODE[code];
  }

  toBody(): Record<string, unknown> {
    return {
      error: this.message,
      code: this.code,
      nextStep: this.nextStep,
      ...this.details,
    };
  }
}

// ── Inputs ────────────────────────────────────────────────────────────

export interface BakeoffEntrantInput {
  harness: string;
  model?: string | null;
  mode?: "sdk" | "cli" | null;
  permissionMode?: string | null;
}

export interface StartBakeoffInput {
  name?: string;
  prompt: string;
  repoPath: string;
  baseRef?: string;
  costCapUsd: number;
  timeLimitMinutes: number;
  entrants: BakeoffEntrantInput[];
  vibeId?: string | null;
  agentId?: string | null;
  workspaceId?: string | null;
  createdByUserId?: string | null;
}

export interface EntrantEstimate {
  harness: string;
  model: string | null;
  /** Median cost of recent sessions; null = "no estimate". */
  estimateUsd: number | null;
  samples: number;
  /** Median duration of those sessions in ms; null when none. */
  medianDurationMs: number | null;
  /** True when this harness logged token counts in the samples. */
  logsTokens: boolean;
}

export interface BakeoffEstimate {
  entrants: EntrantEstimate[];
  /** Sum of the estimates; null when any entrant has no estimate. */
  totalUsd: number | null;
  /** Sum of the known estimates only. */
  knownUsd: number;
  unknownCount: number;
  basis: string;
}

/** One internal call to the plugin's own routes. */
export type InternalCall = (
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
) => Promise<{ status: number; json: Record<string, unknown> }>;

export interface BakeoffAuditSink {
  emit(event: string, payload?: Record<string, unknown>): void;
}

export interface ProviderReadiness {
  ready: boolean;
  installed: boolean;
  displayName?: string;
  nextStep?: string;
  statusMessage?: string;
}

export interface BakeoffServiceOptions {
  db: BakeoffDatabase;
  laneDb: LaneDatabase;
  lanes: LaneService;
  sessionDb: SessionDatabase;
  logDb: LogDatabase;
  replyTurns: ReplyTurnStore;
  getAIProvider: (name: string) => unknown;
  /** Install and sign-in state of a harness; absent = trust registration. */
  readiness?: (harness: string) => Promise<ProviderReadiness | null>;
  audit?: () => BakeoffAuditSink | undefined;
  /** Is a harness's command-line tool on the agent's PATH? (tests) */
  findCli?: (binary: string) => boolean;
  git?: GitRunner;
  now?: () => Date;
  logger?: { warn(msg: string): void };
}

// ── Pure helpers (exported for tests) ────────────────────────────────

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const lo = sorted[mid - 1];
  const hi = sorted[mid];
  return lo === undefined || hi === undefined ? null : (lo + hi) / 2;
}

/** Validate a start request; throws a BakeoffError naming the fix. */
export function validateStartInput(input: StartBakeoffInput): void {
  const n = Array.isArray(input.entrants) ? input.entrants.length : 0;
  if (n > BAKEOFF_MAX_ENTRANTS) {
    throw new BakeoffError(
      "BAKEOFF_TOO_MANY_ENTRANTS",
      `A bake-off runs at most ${BAKEOFF_MAX_ENTRANTS} entrants; ${n} were sent.`,
      `Pick ${BAKEOFF_MIN_ENTRANTS} or ${BAKEOFF_MAX_ENTRANTS} harnesses.`,
      { max: BAKEOFF_MAX_ENTRANTS },
    );
  }
  if (n < BAKEOFF_MIN_ENTRANTS) {
    throw new BakeoffError(
      "BAKEOFF_TOO_FEW_ENTRANTS",
      `A bake-off needs at least ${BAKEOFF_MIN_ENTRANTS} entrants.`,
      "Pick two or three ready harnesses.",
      { min: BAKEOFF_MIN_ENTRANTS },
    );
  }
  const seen = new Set<string>();
  for (const e of input.entrants) {
    if (!e.harness || typeof e.harness !== "string") {
      throw new BakeoffError(
        "BAKEOFF_INVALID",
        "Every entrant needs a harness.",
        "Pick a harness for each entrant.",
      );
    }
    const key = `${e.harness}\u0000${e.model ?? ""}`;
    if (seen.has(key)) {
      throw new BakeoffError(
        "BAKEOFF_INVALID",
        `${e.harness}${e.model ? ` with ${e.model}` : ""} is in the list twice.`,
        "Pick a different harness or model for each entrant.",
      );
    }
    seen.add(key);
  }
  const cap = input.costCapUsd;
  if (
    typeof cap !== "number" ||
    !Number.isFinite(cap) ||
    cap <= 0 ||
    cap > BAKEOFF_MAX_COST_CAP_USD
  ) {
    throw new BakeoffError(
      "BAKEOFF_CAP_REQUIRED",
      `A cost cap per entrant is required: a number above 0 and at most ${BAKEOFF_MAX_COST_CAP_USD} USD.`,
      "Enter a cost cap, for example 2 (USD per entrant).",
    );
  }
  const minutes = input.timeLimitMinutes;
  if (
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > BAKEOFF_MAX_TIME_LIMIT_MINUTES
  ) {
    throw new BakeoffError(
      "BAKEOFF_TIME_LIMIT_REQUIRED",
      `A time limit per entrant is required: whole minutes from 1 to ${BAKEOFF_MAX_TIME_LIMIT_MINUTES}.`,
      "Enter a time limit, for example 30 (minutes per entrant).",
    );
  }
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) {
    throw new BakeoffError(
      "BAKEOFF_INVALID",
      "The prompt is empty.",
      "Write the task every entrant should do.",
    );
  }
  if (prompt.length > BAKEOFF_MAX_PROMPT_CHARS) {
    throw new BakeoffError(
      "BAKEOFF_INVALID",
      `The prompt is longer than ${BAKEOFF_MAX_PROMPT_CHARS} characters.`,
      "Shorten the prompt or attach the details as a file in the repository.",
    );
  }
  if (!input.repoPath || typeof input.repoPath !== "string") {
    throw new BakeoffError(
      "BAKEOFF_NOT_GIT",
      "A bake-off needs the repository folder on the agent.",
      "Open the bake-off from a vibe whose folder is a Git repository.",
    );
  }
}

function hasListModels(p: unknown): p is {
  listModels: () => Promise<
    Array<{
      id: string;
      inputPricePerMToken?: number;
      outputPricePerMToken?: number;
    }>
  >;
} {
  return (
    !!p &&
    typeof p === "object" &&
    typeof (p as { listModels?: unknown }).listModels === "function"
  );
}

function hasCancel(
  p: unknown,
): p is { cancelRequest: (sessionId: string) => Promise<void> | void } {
  return (
    !!p &&
    typeof p === "object" &&
    typeof (p as { cancelRequest?: unknown }).cancelRequest === "function"
  );
}

function errorText(json: Record<string, unknown>, fallback: string): string {
  const msg =
    (typeof json["message"] === "string" && json["message"]) ||
    (typeof json["error"] === "string" && json["error"]) ||
    fallback;
  const next = typeof json["nextStep"] === "string" ? json["nextStep"] : "";
  return next ? `${msg} ${next}` : msg;
}

/** The parts of a registered AI provider that decide an entrant's mode. */
interface ModeProvider {
  getMode?: () => "sdk" | "cli";
  getSupportedModes?: () => Array<"sdk" | "cli">;
  getCliLaunchSpec?: () => { binary: string } | null;
  getDisplayName?: () => string;
}

/** What `findCliBinary` reads from the machine (replaced in tests). */
export interface CliLookupHost {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists: (path: string) => boolean;
}

function cliLookupHost(): CliLookupHost {
  return {
    platform: process.platform,
    env: process.env,
    // HOME first, as the harness plugins do: Bun's os.homedir() reads the
    // passwd entry, so an agent started with another HOME would look in the
    // wrong place.
    home: process.env["HOME"] || process.env["USERPROFILE"] || homedir(),
    exists: existsSync,
  };
}

/**
 * Bin folders global CLIs are installed into that are often missing from
 * the agent's PATH (an agent run by systemd or launchd gets a short PATH).
 * Same list and order as `extraBinDirs` in the harness plugins'
 * vendor-cli.ts (BOFF-33913): Bun's global bin, `~/.local/bin` (the official
 * Claude installer, pipx, uv), npm's per-user prefix, then the system and
 * Homebrew folders, or npm's `%APPDATA%\npm` on Windows.
 */
export function cliExtraBinDirs(host: CliLookupHost): string[] {
  const dirs: string[] = [];
  const bunInstall = host.env["BUN_INSTALL"];
  dirs.push(join(bunInstall || join(host.home, ".bun"), "bin"));
  dirs.push(join(host.home, ".local", "bin"));
  dirs.push(join(host.home, ".npm-global", "bin"));
  if (host.platform === "win32") {
    if (host.env["APPDATA"]) dirs.push(join(host.env["APPDATA"], "npm"));
    if (host.env["LOCALAPPDATA"])
      dirs.push(join(host.env["LOCALAPPDATA"], "Programs", "bin"));
  } else {
    dirs.push("/usr/local/bin", "/opt/homebrew/bin");
  }
  return dirs;
}

/**
 * Find a harness CLI the way the harness plugins do (`resolveCli` in their
 * vendor-cli.ts): the agent's current PATH, then the extra bin folders, then
 * the tool cache `~/.boff/vibecontrols/tools/<cli>` that the plugins'
 * installer fills. Returns the absolute path, or null when it is missing.
 * A plain PATH lookup would refuse working installs, for example a Claude
 * Code in `~/.local/bin` on an agent that runs as a service.
 */
export function findCliBinary(
  binary: string,
  host: CliLookupHost = cliLookupHost(),
): string | null {
  if (!binary) return null;
  const win = host.platform === "win32";
  const pathDirs = (host.env["PATH"] ?? host.env["Path"] ?? "")
    .split(win ? ";" : ":")
    .filter(Boolean);
  const toolCache = join(host.home, ".boff", "vibecontrols", "tools", binary);
  const names = win
    ? [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`, binary]
    : [binary];
  try {
    for (const dir of [...pathDirs, ...cliExtraBinDirs(host), toolCache]) {
      for (const name of names) {
        const full = join(dir, name);
        if (host.exists(full)) return full;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Is the harness CLI `binary` installed on this agent? */
export function cliInstalled(binary: string): boolean {
  return findCliBinary(binary) !== null;
}

/**
 * The execution mode an entrant runs in. A bake-off compares changes to the
 * code, so every entrant runs in CLI mode: the harnesses' SDK modes only
 * chat and cannot change a file in the lane. The provider's own default
 * (SDK whenever an API key is set) is not used, and an explicit "sdk" from
 * an older app is replaced by CLI too. A harness that has no CLI on this
 * agent is refused before anything starts, with the next step to fix it.
 */
export function resolveEntrantMode(
  harness: string,
  provider: unknown,
  findCli: (binary: string) => boolean = cliInstalled,
): "cli" {
  const p = (provider ?? {}) as ModeProvider;
  const name = p.getDisplayName?.() ?? harness;
  const supported = p.getSupportedModes?.() ?? [p.getMode?.() ?? "cli"];
  if (!supported.includes("cli")) {
    throw new BakeoffError(
      "BAKEOFF_HARNESS_CHAT_ONLY",
      `${name} can only chat on this agent (SDK mode), so it cannot change files in a lane.`,
      "Pick a harness with a command-line tool, such as Claude Code, Codex, Gemini CLI or OpenCode.",
      { harness },
    );
  }
  const spec =
    typeof p.getCliLaunchSpec === "function" ? p.getCliLaunchSpec() : null;
  if (spec && !findCli(spec.binary)) {
    throw new BakeoffError(
      "BAKEOFF_HARNESS_CHAT_ONLY",
      `${name} has no command-line tool on this agent (${spec.binary} was not found), and its SDK mode can only chat, so it cannot change files in a lane.`,
      `Install the ${spec.binary} command on the agent machine and sign in to it, then start the bake-off again.`,
      { harness, binary: spec.binary },
    );
  }
  return "cli";
}

function harnessLabel(e: BakeoffEntrantInput | BakeoffEntrant): string {
  return e.model ? `${e.harness} ${e.model}` : e.harness;
}

// ── Service ───────────────────────────────────────────────────────────

export class BakeoffService {
  private readonly db: BakeoffDatabase;
  private readonly laneDb: LaneDatabase;
  private readonly lanes: LaneService;
  private readonly sessionDb: SessionDatabase;
  private readonly logDb: LogDatabase;
  private readonly replyTurns: ReplyTurnStore;
  private readonly getAIProvider: (name: string) => unknown;
  private readonly readiness: BakeoffServiceOptions["readiness"];
  private readonly audit: () => BakeoffAuditSink | undefined;
  private readonly findCli: (binary: string) => boolean;
  private readonly git: GitRunner;
  private readonly now: () => Date;
  private readonly logger: BakeoffServiceOptions["logger"];
  private readonly prices = new Map<
    string,
    { at: number; table: Map<string, ModelPrice> }
  >();
  private readonly lastDiffAt = new Map<string, number>();
  /** Routes of the plugin, used to start sessions and proof checks. */
  private internal: InternalCall | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** Serialises start, cancel and winner so two clicks cannot race. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: BakeoffServiceOptions) {
    this.db = opts.db;
    this.laneDb = opts.laneDb;
    this.lanes = opts.lanes;
    this.sessionDb = opts.sessionDb;
    this.logDb = opts.logDb;
    this.replyTurns = opts.replyTurns;
    this.getAIProvider = opts.getAIProvider;
    this.readiness = opts.readiness;
    this.audit = opts.audit ?? (() => undefined);
    this.findCli = opts.findCli ?? cliInstalled;
    this.git = opts.git ?? runGit;
    this.now = opts.now ?? (() => new Date());
    this.logger = opts.logger;
  }

  /** The plugin's own routes; set whenever the routes are (re)built. */
  setInternalCall(call: InternalCall): void {
    this.internal = call;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  // ── Reading ──

  get(id: string): BakeoffRecord {
    const rec = this.db.getById(id);
    if (!rec) {
      throw new BakeoffError(
        "BAKEOFF_NOT_FOUND",
        "This bake-off does not exist on this agent.",
        "Refresh the list of bake-offs.",
      );
    }
    return rec;
  }

  list(
    filter?: { vibeId?: string },
    pagination?: { limit?: number; offset?: number },
  ) {
    return this.db.list(filter, pagination);
  }

  limits() {
    const open = this.laneDb.open().length;
    return {
      minEntrants: BAKEOFF_MIN_ENTRANTS,
      maxEntrants: BAKEOFF_MAX_ENTRANTS,
      maxCostCapUsd: BAKEOFF_MAX_COST_CAP_USD,
      maxTimeLimitMinutes: BAKEOFF_MAX_TIME_LIMIT_MINUTES,
      maxRunningGroups: BAKEOFF_MAX_RUNNING_GROUPS,
      runningGroups: this.db.running().length,
      lanes: { open, max: this.lanes.maxLanes },
    };
  }

  // ── Estimate ──

  private async priceTable(harness: string): Promise<Map<string, ModelPrice>> {
    const cached = this.prices.get(harness);
    const at = this.now().getTime();
    if (cached && at - cached.at < PRICE_CACHE_MS) return cached.table;
    const table = new Map<string, ModelPrice>();
    const provider = this.getAIProvider(harness);
    if (hasListModels(provider)) {
      try {
        for (const m of await provider.listModels()) {
          if (
            typeof m.inputPricePerMToken === "number" &&
            typeof m.outputPricePerMToken === "number" &&
            Number.isFinite(m.inputPricePerMToken) &&
            Number.isFinite(m.outputPricePerMToken)
          ) {
            table.set(m.id, {
              inputPerMToken: m.inputPricePerMToken,
              outputPerMToken: m.outputPricePerMToken,
            });
          }
        }
      } catch {
        // No price list: costs of this harness stay unknown.
      }
    }
    this.prices.set(harness, { at, table });
    return table;
  }

  private usageLogs(sessionId: string): UsageLog[] {
    const out: UsageLog[] = [];
    for (const r of this.logDb.store.all()) {
      if (r.sessionId !== sessionId) continue;
      if (r.type !== "input" && r.type !== "output") continue;
      out.push({ type: r.type, tokenCount: r.tokenCount, model: r.model });
    }
    return out;
  }

  /** Tokens and estimated cost of one session from its logs. */
  async sessionCost(
    sessionId: string,
    harness: string,
    model: string | null,
  ): Promise<{
    inputTokens: number;
    outputTokens: number;
    hasTokens: boolean;
    costUsd: number | null;
  }> {
    const table = await this.priceTable(harness);
    const usage = estimateSessionUsage(this.usageLogs(sessionId), model, (m) =>
      table.get(m),
    );
    let input = 0;
    let output = 0;
    let cost = 0;
    let costKnown = usage.hasUsage;
    for (const m of usage.models) {
      input += m.inputTokens;
      output += m.outputTokens;
      if (m.costUsd === null) costKnown = false;
      else cost += m.costUsd;
    }
    return {
      inputTokens: input,
      outputTokens: output,
      hasTokens: usage.hasUsage,
      costUsd: costKnown ? cost : null,
    };
  }

  /**
   * Expected cost per entrant: the median of the most recent sessions of
   * the same harness and model on this agent. "No estimate" (null) when
   * there are none with a known cost; never zero by default.
   */
  async estimate(entrants: BakeoffEntrantInput[]): Promise<BakeoffEstimate> {
    const sessions = this.sessionDb.list(undefined, { limit: 1000 }).items;
    const rows: EntrantEstimate[] = [];
    for (const e of entrants.slice(0, BAKEOFF_MAX_ENTRANTS)) {
      const model = e.model ?? null;
      const recent = sessions
        .filter(
          (s) =>
            s.agentType === e.harness &&
            (model === null || s.config["model"] === model),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, BAKEOFF_ESTIMATE_SAMPLES * 2);
      const costs: number[] = [];
      const durations: number[] = [];
      let logsTokens = false;
      for (const s of recent) {
        if (costs.length >= BAKEOFF_ESTIMATE_SAMPLES) break;
        const c = await this.sessionCost(s.id, e.harness, model);
        if (c.hasTokens) logsTokens = true;
        if (c.costUsd === null) continue;
        costs.push(c.costUsd);
        const ms = Date.parse(s.updatedAt) - Date.parse(s.createdAt);
        if (Number.isFinite(ms) && ms > 0) durations.push(ms);
      }
      rows.push({
        harness: e.harness,
        model,
        estimateUsd: median(costs),
        samples: costs.length,
        medianDurationMs: median(durations),
        logsTokens,
      });
    }
    const unknownCount = rows.filter((r) => r.estimateUsd === null).length;
    const knownUsd = rows.reduce((sum, r) => sum + (r.estimateUsd ?? 0), 0);
    return {
      entrants: rows,
      totalUsd: unknownCount === 0 ? knownUsd : null,
      knownUsd,
      unknownCount,
      basis: `Median of up to ${BAKEOFF_ESTIMATE_SAMPLES} recent sessions of the same harness and model on this agent, from their logged token counts and the provider's list prices.`,
    };
  }

  // ── Start ──

  start(input: StartBakeoffInput, call: InternalCall): Promise<BakeoffRecord> {
    return this.serial(() => this.startUnlocked(input, call));
  }

  private async startUnlocked(
    input: StartBakeoffInput,
    call: InternalCall,
  ): Promise<BakeoffRecord> {
    validateStartInput(input);
    const n = input.entrants.length;

    if (this.db.running().length >= BAKEOFF_MAX_RUNNING_GROUPS) {
      throw new BakeoffError(
        "BAKEOFF_BUSY",
        "A bake-off is already running on this agent.",
        "Wait for it to end or cancel it, then start this one.",
      );
    }

    // Harnesses: registered, able to change files and, where the agent can
    // tell, signed in.
    const modes: Array<"cli"> = [];
    for (const e of input.entrants) {
      const provider = this.getAIProvider(e.harness);
      if (!provider) {
        throw new BakeoffError(
          "BAKEOFF_HARNESS_UNKNOWN",
          `${e.harness} is not installed on this agent.`,
          `Install it first: vibe plugin install @vibecontrols/vibe-plugin-${e.harness}`,
          { harness: e.harness },
        );
      }
      modes.push(resolveEntrantMode(e.harness, provider, this.findCli));
      const state = this.readiness ? await this.readiness(e.harness) : null;
      if (state && !state.ready) {
        throw new BakeoffError(
          "BAKEOFF_HARNESS_NOT_READY",
          state.statusMessage ??
            `${state.displayName ?? e.harness} is not ready on this agent.`,
          state.nextStep ?? "Sign in to the harness on the agent, then retry.",
          { harness: e.harness },
        );
      }
    }

    // Repository and the one base commit every lane starts from.
    const info = await this.lanes.inspectRepo(input.repoPath);
    if (!info.isGitRepo || !info.repoRoot) {
      throw new BakeoffError(
        "BAKEOFF_NOT_GIT",
        `A bake-off needs a Git repository: ${info.reason ?? "the folder is not one"}.`,
        "Run `git init` and make a first commit in the vibe's folder, or pick a vibe whose folder is a repository.",
      );
    }
    const repoRoot = info.repoRoot;
    const baseRef = (input.baseRef ?? info.defaultBase ?? "HEAD").trim();
    if (!isSafeRefInput(baseRef)) {
      throw new BakeoffError(
        "BAKEOFF_BASE_NOT_FOUND",
        `"${baseRef}" is not a valid base.`,
        "Pick a base branch from the list.",
      );
    }
    const base = await this.git(
      ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`],
      repoRoot,
    );
    if (base.code !== 0) {
      throw new BakeoffError(
        "BAKEOFF_BASE_NOT_FOUND",
        `The base "${baseRef}" does not exist in ${repoRoot}.`,
        "Pick a base branch from the list, or fetch the branch on the agent first.",
      );
    }
    const baseSha = base.stdout.trim();

    // Lane limit: refuse before anything is made.
    const open = this.laneDb.open().length;
    const max = this.lanes.maxLanes;
    if (open + n > max) {
      throw new BakeoffError(
        "BAKEOFF_LANE_LIMIT",
        `This bake-off needs ${n} lanes, but the agent has ${open} of ${max} lanes open.`,
        "Finish lanes you no longer need, pick fewer entrants, or raise VIBE_AI_MAX_LANES on the agent.",
        { open, max, needed: n },
      );
    }

    const now = this.now().toISOString();
    const name =
      (input.name ?? "").trim().slice(0, 80) ||
      `Bake-off ${now.slice(0, 16).replace("T", " ")}`;
    const id = randomUUID();
    const tag = id.slice(0, 6);
    let record: BakeoffRecord = {
      id,
      name,
      prompt: input.prompt.trim(),
      vibeId: input.vibeId ?? null,
      agentId: input.agentId ?? null,
      workspaceId: input.workspaceId ?? null,
      createdByUserId: input.createdByUserId ?? null,
      repoRoot,
      baseRef,
      baseSha,
      costCapUsd: input.costCapUsd,
      timeLimitMinutes: input.timeLimitMinutes,
      status: "running",
      entrants: input.entrants.map((e, i) => ({
        id: `e${i + 1}`,
        harness: e.harness,
        model: e.model ?? null,
        mode: modes[i] ?? "cli",
        permissionMode: e.permissionMode ?? null,
        sessionId: null,
        laneId: null,
        branch: null,
        turnId: null,
        status: "starting",
        reason: null,
        startedAt: null,
        endedAt: null,
        durationMs: null,
        estimateUsd: null,
        estimateSamples: 0,
        metrics: null,
        proof: { state: "pending", packId: null, detail: null },
        laneFinished: false,
      })),
      winnerEntrantId: null,
      winnerPickedAt: null,
      winnerPickedByUserId: null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    };
    const estimate = await this.estimate(input.entrants);
    record.entrants.forEach((e, i) => {
      e.estimateUsd = estimate.entrants[i]?.estimateUsd ?? null;
      e.estimateSamples = estimate.entrants[i]?.samples ?? 0;
    });
    record = await this.db.save(record);

    // Create every session and lane first; any refusal undoes them all, so
    // nothing runs unless every entrant could start.
    for (const e of record.entrants) {
      const config: Record<string, unknown> = {};
      if (e.model) config["model"] = e.model;
      if (e.mode) config["mode"] = e.mode;
      if (e.permissionMode) config["permissionMode"] = e.permissionMode;
      const res = await call("POST", "/sessions", {
        name: `${name} · ${harnessLabel(e)}`.slice(0, 120),
        agentType: e.harness,
        config,
        ...(record.vibeId ? { vibeId: record.vibeId } : {}),
        ...(record.agentId ? { agentId: record.agentId } : {}),
        ...(record.vibeId ? { contextLevel: "vibe" } : {}),
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
        ...(record.createdByUserId
          ? { createdByUserId: record.createdByUserId }
          : {}),
        lane: {
          repoPath: repoRoot,
          baseRef: baseSha,
          branch: `bakeoff/${slugify(name, 24)}-${tag}-${e.id}-${slugify(e.harness, 16)}`,
        },
      });
      const sessionId =
        typeof res.json["id"] === "string" ? res.json["id"] : null;
      if (res.status >= 300 || !sessionId) {
        // A session whose harness refused to start is kept by the session
        // route as "error", and its new lane finished: remove both as well.
        const failed = res.json["session"] as { id?: unknown } | undefined;
        if (failed && typeof failed.id === "string") {
          const lane = this.sessionDb.getById(failed.id)?.config["lane"] as
            { id?: string } | undefined;
          e.sessionId = failed.id;
          e.laneId = lane?.id ?? null;
        }
        await this.undoStart(record, call);
        const code =
          typeof res.json["code"] === "string" ? res.json["code"] : "";
        throw new BakeoffError(
          code === "LANE_LIMIT_REACHED"
            ? "BAKEOFF_LANE_LIMIT"
            : "BAKEOFF_START_FAILED",
          `${harnessLabel(e)} could not start, so the bake-off did not start: ${errorText(res.json, `the agent answered ${res.status}`)}`,
          "Fix the cause above and start the bake-off again. Nothing was left behind.",
          {
            entrant: e.id,
            harness: e.harness,
            ...(code ? { cause: code } : {}),
          },
          res.status >= 400 && res.status < 500 ? res.status : undefined,
        );
      }
      const session = this.sessionDb.getById(sessionId);
      const lane = session?.config["lane"] as
        { id?: string; branch?: string } | undefined;
      e.sessionId = sessionId;
      e.laneId = lane?.id ?? null;
      e.branch = lane?.branch ?? null;
      record = await this.db.save(record);
    }

    // Send the same prompt to each; one failure does not stop the others.
    for (const e of record.entrants) {
      if (!e.sessionId) continue;
      const res = await call("POST", `/sessions/${e.sessionId}/send`, {
        prompt: record.prompt,
        background: true,
        // The provider's mode is shared by its sessions: set it again for
        // this turn so another session cannot switch the entrant to chat.
        ...(e.mode ? { mode: e.mode } : {}),
        ...(e.model ? { model: e.model } : {}),
        ...(e.permissionMode ? { permissionMode: e.permissionMode } : {}),
      });
      const at = this.now().toISOString();
      e.startedAt = at;
      if (res.status === 202 && typeof res.json["turnId"] === "string") {
        e.turnId = res.json["turnId"];
        e.status = "running";
      } else if (res.status < 300) {
        // An older session route answered with the whole reply.
        e.status = "completed";
        e.endedAt = at;
        e.durationMs = 0;
      } else {
        e.status = "failed";
        e.reason = errorText(res.json, `the agent answered ${res.status}`);
        e.endedAt = at;
        e.durationMs = 0;
      }
    }
    record = await this.db.save(record);

    this.audit()?.emit("ai.bakeoff.started", {
      bakeoffId: record.id,
      vibeId: record.vibeId,
      repoRoot: record.repoRoot,
      baseSha: record.baseSha,
      costCapUsd: record.costCapUsd,
      timeLimitMinutes: record.timeLimitMinutes,
      entrants: record.entrants.map((e) => ({
        id: e.id,
        harness: e.harness,
        model: e.model,
        permissionMode: e.permissionMode,
        laneId: e.laneId,
        branch: e.branch,
      })),
      userId: record.createdByUserId,
    });
    this.ensureTimer();
    return record;
  }

  /** Remove the sessions and lanes a failed start already made. */
  private async undoStart(
    record: BakeoffRecord,
    call: InternalCall,
  ): Promise<void> {
    for (const e of record.entrants) {
      if (e.laneId) {
        // A new lane holds no work yet; finishing it cannot lose anything.
        await this.lanes.finish(e.laneId).catch(() => undefined);
        const lane = this.laneDb.getById(e.laneId);
        if (lane && lane.status === "finished") {
          await this.git(["branch", "-D", "--", lane.branch], lane.repoRoot);
          await this.laneDb.remove(lane.id);
        }
      }
      if (e.sessionId) {
        await call("DELETE", `/sessions/${e.sessionId}`).catch(() => undefined);
      }
    }
    await this.db.remove(record.id);
  }

  // ── Watching running entrants ──

  /** True while a group runs or an ended entrant still needs a step. */
  private hasWork(): boolean {
    return this.db
      .all()
      .some(
        (g) =>
          g.status === "running" ||
          g.entrants.some(
            (e) =>
              (entrantEnded(e) && e.metrics === null) ||
              e.proof.state === "pending" ||
              e.proof.state === "running",
          ),
      );
  }

  ensureTimer(): void {
    if (this.timer || !this.hasWork()) return;
    this.timer = setInterval(() => void this.tick(), BAKEOFF_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over groups that still need a step. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const group of this.db.all()) {
        const busy =
          group.status === "running" ||
          group.entrants.some(
            (e) =>
              (entrantEnded(e) && e.metrics === null) ||
              e.proof.state === "pending" ||
              e.proof.state === "running",
          );
        if (busy) await this.serial(() => this.checkGroup(group.id));
      }
    } catch (err) {
      this.logger?.warn(`Bake-off check failed: ${String(err)}`);
    } finally {
      this.ticking = false;
      if (!this.hasWork()) this.stop();
    }
  }

  private async checkGroup(id: string): Promise<void> {
    const record = this.db.getById(id);
    if (!record) return;
    const nowMs = this.now().getTime();
    let changed = false;
    for (const e of record.entrants) {
      if (e.status === "running" && e.sessionId) {
        const session = this.sessionDb.getById(e.sessionId);
        if (!session) {
          this.endEntrant(e, "failed", "The entrant's session was deleted.");
          changed = true;
          continue;
        }
        const turn = e.turnId
          ? this.replyTurns.read(e.sessionId, e.turnId, Number.MAX_SAFE_INTEGER)
          : undefined;
        if (turn && turn.status === "completed") {
          this.endEntrant(e, "completed", null, turn.finishedAt);
          changed = true;
        } else if (turn && turn.status === "failed") {
          this.endEntrant(
            e,
            "failed",
            turn.error ?? "The harness stopped with an error.",
            turn.finishedAt,
          );
          changed = true;
        } else if (!turn) {
          // Turn no longer readable: go by the session's state.
          if (session.status === "error") {
            this.endEntrant(e, "failed", "The harness stopped with an error.");
            changed = true;
          } else if (session.status !== "processing") {
            this.endEntrant(e, "completed", null);
            changed = true;
          }
        }
        if (e.status === "running") {
          const startedMs = Date.parse(e.startedAt ?? record.createdAt);
          const limitMs = record.timeLimitMinutes * 60_000;
          if (nowMs - startedMs >= limitMs) {
            await this.stopEntrant(
              e,
              "timed_out",
              `Stopped at the time limit of ${record.timeLimitMinutes} minutes.`,
            );
            changed = true;
          } else {
            const cost = await this.sessionCost(
              e.sessionId,
              e.harness,
              e.model,
            );
            if (cost.costUsd !== null && cost.costUsd >= record.costCapUsd) {
              await this.stopEntrant(
                e,
                "stopped_at_cap",
                `Stopped at the cost cap: the estimate reached ${cost.costUsd.toFixed(2)} USD of ${record.costCapUsd.toFixed(2)} USD.`,
              );
              changed = true;
            } else if (
              nowMs - (this.lastDiffAt.get(`${record.id}:${e.id}`) ?? 0) >=
              RUNNING_DIFF_EVERY_MS
            ) {
              await this.measure(e);
              this.lastDiffAt.set(`${record.id}:${e.id}`, nowMs);
              changed = true;
            }
          }
        }
      }
      if (entrantEnded(e) && e.metrics === null) {
        await this.measure(e);
        changed = true;
      }
      if (await this.advanceProof(e)) changed = true;
    }
    if (
      record.status === "running" &&
      record.entrants.every((e) => entrantEnded(e))
    ) {
      record.status = "finished";
      record.endedAt = this.now().toISOString();
      changed = true;
    }
    if (changed) await this.db.save(record);
  }

  private endEntrant(
    e: BakeoffEntrant,
    status: BakeoffEntrantStatus,
    reason: string | null,
    endedAt?: string,
  ): void {
    const end = endedAt ?? this.now().toISOString();
    e.status = status;
    e.reason = reason;
    e.endedAt = end;
    const started = Date.parse(e.startedAt ?? end);
    const ended = Date.parse(end);
    e.durationMs =
      Number.isFinite(started) && Number.isFinite(ended)
        ? Math.max(0, ended - started)
        : null;
    // The diff is measured again once the entrant ended.
    e.metrics = null;
  }

  /** Stop a running entrant through its provider, then mark it. */
  private async stopEntrant(
    e: BakeoffEntrant,
    status: BakeoffEntrantStatus,
    reason: string,
  ): Promise<void> {
    this.endEntrant(e, status, reason);
    if (!e.sessionId) return;
    const session = this.sessionDb.getById(e.sessionId);
    const provider = this.getAIProvider(session?.agentType ?? e.harness);
    if (hasCancel(provider)) {
      try {
        await provider.cancelRequest(e.sessionId);
      } catch {
        // Best effort: the entrant is marked either way.
      }
    }
    if (session && session.status === "processing") {
      this.sessionDb.update(e.sessionId, { status: "active" });
    }
  }

  /** Changed files, lines, tokens and cost of an entrant's lane. */
  private async measure(e: BakeoffEntrant): Promise<void> {
    let changedFiles = e.metrics?.changedFiles ?? 0;
    let additions = e.metrics?.additions ?? 0;
    let deletions = e.metrics?.deletions ?? 0;
    let binaryFiles = e.metrics?.binaryFiles ?? 0;
    if (e.laneId && !e.laneFinished) {
      try {
        const diff = await this.lanes.diff(e.laneId, { maxBytes: 1024 });
        changedFiles = diff.files.length;
        additions = diff.files.reduce((s, f) => s + (f.additions ?? 0), 0);
        deletions = diff.files.reduce((s, f) => s + (f.deletions ?? 0), 0);
        binaryFiles = diff.files.filter((f) => f.binary).length;
      } catch (err) {
        if (!(err instanceof LaneError)) throw err;
        // Lane gone: keep the last measurement.
      }
    }
    const cost = e.sessionId
      ? await this.sessionCost(e.sessionId, e.harness, e.model)
      : { inputTokens: 0, outputTokens: 0, hasTokens: false, costUsd: null };
    const metrics: BakeoffMetrics = {
      changedFiles,
      additions,
      deletions,
      binaryFiles,
      inputTokens: cost.inputTokens,
      outputTokens: cost.outputTokens,
      hasTokens: cost.hasTokens,
      costUsd: cost.costUsd,
      measuredAt: this.now().toISOString(),
    };
    e.metrics = metrics;
  }

  /**
   * Run the vibe's proof checks (BOFF-23754) on an entrant that ended, and
   * follow them. An agent without proof checks, or a vibe without checks,
   * is "not configured". Returns true when the entrant changed.
   */
  private async advanceProof(e: BakeoffEntrant): Promise<boolean> {
    if (!entrantEnded(e)) return false;
    const call = this.internal;
    if (e.proof.state === "pending") {
      if (!call || !e.laneId || e.laneFinished || e.status !== "completed") {
        e.proof = {
          state: "not_configured",
          packId: null,
          detail:
            e.status !== "completed"
              ? "Not run: the entrant did not complete."
              : !call
                ? "This agent cannot run proof checks."
                : "Not run: the lane is closed.",
        };
        return true;
      }
      const res = await call("POST", "/proof/runs", { laneId: e.laneId });
      if (res.status === 202 && typeof res.json["id"] === "string") {
        e.proof = { state: "running", packId: res.json["id"], detail: null };
      } else if (res.status === 404 && res.json["code"] === undefined) {
        e.proof = {
          state: "not_configured",
          packId: null,
          detail:
            "This agent's AI plugin has no proof checks yet. Update it to compare test results.",
        };
      } else if (res.json["code"] === "PROOF_NO_CHECKS") {
        e.proof = {
          state: "not_configured",
          packId: null,
          detail: errorText(res.json, "This vibe has no proof checks."),
        };
      } else if (
        res.json["code"] === "PROOF_RUN_ACTIVE" &&
        typeof res.json["packId"] === "string"
      ) {
        // Someone already runs this lane's checks (for example from the
        // Proof dialog): follow that run instead of starting a second one.
        e.proof = {
          state: "running",
          packId: res.json["packId"],
          detail: null,
        };
      } else if (res.json["code"] === "PROOF_BUSY") {
        return false; // Try again on the next pass.
      } else {
        e.proof = {
          state: "failed",
          packId: null,
          detail: errorText(res.json, "The checks could not start."),
        };
      }
      return true;
    }
    if (e.proof.state === "running" && e.proof.packId && call) {
      const res = await call("GET", `/proof/packs/${e.proof.packId}`);
      if (res.status >= 400) {
        e.proof = {
          state: "failed",
          packId: e.proof.packId,
          detail: errorText(res.json, "The proof pack could not be read."),
        };
        return true;
      }
      const status = res.json["status"];
      if (status === "running" || status === "pending") return false;
      e.proof = {
        state: res.json["passed"] === true ? "passed" : "failed",
        packId: e.proof.packId,
        detail: null,
      };
      return true;
    }
    return false;
  }

  // ── After an agent restart ──

  /**
   * Entrants that were running when the agent stopped lost their harness
   * process: mark them interrupted (lanes and branches are kept) and close
   * groups whose entrants all ended.
   */
  async recover(): Promise<{ interrupted: number }> {
    let interrupted = 0;
    for (const group of this.db.running()) {
      for (const e of group.entrants) {
        if (e.status === "running" || e.status === "starting") {
          this.endEntrant(
            e,
            "interrupted",
            "The agent restarted while this entrant ran. Its lane and branch are kept.",
          );
          if (e.sessionId) {
            const s = this.sessionDb.getById(e.sessionId);
            if (s?.status === "processing") {
              this.sessionDb.update(e.sessionId, { status: "active" });
            }
          }
          interrupted += 1;
        }
      }
      group.status = "finished";
      group.endedAt = this.now().toISOString();
      await this.db.save(group);
    }
    // Measure them and run their proof checks on the next passes.
    this.ensureTimer();
    return { interrupted };
  }

  // ── User actions ──

  /** Stop one running entrant ("Stop"); the others keep running. */
  stopOne(id: string, entrantId: string): Promise<BakeoffRecord> {
    return this.serial(async () => {
      const record = this.get(id);
      const e = record.entrants.find((x) => x.id === entrantId);
      if (!e) {
        throw new BakeoffError(
          "BAKEOFF_ENTRANT_NOT_FOUND",
          "This entrant is not part of the bake-off.",
          "Refresh the comparison.",
        );
      }
      if (!entrantEnded(e)) {
        await this.stopEntrant(e, "cancelled", "Stopped by a user.");
        await this.measure(e);
      }
      if (record.entrants.every((x) => entrantEnded(x))) {
        record.status = "finished";
        record.endedAt = this.now().toISOString();
      }
      this.ensureTimer();
      return this.db.save(record);
    });
  }

  /** "Cancel all": stop every running entrant. Lanes are kept. */
  cancelAll(id: string, userId?: string | null): Promise<BakeoffRecord> {
    return this.serial(async () => {
      const record = this.get(id);
      if (record.status === "decided") {
        throw new BakeoffError(
          "BAKEOFF_DECIDED",
          "A winner was already picked; nothing is running.",
          "Open the winner's session to continue.",
        );
      }
      let stopped = 0;
      for (const e of record.entrants) {
        if (!entrantEnded(e)) {
          await this.stopEntrant(e, "cancelled", "Cancelled with Cancel all.");
          await this.measure(e);
          stopped += 1;
        }
      }
      if (record.status === "running") {
        record.status = "cancelled";
        record.endedAt = this.now().toISOString();
      }
      this.audit()?.emit("ai.bakeoff.cancelled", {
        bakeoffId: record.id,
        vibeId: record.vibeId,
        stopped,
        userId: userId ?? null,
      });
      this.ensureTimer();
      return this.db.save(record);
    });
  }

  /**
   * Finish a losing lane the way Finish lane does. Through the plugin's own
   * route when it is reachable, so every rule of that route applies
   * (unsaved-work confirmation and, on agents with proof checks, the
   * BOFF-23754 gate, which records a "finish without checks" pack because
   * the user chose another entrant). Directly through the lane service
   * otherwise.
   */
  private async finishLosingLane(
    laneId: string,
    confirmByLane?: Record<string, string>,
  ): Promise<
    | "finished"
    | "gone"
    | {
        code: string;
        message: string;
        nextStep: string;
        status: number;
        details: Record<string, unknown>;
      }
  > {
    const confirm = confirmByLane?.[laneId];
    const call = this.internal;
    if (call) {
      const res = await call(
        "POST",
        `/lanes/${encodeURIComponent(laneId)}/finish`,
        { ...(confirm ? { confirm } : {}), skipChecks: true },
      );
      if (res.status >= 200 && res.status < 300) return "finished";
      const code = typeof res.json["code"] === "string" ? res.json["code"] : "";
      if (code === "LANE_NOT_FOUND") return "gone";
      const details = Object.fromEntries(
        Object.entries(res.json).filter(
          ([k]) => k !== "error" && k !== "code" && k !== "nextStep",
        ),
      );
      const message =
        typeof res.json["error"] === "string" && res.json["error"]
          ? res.json["error"]
          : `the agent answered ${res.status}`;
      return {
        code,
        message,
        nextStep:
          typeof res.json["nextStep"] === "string"
            ? res.json["nextStep"]
            : "Open the lane and finish it there.",
        status: res.status >= 400 ? res.status : 502,
        details,
      };
    }
    const lane = this.laneDb.getById(laneId);
    try {
      await this.lanes.finish(laneId, {
        confirm,
        sessionBusy:
          lane?.sessionId != null &&
          this.sessionDb.getById(lane.sessionId)?.status === "processing",
      });
      return "finished";
    } catch (err) {
      if (err instanceof LaneError) {
        if (err.code === "LANE_NOT_FOUND") return "gone";
        return {
          code: err.code,
          message: err.message,
          nextStep: err.nextStep,
          status: err.status,
          details: err.details,
        };
      }
      throw err;
    }
  }

  /**
   * Keep the winner's lane and branch, stop entrants still running and
   * finish the other lanes with the Finish-lane rules. When finishing would
   * discard work, nothing is finished and the answer lists the lanes with
   * their confirmation codes; repeat with `confirm` to go ahead.
   */
  pickWinner(
    id: string,
    input: {
      entrantId: string;
      confirm?: Record<string, string>;
      userId?: string | null;
    },
  ): Promise<BakeoffRecord> {
    return this.serial(async () => {
      const record = this.get(id);
      if (record.status === "decided") {
        throw new BakeoffError(
          "BAKEOFF_DECIDED",
          "A winner was already picked for this bake-off.",
          "Open the winner's session to continue.",
          { winnerEntrantId: record.winnerEntrantId },
        );
      }
      const winner = record.entrants.find((x) => x.id === input.entrantId);
      if (!winner) {
        throw new BakeoffError(
          "BAKEOFF_ENTRANT_NOT_FOUND",
          "This entrant is not part of the bake-off.",
          "Refresh the comparison.",
        );
      }
      if (entrantEnded(winner) && winner.laneId && !winner.laneFinished) {
        // Trust the lane itself, not the stored flag: idle clean-up or a
        // Finish lane outside the bake-off may have removed it meanwhile.
        const lane = this.laneDb.getById(winner.laneId);
        const gone =
          !lane ||
          lane.status === "finished" ||
          !(await this.lanes.liveStatus(lane)).exists;
        if (gone) {
          winner.laneFinished = true;
          await this.db.save(record);
        }
      }
      if (!entrantEnded(winner) || !winner.laneId || winner.laneFinished) {
        throw new BakeoffError(
          "BAKEOFF_WINNER_NOT_READY",
          entrantEnded(winner)
            ? "This entrant has no lane any more, so it cannot be kept."
            : "This entrant is still running.",
          entrantEnded(winner)
            ? "Pick another entrant."
            : "Wait until it ends, or stop it first.",
        );
      }

      // Which other lanes would lose work, before anything changes.
      const others = record.entrants.filter(
        (x) => x.id !== winner.id && x.laneId && !x.laneFinished,
      );
      const needed: Array<Record<string, unknown>> = [];
      for (const o of others) {
        const lane = o.laneId ? this.laneDb.getById(o.laneId) : null;
        if (!lane || lane.status === "finished") continue;
        const live = await this.lanes.liveStatus(lane);
        if (!live.exists) continue;
        if (live.changedPaths.length > 0 || live.unpushedCommits.length > 0) {
          const code = lossConfirmationCode(
            lane.id,
            live.changedPaths,
            live.unpushedCommits,
          );
          if (input.confirm?.[lane.id] !== code) {
            needed.push({
              entrantId: o.id,
              harness: o.harness,
              laneId: lane.id,
              branch: lane.branch,
              uncommittedFiles: live.changedPaths,
              unpushedCommits: live.unpushedCommits,
              confirm: code,
            });
          }
        }
      }
      if (needed.length > 0) {
        throw new BakeoffError(
          "BAKEOFF_CONFIRM_NEEDED",
          "Finishing the other lanes removes their working copies. Their branches are kept, but uncommitted changes are discarded.",
          "Confirm to finish them, or commit the work you want to keep in those lanes first.",
          { lanes: needed },
        );
      }

      // Stop the others, then finish their lanes (branches kept).
      for (const o of others) {
        if (!entrantEnded(o)) {
          await this.stopEntrant(o, "cancelled", "A winner was picked.");
        }
      }
      const finished: string[] = [];
      for (const o of others) {
        if (!o.laneId) continue;
        await this.measure(o);
        const outcome = await this.finishLosingLane(o.laneId, input.confirm);
        if (outcome === "finished" || outcome === "gone") {
          o.laneFinished = true;
          if (outcome === "finished") finished.push(o.laneId);
          continue;
        }
        await this.db.save(record);
        throw new BakeoffError(
          outcome.code === "LANE_HAS_UNSAVED_WORK"
            ? "BAKEOFF_CONFIRM_NEEDED"
            : "BAKEOFF_START_FAILED",
          `${o.harness}'s lane could not be finished: ${outcome.message}`,
          outcome.nextStep,
          {
            lanes: [{ entrantId: o.id, laneId: o.laneId, ...outcome.details }],
          },
          outcome.status,
        );
      }
      record.status = "decided";
      record.winnerEntrantId = winner.id;
      record.winnerPickedAt = this.now().toISOString();
      record.winnerPickedByUserId = input.userId ?? null;
      record.endedAt = record.endedAt ?? record.winnerPickedAt;
      this.audit()?.emit("ai.bakeoff.winner", {
        bakeoffId: record.id,
        vibeId: record.vibeId,
        winnerEntrantId: winner.id,
        harness: winner.harness,
        model: winner.model,
        laneId: winner.laneId,
        branch: winner.branch,
        finishedLanes: finished,
        userId: input.userId ?? null,
      });
      return this.db.save(record);
    });
  }
}
