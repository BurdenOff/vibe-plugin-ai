/**
 * Proof packs (BOFF-23754): the VibeControls agent runs a vibe's checks on
 * a lane itself and records what happened, so a reviewer does not have to
 * trust the coding agent's own claim that the work builds and passes.
 *
 * Design
 * - Checks belong to a vibe (see db/proof.ts). Each is an argument list run
 *   without a shell in the lane's worktree, one after the other, with its
 *   own time limit. A run can be cancelled; a time limit or a cancel stops
 *   the whole process tree (process group on Linux and macOS, `taskkill /T`
 *   on Windows), the same way the agent's task runner does.
 * - A bare program name is looked up on the agent's own PATH only, never in
 *   the lane's folder, so the coding agent cannot slip in a program of the
 *   same name (for example in `node_modules/.bin`, which Git ignores). A
 *   check may name a path in the lane explicitly (`./gradlew`); the pack
 *   records the program that was started and flags one from the lane.
 * - The pack records the commit, whether there were uncommitted changes,
 *   a fingerprint of the working copy before and after the checks, the diff
 *   against the lane's base and, per check, the command, exit code,
 *   duration and the last 64 KB of its output after redaction.
 * - "Changed after the checks": when a pack is read, the working copy's
 *   fingerprint is computed again; if it differs from the one recorded when
 *   the checks ended, the pack says so. After the lane is finished only the
 *   branch tip can be compared.
 * - Only a check that exited with 0 inside its time limit is `passed`. A
 *   pack is `passed` only when it has checks and all of them passed.
 * - One run per lane at a time and at most two runs per agent.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  PROOF_DEFAULT_RETENTION_DAYS,
  PROOF_DEFAULT_TIMEOUT_SEC,
  PROOF_MAX_CHECKS,
  PROOF_MAX_PACKS_PER_LANE,
  PROOF_MAX_RETENTION_DAYS,
  PROOF_MAX_TIMEOUT_SEC,
  PROOF_MIN_RETENTION_DAYS,
  PROOF_MIN_TIMEOUT_SEC,
  type ProofCheck,
  type ProofCheckResult,
  type ProofCheckStatus,
  type ProofDiffSummary,
  type ProofPack,
  type ProofPackDatabase,
  type ProofPackStatus,
  type ProofSettings,
  type ProofSettingsDatabase,
} from "../db/proof.js";
import type { LaneDatabase, LaneRecord } from "../db/lanes.js";
import { type GitRunner, runGit, isSafeRefInput } from "./lanes.js";
import {
  CommandLineError,
  parseCommandLine,
  redactOutput,
  secretEnvValues,
  stripAnsi,
  tailText,
} from "./proof-text.js";

// ── Limits ────────────────────────────────────────────────────────────

/** Output kept per check, after redaction. */
export const PROOF_OUTPUT_MAX_BYTES = 64 * 1024;
/** Output read per check before the tail is cut (bounds memory). */
const PROOF_OUTPUT_READ_BYTES = 512 * 1024;
const PROOF_MAX_NAME_LENGTH = 60;
const PROOF_MAX_RUNS_PER_AGENT = 2;
/** Grace between SIGTERM and SIGKILL when a check is stopped. */
const STOP_GRACE_MS = 3000;
const MAX_DIFF_FILES = 50;
/** New files hashed for the fingerprint; beyond this only names count. */
const MAX_HASHED_UNTRACKED = 2000;
const MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024;

// ── Errors ────────────────────────────────────────────────────────────

export type ProofErrorCode =
  | "PROOF_INVALID_SETTINGS"
  | "PROOF_NO_CHECKS"
  | "PROOF_LANE_NOT_FOUND"
  | "PROOF_LANE_NOT_OPEN"
  | "PROOF_RUN_ACTIVE"
  | "PROOF_BUSY"
  | "PROOF_PACK_NOT_FOUND"
  | "PROOF_NOT_RUNNING"
  | "LANE_CHECKS_NOT_RUN";

const STATUS_BY_CODE: Record<ProofErrorCode, number> = {
  PROOF_INVALID_SETTINGS: 400,
  PROOF_NO_CHECKS: 409,
  PROOF_LANE_NOT_FOUND: 404,
  PROOF_LANE_NOT_OPEN: 409,
  PROOF_RUN_ACTIVE: 409,
  PROOF_BUSY: 429,
  PROOF_PACK_NOT_FOUND: 404,
  PROOF_NOT_RUNNING: 409,
  LANE_CHECKS_NOT_RUN: 409,
};

/** A refusal the routes return as `{ error, code, nextStep, ...details }`. */
export class ProofError extends Error {
  readonly status: number;
  constructor(
    readonly code: ProofErrorCode,
    message: string,
    readonly nextStep: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ProofError";
    this.status = STATUS_BY_CODE[code];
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

// ── Settings validation ───────────────────────────────────────────────

export interface ProofCheckInput {
  id?: string;
  name: string;
  command: string;
  timeoutSec?: number;
}

export interface ProofSettingsInput {
  vibeId: string;
  checks: ProofCheckInput[];
  retentionDays?: number;
  requireBeforeFinish?: boolean;
}

/** Default settings for a vibe that has none yet. */
export function defaultProofSettings(vibeId: string): ProofSettings {
  return {
    vibeId,
    checks: [],
    retentionDays: PROOF_DEFAULT_RETENTION_DAYS,
    requireBeforeFinish: true,
    updatedAt: new Date(0).toISOString(),
  };
}

/**
 * Check and normalise the settings a user saves. Every problem is reported
 * with the check it belongs to, so the editor can point at it.
 */
export function validateProofSettings(
  input: ProofSettingsInput,
  now = new Date(),
): ProofSettings {
  const vibeId = input.vibeId.trim();
  if (!vibeId) {
    throw new ProofError(
      "PROOF_INVALID_SETTINGS",
      "The vibe id is missing.",
      "Open the settings from a vibe and save again.",
    );
  }
  if (input.checks.length > PROOF_MAX_CHECKS) {
    throw new ProofError(
      "PROOF_INVALID_SETTINGS",
      `A vibe can have at most ${PROOF_MAX_CHECKS} checks.`,
      "Remove a check, or combine two in a script.",
    );
  }
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  const checks: ProofCheck[] = input.checks.map((c, index) => {
    const at = { checkIndex: index };
    const name = c.name.trim();
    if (!name || name.length > PROOF_MAX_NAME_LENGTH) {
      throw new ProofError(
        "PROOF_INVALID_SETTINGS",
        `Check ${index + 1} needs a name of 1 to ${PROOF_MAX_NAME_LENGTH} characters.`,
        "Give the check a short name such as Build or Unit tests.",
        at,
      );
    }
    const key = name.toLowerCase();
    if (seenNames.has(key)) {
      throw new ProofError(
        "PROOF_INVALID_SETTINGS",
        `Two checks are called "${name}".`,
        "Give every check its own name.",
        at,
      );
    }
    seenNames.add(key);
    let argv: string[];
    try {
      argv = parseCommandLine(c.command);
    } catch (err) {
      if (err instanceof CommandLineError) {
        throw new ProofError(
          "PROOF_INVALID_SETTINGS",
          `Check "${name}": ${err.message}`,
          err.nextStep,
          at,
        );
      }
      throw err;
    }
    const timeoutSec = c.timeoutSec ?? PROOF_DEFAULT_TIMEOUT_SEC;
    if (
      !Number.isInteger(timeoutSec) ||
      timeoutSec < PROOF_MIN_TIMEOUT_SEC ||
      timeoutSec > PROOF_MAX_TIMEOUT_SEC
    ) {
      throw new ProofError(
        "PROOF_INVALID_SETTINGS",
        `Check "${name}": the time limit must be a whole number of seconds from ${PROOF_MIN_TIMEOUT_SEC} to ${PROOF_MAX_TIMEOUT_SEC}.`,
        "Set a time limit of at most 30 minutes.",
        at,
      );
    }
    const id =
      c.id && /^[A-Za-z0-9_-]{1,64}$/.test(c.id) && !seenIds.has(c.id)
        ? c.id
        : randomUUID();
    seenIds.add(id);
    return { id, name, command: c.command.trim(), argv, timeoutSec };
  });
  const retentionDays = input.retentionDays ?? PROOF_DEFAULT_RETENTION_DAYS;
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < PROOF_MIN_RETENTION_DAYS ||
    retentionDays > PROOF_MAX_RETENTION_DAYS
  ) {
    throw new ProofError(
      "PROOF_INVALID_SETTINGS",
      `Packs can be kept for ${PROOF_MIN_RETENTION_DAYS} to ${PROOF_MAX_RETENTION_DAYS} days.`,
      `Choose a number of days in that range; the default is ${PROOF_DEFAULT_RETENTION_DAYS}.`,
    );
  }
  return {
    vibeId,
    checks,
    retentionDays,
    requireBeforeFinish: input.requireBeforeFinish ?? true,
    updatedAt: now.toISOString(),
  };
}

// ── Working copy state ────────────────────────────────────────────────

export interface WorkingCopyState {
  headSha: string | null;
  dirty: boolean;
  fingerprint: string;
}

/**
 * A fingerprint of the commit and every uncommitted change in `cwd`: the
 * HEAD commit, the full diff of tracked files against it and the names and
 * contents of new files Git does not ignore. Ignored files (build output,
 * dependencies) are left out, so a build does not make its own pack stale.
 */
export async function workingCopyState(
  cwd: string,
  git: GitRunner = runGit,
): Promise<WorkingCopyState | null> {
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], cwd);
  const headSha = head.code === 0 ? head.stdout.trim() || null : null;
  const diff = await git(
    ["diff", "--no-ext-diff", "--binary", headSha ? "HEAD" : "--cached"],
    cwd,
  );
  const untracked = await git(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    cwd,
  );
  if (diff.code !== 0 || untracked.code !== 0) return null;
  const newFiles = untracked.stdout.split("\0").filter(Boolean).sort();
  const hash = createHash("sha256");
  hash.update(`head:${headSha ?? "none"}\n`);
  hash.update(diff.stdout);
  newFiles.forEach((rel, i) => {
    hash.update(`\nnew:${rel}\n`);
    if (i >= MAX_HASHED_UNTRACKED) return;
    try {
      const full = path.join(cwd, rel);
      const st = statSync(full);
      if (!st.isFile()) return;
      if (st.size > MAX_HASHED_FILE_BYTES) {
        hash.update(`size:${st.size}:mtime:${st.mtimeMs}`);
      } else {
        hash.update(readFileSync(full));
      }
    } catch {
      hash.update("unreadable");
    }
  });
  return {
    headSha,
    dirty: diff.stdout.length > 0 || newFiles.length > 0,
    fingerprint: hash.digest("hex"),
  };
}

/** Files changed against the lane's base, with line counts. */
export async function diffSummary(
  lane: LaneRecord,
  git: GitRunner = runGit,
): Promise<ProofDiffSummary | null> {
  const cwd = lane.worktreePath;
  let base: string | null = null;
  let baseSha: string | null = null;
  if (lane.baseRef && isSafeRefInput(lane.baseRef)) {
    const r = await git(
      ["merge-base", "HEAD", `${lane.baseRef}^{commit}`],
      cwd,
    );
    if (r.code === 0 && r.stdout.trim()) {
      base = lane.baseRef;
      baseSha = r.stdout.trim();
    }
  }
  if (!baseSha && lane.baseSha) {
    base = lane.baseSha.slice(0, 12);
    baseSha = lane.baseSha;
  }
  if (!baseSha) return null;
  const numstat = await git(
    ["diff", "--no-ext-diff", "--numstat", baseSha],
    cwd,
  );
  const untracked = await git(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    cwd,
  );
  if (numstat.code !== 0) return null;
  let insertions = 0;
  let deletions = 0;
  const files: string[] = [];
  for (const line of numstat.stdout.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    insertions += m[1] === "-" ? 0 : Number(m[1]);
    deletions += m[2] === "-" ? 0 : Number(m[2]);
    files.push(m[3] ?? "");
  }
  const newFiles =
    untracked.code === 0 ? untracked.stdout.split("\0").filter(Boolean) : [];
  return {
    base,
    baseSha,
    filesChanged: files.length + newFiles.length,
    insertions,
    deletions,
    files: [...files, ...newFiles].slice(0, MAX_DIFF_FILES),
    untrackedFiles: newFiles.length,
  };
}

// ── Running one check ─────────────────────────────────────────────────

export interface CheckProcessResult {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  output: string;
  outputBytes: number;
  /** Set when the command could not be started. */
  startError: string | null;
  /** Absolute path of the program started; null when none was. */
  program: string | null;
  /** True when that program lies inside the working folder. */
  programInWorktree: boolean;
}

export interface CheckProcessOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  /** Called with a function that stops the check. */
  onStart?: (stop: () => void) => void;
}

export type CheckProcessRunner = (
  argv: string[],
  opts: CheckProcessOptions,
) => Promise<CheckProcessResult>;

/** Stop a process and everything it started. */
function killTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    if (process.platform === "win32") {
      Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
    } else {
      // The check runs in its own process group (detached), so the
      // negative pid reaches every child it started.
      process.kill(-pid, signal);
    }
  } catch {
    // Already gone.
  }
}

export interface ResolvedProgram {
  /** Absolute path of the program, symbolic links resolved. */
  path: string;
  /** True when the program lies inside the working folder. */
  insideCwd: boolean;
}

/** True when `child` is `parent` or lies below it. */
function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Find the program to start for a check.
 *
 * - A bare name is looked up on the agent's own PATH only, never in the
 *   lane's folder: a coding agent working in the lane could otherwise put
 *   a program of the same name in `node_modules/.bin` (ignored by Git, so
 *   invisible in the diff) that always exits 0. Relative PATH entries
 *   (such as `.`) are skipped for the same reason.
 * - A path (`./gradlew`, `node_modules/.bin/eslint`) is taken relative to
 *   the lane's folder; the result says that it lies there so the pack can
 *   show it.
 */
export function resolveProgram(
  program: string,
  cwd: string,
  env: Record<string, string | undefined>,
): ResolvedProgram | null {
  const root = realOrSelf(path.resolve(cwd));
  let found: string | null;
  if (program.includes("/") || program.includes("\\")) {
    const full = path.resolve(cwd, program);
    found = existsSync(full) ? full : null;
  } else {
    const searchPath = (env["PATH"] ?? env["Path"] ?? "")
      .split(path.delimiter)
      .filter((dir) => dir && path.isAbsolute(dir))
      .join(path.delimiter);
    found = searchPath ? Bun.which(program, { PATH: searchPath }) : null;
  }
  if (!found) return null;
  const real = realOrSelf(found);
  return { path: real, insideCwd: isWithin(root, real) };
}

/** The message for a bare name that is not on the agent's PATH. */
function notFoundMessage(program: string, cwd: string): string {
  const bare = !program.includes("/") && !program.includes("\\");
  if (bare && existsSync(path.join(cwd, "node_modules", ".bin", program))) {
    return `Command not found on the agent's PATH: ${program}. It exists only in this lane's node_modules/.bin, which the coding agent can change, so it is not looked up there. Run it through a package script (for example "bun run test"), install it on the agent's machine, or name the path ./node_modules/.bin/${program} to run the lane's copy (the proof pack will say so).`;
  }
  return `Command not found: ${program}. Install it on the agent's machine, or use its full path or a package script.`;
}

/** Read a stream to the end, keeping at most `limit` bytes of its end. */
async function readTail(
  stream: ReadableStream<Uint8Array>,
  sink: { chunks: Uint8Array[]; bytes: number; total: number },
  limit: number,
): Promise<void> {
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    sink.chunks.push(value);
    sink.bytes += value.byteLength;
    sink.total += value.byteLength;
    while (sink.bytes > limit && sink.chunks.length > 1) {
      const first = sink.chunks.shift();
      sink.bytes -= first?.byteLength ?? 0;
    }
  }
}

export const runCheckProcess: CheckProcessRunner = async (argv, opts) => {
  const program = argv[0] ?? "";
  const resolved = resolveProgram(program, opts.cwd, opts.env);
  if (!resolved) {
    return {
      exitCode: null,
      timedOut: false,
      cancelled: false,
      output: "",
      outputBytes: 0,
      startError: notFoundMessage(program, opts.cwd),
      program: null,
      programInWorktree: false,
    };
  }
  const started = {
    program: resolved.path,
    programInWorktree: resolved.insideCwd,
  };
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([resolved.path, ...argv.slice(1)], {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(process.platform === "win32"
        ? { windowsHide: true }
        : { detached: true }),
    });
  } catch (err) {
    return {
      exitCode: null,
      timedOut: false,
      cancelled: false,
      output: "",
      outputBytes: 0,
      startError: `The command could not be started: ${err instanceof Error ? err.message : String(err)}`,
      ...started,
    };
  }

  let stopped = false;
  let cancelled = false;
  let timedOut = false;
  let exited = false;
  const stop = () => {
    if (stopped || exited) return;
    stopped = true;
    killTree(proc.pid, "SIGTERM");
    setTimeout(() => {
      if (!exited) killTree(proc.pid, "SIGKILL");
    }, STOP_GRACE_MS).unref?.();
  };
  opts.onStart?.(() => {
    cancelled = true;
    stop();
  });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, opts.timeoutMs);

  const sink = { chunks: [] as Uint8Array[], bytes: 0, total: 0 };
  try {
    const out = proc.stdout;
    const err = proc.stderr;
    await Promise.all([
      out instanceof ReadableStream
        ? readTail(out, sink, PROOF_OUTPUT_READ_BYTES)
        : Promise.resolve(),
      err instanceof ReadableStream
        ? readTail(err, sink, PROOF_OUTPUT_READ_BYTES)
        : Promise.resolve(),
    ]);
    const code = await proc.exited;
    exited = true;
    return {
      exitCode: code,
      timedOut,
      cancelled: cancelled && !timedOut,
      output: Buffer.concat(sink.chunks).toString("utf8"),
      outputBytes: sink.total,
      startError: null,
      ...started,
    };
  } finally {
    exited = true;
    clearTimeout(timer);
  }
};

// ── Pack view ─────────────────────────────────────────────────────────

/**
 * - `running`: the checks are still running.
 * - `current`: the code is the same as when the checks ended.
 * - `changed`: the code changed after the checks ended.
 * - `unknown`: the working copy can no longer be read.
 */
export type ProofFreshness = "running" | "current" | "changed" | "unknown";

export interface ProofPackView extends ProofPack {
  passed: boolean;
  counts: Record<ProofCheckStatus, number>;
  /**
   * Checks that ran a program from the lane's own folder, which the coding
   * agent can change. Shown next to the result; zero for a pack whose
   * checks only use programs installed on the agent's machine.
   */
  checksFromWorktree: number;
  freshness: ProofFreshness;
  freshnessDetail: string;
}

function countStatuses(
  checks: ProofCheckResult[],
): Record<ProofCheckStatus, number> {
  const counts: Record<ProofCheckStatus, number> = {
    pending: 0,
    running: 0,
    passed: 0,
    failed: 0,
    timed_out: 0,
    cancelled: 0,
    skipped: 0,
    error: 0,
  };
  for (const c of checks) counts[c.status] += 1;
  return counts;
}

/** Only a pack whose every check passed is a passed pack. */
export function packPassed(
  pack: Pick<ProofPack, "checks" | "status">,
): boolean {
  return (
    pack.status === "passed" &&
    pack.checks.length > 0 &&
    pack.checks.every((c) => c.status === "passed")
  );
}

function overallStatus(checks: ProofCheckResult[]): ProofPackStatus {
  if (checks.length === 0) return "failed";
  return checks.every((c) => c.status === "passed") ? "passed" : "failed";
}

// ── Service ───────────────────────────────────────────────────────────

export interface ProofServiceOptions {
  settingsDb: ProofSettingsDatabase;
  packDb: ProofPackDatabase;
  laneDb: LaneDatabase;
  git?: GitRunner;
  runCheck?: CheckProcessRunner;
  env?: () => Record<string, string | undefined>;
  now?: () => Date;
  logger?: { warn(source: string, msg: string): void };
}

interface ActiveRun {
  packId: string;
  laneId: string;
  cancelRequested: boolean;
  stop: (() => void) | null;
  /** Settles once the pack is written (or its setup failed). */
  prepared: Promise<void>;
  done: Promise<void>;
}

export class ProofService {
  private readonly settingsDb: ProofSettingsDatabase;
  private readonly packDb: ProofPackDatabase;
  private readonly laneDb: LaneDatabase;
  private readonly git: GitRunner;
  private readonly runCheck: CheckProcessRunner;
  private readonly env: () => Record<string, string | undefined>;
  private readonly now: () => Date;
  private readonly logger: ProofServiceOptions["logger"];
  private readonly active = new Map<string, ActiveRun>();

  constructor(opts: ProofServiceOptions) {
    this.settingsDb = opts.settingsDb;
    this.packDb = opts.packDb;
    this.laneDb = opts.laneDb;
    this.git = opts.git ?? runGit;
    this.runCheck = opts.runCheck ?? runCheckProcess;
    this.env = opts.env ?? (() => ({ ...process.env }));
    this.now = opts.now ?? (() => new Date());
    this.logger = opts.logger;
  }

  // ── Settings ──

  getSettings(vibeId: string): ProofSettings {
    return this.settingsDb.get(vibeId) ?? defaultProofSettings(vibeId);
  }

  async saveSettings(input: ProofSettingsInput): Promise<ProofSettings> {
    const settings = validateProofSettings(input, this.now());
    return this.settingsDb.save(settings);
  }

  // ── Runs ──

  private requireOpenLane(laneId: string): LaneRecord {
    const lane = this.laneDb.getById(laneId);
    if (!lane) {
      throw new ProofError(
        "PROOF_LANE_NOT_FOUND",
        "Lane not found.",
        "Refresh the session list.",
      );
    }
    if (lane.status !== "active" || !existsSync(lane.worktreePath)) {
      throw new ProofError(
        "PROOF_LANE_NOT_OPEN",
        "This lane has no working copy any more, so its checks cannot run.",
        "Start a new lane from the branch to run the checks again.",
      );
    }
    return lane;
  }

  private checksFor(lane: LaneRecord): ProofCheck[] {
    const checks = lane.vibeId ? this.getSettings(lane.vibeId).checks : [];
    if (checks.length === 0) {
      throw new ProofError(
        "PROOF_NO_CHECKS",
        lane.vibeId
          ? "This vibe has no checks yet."
          : "This lane belongs to no vibe, so it has no checks.",
        lane.vibeId
          ? "Add checks such as build and test in the vibe's Proof settings, then run them."
          : "Start the session from a vibe to use its checks.",
      );
    }
    return checks;
  }

  private activeRunForLane(laneId: string): ActiveRun | null {
    for (const run of this.active.values()) {
      if (run.laneId === laneId) return run;
    }
    return null;
  }

  /** Start the vibe's checks on a lane; returns the new pack at once. */
  async startRun(laneId: string): Promise<ProofPackView> {
    const lane = this.requireOpenLane(laneId);
    const checks = this.checksFor(lane);
    const activeRun = this.activeRunForLane(laneId);
    if (activeRun) {
      throw new ProofError(
        "PROOF_RUN_ACTIVE",
        "The checks of this lane are already running.",
        "Wait for them to end, or cancel the run.",
        { packId: activeRun.packId },
      );
    }
    if (this.active.size >= PROOF_MAX_RUNS_PER_AGENT) {
      throw new ProofError(
        "PROOF_BUSY",
        `This agent already runs checks for ${this.active.size} lanes.`,
        "Try again when one of those runs has ended.",
      );
    }
    const settings = lane.vibeId
      ? this.getSettings(lane.vibeId)
      : defaultProofSettings("");

    // Reserve the lane's slot before the first await. The checks above and
    // this reservation run in one synchronous step, so two requests for the
    // same lane that arrive together cannot both pass them, and the agent's
    // limit cannot be exceeded while a run is still being set up.
    const packId = randomUUID();
    let resolveDone: () => void = () => undefined;
    let resolvePrepared: () => void = () => undefined;
    const run: ActiveRun = {
      packId,
      laneId: lane.id,
      cancelRequested: false,
      stop: null,
      prepared: new Promise<void>((r) => {
        resolvePrepared = r;
      }),
      done: new Promise<void>((r) => {
        resolveDone = r;
      }),
    };
    this.active.set(packId, run);

    let pack: ProofPack;
    try {
      pack = await this.preparePack(lane, checks, settings, packId);
    } catch (err) {
      this.active.delete(packId);
      resolvePrepared();
      resolveDone();
      throw err;
    }
    resolvePrepared();

    void this.execute(pack, run)
      .catch((err: unknown) =>
        this.logger?.warn(
          "ai-proof",
          `Proof run ${pack.id} ended with an error: ${String(err)}`,
        ),
      )
      .finally(() => {
        this.active.delete(pack.id);
        resolveDone();
      });
    return this.view(pack);
  }

  /** Record the new running pack; the caller has reserved its slot. */
  private async preparePack(
    lane: LaneRecord,
    checks: ProofCheck[],
    settings: ProofSettings,
    packId: string,
  ): Promise<ProofPack> {
    const state = await workingCopyState(lane.worktreePath, this.git);
    const diff = await diffSummary(lane, this.git);
    const now = this.now();
    const pack: ProofPack = {
      id: packId,
      vibeId: lane.vibeId,
      laneId: lane.id,
      sessionId: lane.sessionId,
      repoRoot: lane.repoRoot,
      worktreePath: lane.worktreePath,
      branch: lane.branch,
      headSha: state?.headSha ?? null,
      dirty: state?.dirty ?? false,
      startFingerprint: state?.fingerprint ?? null,
      endFingerprint: null,
      changedByChecks: false,
      diff,
      status: "running",
      trigger: "manual",
      checks: checks.map((c) => ({
        checkId: c.id,
        name: c.name,
        argv: c.argv,
        timeoutSec: c.timeoutSec,
        status: "pending",
        exitCode: null,
        durationMs: null,
        output: "",
        outputTruncated: false,
        outputBytes: 0,
        message: null,
        startedAt: null,
        finishedAt: null,
      })),
      createdAt: now.toISOString(),
      startedAt: now.toISOString(),
      finishedAt: null,
      expiresAt: new Date(
        now.getTime() + settings.retentionDays * 86_400_000,
      ).toISOString(),
    };
    await this.packDb.putDurable(pack);
    await this.packDb.trimLane(lane.id, PROOF_MAX_PACKS_PER_LANE);
    return pack;
  }

  private async execute(pack: ProofPack, run: ActiveRun): Promise<void> {
    const env: Record<string, string | undefined> = {
      ...this.env(),
      CI: "true",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      GIT_TERMINAL_PROMPT: "0",
    };
    const secrets = secretEnvValues(env);
    for (const check of pack.checks) {
      if (run.cancelRequested) {
        check.status = "skipped";
        check.message = "Not run: the run was cancelled before this check.";
        continue;
      }
      const started = this.now();
      check.status = "running";
      check.startedAt = started.toISOString();
      this.packDb.put(pack);
      const result = await this.runCheck(check.argv, {
        cwd: pack.worktreePath,
        env,
        timeoutMs: check.timeoutSec * 1000,
        onStart: (stop) => {
          run.stop = stop;
          if (run.cancelRequested) stop();
        },
      });
      run.stop = null;
      const ended = this.now();
      check.finishedAt = ended.toISOString();
      check.durationMs = Math.max(0, ended.getTime() - started.getTime());
      check.exitCode = result.exitCode;
      check.outputBytes = result.outputBytes;
      check.program = result.program;
      check.programInWorktree = result.programInWorktree;
      const cleaned = redactOutput(stripAnsi(result.output), secrets);
      const tail = tailText(cleaned, PROOF_OUTPUT_MAX_BYTES);
      check.output = tail.text;
      check.outputTruncated =
        tail.truncated || result.outputBytes > Buffer.byteLength(result.output);
      if (result.startError) {
        check.status = "error";
        check.message = result.startError;
      } else if (result.timedOut) {
        check.status = "timed_out";
        check.message = `Stopped after the time limit of ${check.timeoutSec} seconds.`;
      } else if (result.cancelled || run.cancelRequested) {
        check.status = "cancelled";
        check.message = "Stopped because the run was cancelled.";
      } else if (result.exitCode === 0) {
        check.status = "passed";
        check.message = null;
      } else {
        check.status = "failed";
        check.message = `Exited with code ${result.exitCode ?? "unknown"}.`;
      }
      this.packDb.put(pack);
    }
    const state = existsSync(pack.worktreePath)
      ? await workingCopyState(pack.worktreePath, this.git)
      : null;
    pack.endFingerprint = state?.fingerprint ?? null;
    pack.changedByChecks =
      pack.startFingerprint !== null &&
      pack.endFingerprint !== null &&
      pack.startFingerprint !== pack.endFingerprint;
    pack.finishedAt = this.now().toISOString();
    pack.status = run.cancelRequested
      ? "cancelled"
      : overallStatus(pack.checks);
    await this.packDb.putDurable(pack);
  }

  /** Cancel a running pack; resolves once its final state is written. */
  async cancel(packId: string): Promise<ProofPackView> {
    await this.untilPrepared(packId);
    const pack = this.packDb.get(packId);
    if (!pack) {
      throw new ProofError(
        "PROOF_PACK_NOT_FOUND",
        "Proof pack not found.",
        "It may have expired. Run the checks again.",
      );
    }
    const run = this.active.get(packId);
    if (!run) {
      throw new ProofError(
        "PROOF_NOT_RUNNING",
        "These checks are not running.",
        "Nothing to cancel.",
      );
    }
    run.cancelRequested = true;
    run.stop?.();
    await run.done;
    return this.view(this.packDb.get(packId) ?? pack);
  }

  /** Wait for a pack's run to end (tests and shutdown). */
  async waitFor(packId: string): Promise<void> {
    await this.active.get(packId)?.done;
  }

  /**
   * A run's id is known (for example from PROOF_RUN_ACTIVE) as soon as its
   * slot is reserved, a moment before its pack is written. Wait for that
   * write so a caller that follows the id never reads "not found" for a run
   * that exists.
   */
  private async untilPrepared(packId: string): Promise<void> {
    const run = this.active.get(packId);
    if (run && !this.packDb.get(packId)) await run.prepared;
  }

  // ── Reading ──

  async get(packId: string): Promise<ProofPackView> {
    await this.untilPrepared(packId);
    await this.packDb.pruneExpired(this.now());
    const pack = this.packDb.get(packId);
    if (!pack) {
      throw new ProofError(
        "PROOF_PACK_NOT_FOUND",
        "Proof pack not found.",
        "It may have expired. Run the checks again.",
      );
    }
    return this.view(pack);
  }

  async list(
    filter: { laneId?: string; vibeId?: string; sessionId?: string },
    pagination: { limit?: number; offset?: number } = {},
  ): Promise<{ items: ProofPackView[]; total: number; hasMore: boolean }> {
    await this.packDb.pruneExpired(this.now());
    const page = this.packDb.list(filter, {
      limit: Math.min(Math.max(pagination.limit ?? 20, 1), 100),
      offset: Math.max(pagination.offset ?? 0, 0),
    });
    const items: ProofPackView[] = [];
    for (const p of page.items) items.push(await this.view(p));
    return { items, total: page.total, hasMore: page.hasMore };
  }

  /** The pack with its pass state and whether the code changed since. */
  async view(pack: ProofPack): Promise<ProofPackView> {
    const base = {
      ...pack,
      passed: packPassed(pack),
      counts: countStatuses(pack.checks),
      checksFromWorktree: pack.checks.filter((c) => c.programInWorktree).length,
    };
    if (pack.status === "running" && this.active.has(pack.id)) {
      return {
        ...base,
        freshness: "running",
        freshnessDetail: "The checks are still running.",
      };
    }
    const fresh = await this.freshness(pack);
    return { ...base, ...fresh };
  }

  private async freshness(
    pack: ProofPack,
  ): Promise<{ freshness: ProofFreshness; freshnessDetail: string }> {
    const lane = this.laneDb.getById(pack.laneId);
    const worktreeOpen =
      lane?.status === "active" && existsSync(pack.worktreePath);
    if (worktreeOpen) {
      const state = await workingCopyState(pack.worktreePath, this.git);
      const recorded = pack.endFingerprint ?? pack.startFingerprint;
      if (!state || !recorded) {
        return {
          freshness: "unknown",
          freshnessDetail: "The working copy could not be read.",
        };
      }
      if (state.fingerprint === recorded) {
        return {
          freshness: "current",
          freshnessDetail: "The code is the same as when the checks ran.",
        };
      }
      return {
        freshness: "changed",
        freshnessDetail:
          state.headSha !== pack.headSha
            ? "New commits were made after the checks ran."
            : "Files were changed after the checks ran.",
      };
    }
    // The worktree is gone (lane finished): compare the branch tip.
    if (!pack.headSha || !existsSync(pack.repoRoot)) {
      return {
        freshness: "unknown",
        freshnessDetail: "The repository can no longer be read.",
      };
    }
    const tip = await this.git(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${pack.branch}`],
      pack.repoRoot,
    );
    if (tip.code !== 0) {
      return {
        freshness: "unknown",
        freshnessDetail: `The branch ${pack.branch} no longer exists.`,
      };
    }
    if (tip.stdout.trim() !== pack.headSha) {
      return {
        freshness: "changed",
        freshnessDetail: `The branch ${pack.branch} moved after the checks ran.`,
      };
    }
    return pack.dirty
      ? {
          freshness: "current",
          freshnessDetail:
            "The branch is where it was, but the checks also saw uncommitted changes that were not committed.",
        }
      : {
          freshness: "current",
          freshnessDetail: "The branch is where it was when the checks ran.",
        };
  }

  // ── Finishing a lane ──

  /**
   * Called before a lane is finished. When the vibe has checks and asks for
   * them before finishing, the lane needs a pack that ended (passed or not)
   * on the code as it is now. Without one the finish is refused, unless the
   * caller chose to finish without checks: that is recorded as a pack whose
   * checks are all `skipped`, so the reviewer sees it.
   */
  async beforeFinish(
    laneId: string,
    opts: { skipChecks?: boolean } = {},
  ): Promise<ProofPackView | null> {
    const lane = this.laneDb.getById(laneId);
    if (!lane?.vibeId || lane.status !== "active") return null;
    const settings = this.getSettings(lane.vibeId);
    if (settings.checks.length === 0 || !settings.requireBeforeFinish) {
      return null;
    }
    // A run counts from its reservation on, also before its pack is written.
    const activeRun = this.activeRunForLane(laneId);
    if (activeRun) {
      throw new ProofError(
        "PROOF_RUN_ACTIVE",
        "The checks of this lane are still running.",
        "Wait for them to end, then finish the lane.",
        { packId: activeRun.packId },
      );
    }
    const latest = this.packDb.latestForLane(laneId);
    const latestView =
      latest && latest.status !== "interrupted"
        ? await this.view(latest)
        : null;
    const latestCurrent = latestView?.freshness === "current";
    if (latestView && latestCurrent && latest?.trigger === "manual") {
      return latestView;
    }
    if (opts.skipChecks) {
      // A repeated finish (for example after confirming unsaved work)
      // reuses the skipped pack it already recorded.
      if (
        latestView &&
        latestCurrent &&
        latest?.trigger === "finish_without_checks"
      ) {
        return latestView;
      }
      return this.recordSkipped(lane, settings);
    }
    throw new ProofError(
      "LANE_CHECKS_NOT_RUN",
      latest
        ? "The code changed after the last checks ran."
        : "The vibe's checks have not run on this lane yet.",
      "Run the checks first, or finish without checks; skipped checks are recorded in the lane's proof pack.",
      {
        checks: settings.checks.length,
        ...(latest ? { latestPackId: latest.id } : {}),
      },
    );
  }

  private async recordSkipped(
    lane: LaneRecord,
    settings: ProofSettings,
  ): Promise<ProofPackView> {
    const state = await workingCopyState(lane.worktreePath, this.git);
    const diff = await diffSummary(lane, this.git);
    const now = this.now();
    const pack: ProofPack = {
      id: randomUUID(),
      vibeId: lane.vibeId,
      laneId: lane.id,
      sessionId: lane.sessionId,
      repoRoot: lane.repoRoot,
      worktreePath: lane.worktreePath,
      branch: lane.branch,
      headSha: state?.headSha ?? null,
      dirty: state?.dirty ?? false,
      startFingerprint: state?.fingerprint ?? null,
      endFingerprint: state?.fingerprint ?? null,
      changedByChecks: false,
      diff,
      status: "skipped",
      trigger: "finish_without_checks",
      checks: settings.checks.map((c) => ({
        checkId: c.id,
        name: c.name,
        argv: c.argv,
        timeoutSec: c.timeoutSec,
        status: "skipped",
        exitCode: null,
        durationMs: null,
        output: "",
        outputTruncated: false,
        outputBytes: 0,
        message: "Not run: the lane was finished without checks.",
        startedAt: null,
        finishedAt: null,
      })),
      createdAt: now.toISOString(),
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + settings.retentionDays * 86_400_000,
      ).toISOString(),
    };
    await this.packDb.putDurable(pack);
    await this.packDb.trimLane(lane.id, PROOF_MAX_PACKS_PER_LANE);
    return this.view(pack);
  }

  // ── Start-up ──

  /**
   * Packs left `running` by an agent that stopped are marked `interrupted`;
   * their unfinished checks become `cancelled` or `skipped`. Expired packs
   * are removed.
   */
  async recover(): Promise<{ interrupted: number; expired: number }> {
    let interrupted = 0;
    for (const pack of this.packDb.all()) {
      if (pack.status !== "running" || this.active.has(pack.id)) continue;
      for (const c of pack.checks) {
        if (c.status === "running") {
          c.status = "cancelled";
          c.message = "Stopped because the agent restarted.";
        } else if (c.status === "pending") {
          c.status = "skipped";
          c.message = "Not run: the agent restarted before this check.";
        }
      }
      pack.status = "interrupted";
      pack.finishedAt = this.now().toISOString();
      await this.packDb.putDurable(pack);
      interrupted += 1;
    }
    const expired = await this.packDb.pruneExpired(this.now());
    return { interrupted, expired };
  }

  /** Cancel every running check (agent shutdown). */
  async stopAll(): Promise<void> {
    const runs = [...this.active.values()];
    for (const run of runs) {
      run.cancelRequested = true;
      run.stop?.();
    }
    await Promise.all(runs.map((r) => r.done));
  }
}
