/**
 * Lanes: one Git worktree per AI session (BOFF-23750).
 *
 * Design
 * - Folder layout: `<agent data dir>/lanes/<repo slug>/<lane slug>`. The
 *   repo slug is the repository folder name plus a short hash of its full
 *   path, so two clones called `app` never collide. The lane slug is the
 *   lane name plus a short random id. Nothing is ever created inside the
 *   user's repository.
 * - Naming: the branch defaults to `lane/<lane slug>`; a caller may name it,
 *   and Git's own `check-ref-format` decides whether the name is valid. An
 *   existing branch is never reused, so a lane can never move someone's
 *   branch.
 * - Limits: at most `VIBE_AI_MAX_LANES` open lanes per agent (default 8),
 *   and a lane is refused when the disk holding the lanes folder has less
 *   than `VIBE_AI_LANES_MIN_FREE_MB` free (default 2048).
 * - Clean-up: "Finish lane" removes the worktree and keeps the branch. It
 *   refuses while the lane has uncommitted files or commits that exist on
 *   no remote, unless the caller repeats the request with the confirmation
 *   code from the refusal; that code is derived from the exact files and
 *   commits listed, so a confirmation never covers work it did not name.
 * - Recovery: on agent start every open lane is checked. A lane whose folder
 *   is gone is marked `missing` (Git's worktree entry is kept, so the lane
 *   works again if its disk comes back); a worktree found under the lanes
 *   folder without a record is registered again as a recovered lane so it
 *   can be seen and finished.
 * - Setup: a repository may hold a `.vibe-worktree-setup` file that links or
 *   copies untracked files (`.env`, `node_modules`) into each new lane and
 *   runs commands there (see lane-setup.ts). Links are removed before the
 *   worktree is, so removing a lane can never reach into the main checkout.
 * - Pruning: on agent start and every few hours, a lane whose folder is
 *   gone is first marked `missing`, and closed only once it has been
 *   missing for a day (a removable or network disk may come back); lanes idle for `VIBE_AI_LANE_STALE_DAYS` (default 14) that
 *   hold no uncommitted files and no commits missing elsewhere are finished
 *   (the branch stays), and records of lanes finished more than
 *   `VIBE_AI_LANE_HISTORY_DAYS` ago (default 30) are dropped. A lane that
 *   holds work is never removed by pruning; it is reported instead. The same
 *   pruning runs once before a lane is refused for the limit or low disk.
 * - Diff: a lane's changes against the point it left its base (committed,
 *   staged, unstaged and new files) are served as one unified diff.
 *
 * Git is always run without a shell, with an argument array, prompts off
 * and a fixed locale, so no ref, path or name can be read as a command.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  statfsSync,
} from "node:fs";
import path from "node:path";
import type { LaneDatabase, LaneRecord } from "../db/lanes.js";
import {
  applyFileStep,
  isSymlink,
  outputTail,
  previewLaneSetup,
  readLaneSetup,
  removeSetupLinks,
  runSetupCommand,
  setupLinkTargets,
  type CommandRunner,
  type LaneSetupPreview,
  type LaneSetupState,
  type LaneSetupStepResult,
} from "./lane-setup.js";

// ── Git runner ────────────────────────────────────────────────────────

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: string[], cwd: string) => Promise<GitResult>;

/** Runs `git <args>` in `cwd` without a shell. */
export const runGit: GitRunner = async (args, cwd) => {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

// ── Errors ────────────────────────────────────────────────────────────

export type LaneErrorCode =
  | "LANES_NOT_GIT"
  | "LANE_INVALID_PATH"
  | "LANE_INVALID_BRANCH"
  | "LANE_BRANCH_EXISTS"
  | "LANE_BASE_NOT_FOUND"
  | "LANE_LIMIT_REACHED"
  | "LANE_DISK_LOW"
  | "LANE_NOT_FOUND"
  | "LANE_BUSY"
  | "LANE_HAS_UNSAVED_WORK"
  | "LANE_NO_SETUP"
  | "LANE_GIT_FAILED"
  | "LANE_REMOTE_MISMATCH"
  | "LANE_PATCH_CONFLICT"
  | "LANE_PATCH_TRUNCATED"
  | "LANE_PATCH_INVALID";

const STATUS_BY_CODE: Record<LaneErrorCode, number> = {
  LANES_NOT_GIT: 409,
  LANE_INVALID_PATH: 400,
  LANE_INVALID_BRANCH: 400,
  LANE_BRANCH_EXISTS: 409,
  LANE_BASE_NOT_FOUND: 400,
  LANE_LIMIT_REACHED: 409,
  LANE_DISK_LOW: 507,
  LANE_NOT_FOUND: 404,
  LANE_BUSY: 409,
  LANE_HAS_UNSAVED_WORK: 409,
  LANE_NO_SETUP: 404,
  LANE_GIT_FAILED: 500,
  LANE_REMOTE_MISMATCH: 409,
  LANE_PATCH_CONFLICT: 409,
  LANE_PATCH_TRUNCATED: 422,
  LANE_PATCH_INVALID: 400,
};

/** A refusal the routes return as `{ error, code, nextStep, ...details }`. */
export class LaneError extends Error {
  readonly status: number;
  constructor(
    readonly code: LaneErrorCode,
    message: string,
    readonly nextStep: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "LaneError";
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

// ── Pure helpers (exported for tests) ────────────────────────────────

/** Lower-case, ASCII, dash-separated, at most `max` characters. */
export function slugify(value: string, max = 32): string {
  const slug = value
    .normalize("NFKD")
    // Drop the combining marks NFKD splits off ("é" -> "e").
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "lane";
}

/** Folder name for a repository: `<name>-<8 hex of its path>`. */
export function repoSlug(
  repoRoot: string,
  pathApi: typeof path = path,
): string {
  const base = pathApi.basename(repoRoot) || "repo";
  // Windows paths compare case-insensitively; hash the same string for
  // `C:\Work\App` and `c:\work\app`.
  const key =
    pathApi.sep === "\\"
      ? repoRoot.toLowerCase()
      : repoRoot.replace(/\/+$/, "");
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `${slugify(base, 24)}-${hash}`;
}

/** Whether `child` is `parent` or inside it, for the given path flavour. */
export function isInside(
  parent: string,
  child: string,
  pathApi: typeof path = path,
): boolean {
  const rel = pathApi.relative(parent, child);
  return (
    rel === "" ||
    (!rel.startsWith("..") && !pathApi.isAbsolute(rel) && rel !== "..")
  );
}

/**
 * A ref or branch name that cannot be read as a Git option and has no
 * control characters. Git's own validation runs after this.
 */
export function isSafeRefInput(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    !value.startsWith("-") &&
    ![...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    })
  );
}

export interface ParsedStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  /** Paths with staged, unstaged, conflicted or untracked changes. */
  changedFiles: string[];
}

/** Parses `git status --porcelain=v2 --branch -z --untracked-files=all`. */
export function parseStatusV2(output: string): ParsedStatus {
  const result: ParsedStatus = {
    branch: null,
    upstream: null,
    ahead: null,
    behind: null,
    changedFiles: [],
  };
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith("# branch.head ")) {
      const head = rec.slice("# branch.head ".length);
      result.branch = head === "(detached)" ? null : head;
    } else if (rec.startsWith("# branch.upstream ")) {
      result.upstream = rec.slice("# branch.upstream ".length);
    } else if (rec.startsWith("# branch.ab ")) {
      const m = /^# branch\.ab \+(\d+) -(\d+)$/.exec(rec);
      if (m) {
        result.ahead = Number(m[1] ?? 0);
        result.behind = Number(m[2] ?? 0);
      }
    } else if (rec.startsWith("1 ")) {
      result.changedFiles.push(fieldsAfter(rec, 8));
    } else if (rec.startsWith("2 ")) {
      result.changedFiles.push(fieldsAfter(rec, 9));
      i++; // the original path of a rename/copy follows as its own record
    } else if (rec.startsWith("u ")) {
      result.changedFiles.push(fieldsAfter(rec, 10));
    } else if (rec.startsWith("? ")) {
      result.changedFiles.push(rec.slice(2));
    }
  }
  return result;
}

/** The text after the first `n` space-separated fields (paths may hold spaces). */
function fieldsAfter(record: string, n: number): string {
  let idx = 0;
  for (let k = 0; k < n; k++) {
    idx = record.indexOf(" ", idx);
    if (idx < 0) return "";
    idx++;
  }
  return record.slice(idx);
}

/** Confirmation code bound to the exact work a finish would discard. */
export function lossConfirmationCode(
  laneId: string,
  uncommittedFiles: string[],
  unpushedCommits: string[],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        laneId,
        [...uncommittedFiles].sort(),
        [...unpushedCommits].sort(),
      ]),
    )
    .digest("hex")
    .slice(0, 12);
}

function nonNegativeIntFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const parsed = Number.parseInt(env[name] ?? "", 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function positiveIntFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const parsed = Number.parseInt(env[name] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// ── Service ───────────────────────────────────────────────────────────

export interface LaneAuditSink {
  emit(event: string, payload?: Record<string, unknown>): void;
}

export interface LaneServiceOptions {
  db: LaneDatabase;
  /** The agent data directory; lanes live in `<dataDir>/lanes`. */
  dataDir: string;
  git?: GitRunner;
  audit?: () => LaneAuditSink | undefined;
  env?: Record<string, string | undefined>;
  /** Free bytes on the disk holding `dir`; replaceable for tests. */
  freeBytes?: (dir: string) => number | null;
  /** Runs `run` steps of a setup file; replaceable for tests. */
  commandRunner?: CommandRunner;
  /** Last activity of the AI session in a lane (ISO time), for pruning. */
  sessionActivity?: (sessionId: string) => string | null;
  /** Whether the AI session in a lane is working right now. */
  sessionBusy?: (sessionId: string) => boolean;
  /** Clock; replaceable for tests. */
  now?: () => Date;
}

export interface RepoInfo {
  isGitRepo: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
  /** Suggested base: the current branch, else the remote default. */
  defaultBase: string | null;
  branches: string[];
  /** Why lanes are not offered, when `isGitRepo` is false. */
  reason?: string;
  /** The repository's `.vibe-worktree-setup`, summarised; null when absent. */
  setup?: LaneSetupPreview | null;
}

export interface LaneLiveStatus {
  exists: boolean;
  branch: string | null;
  changedFiles: number;
  changedPaths: string[];
  ahead: number | null;
  behind: number | null;
  /** What ahead/behind is measured against: the upstream or the base. */
  comparedTo: string | null;
  unpushedCommits: string[];
  error?: string;
}

export interface LaneView extends LaneRecord {
  live: LaneLiveStatus;
}

export interface CreateLaneInput {
  repoPath: string;
  baseRef?: string;
  branch?: string;
  name?: string;
  sessionId?: string | null;
  vibeId?: string | null;
  createdByUserId?: string | null;
  /**
   * Whether `run` steps of the setup file may run for this caller. The
   * routes decide it (local caller or operator opt-in); default false.
   */
  allowSetupCommands?: boolean;
}

export interface FinishLaneInput {
  confirm?: string;
  /** Session states that block a finish; the routes pass the live state. */
  sessionBusy?: boolean;
}

export interface FinishLaneResult {
  lane: LaneRecord;
  keptBranch: string;
  discardedFiles: string[];
  unpushedCommitsKeptOnBranch: string[];
}

const MAX_LISTED = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DIFF_BYTES = 1024 * 1024;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
const MAX_UNTRACKED_IN_DIFF = 50;

export interface LaneDiffFile {
  path: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** True for a file Git does not track yet. */
  untracked: boolean;
}

export interface LaneDiff {
  laneId: string;
  branch: string;
  /** What the diff is measured against (base branch name or short sha). */
  comparedTo: string | null;
  /** The commit the lane's changes start from (merge base with its base). */
  fromSha: string | null;
  files: LaneDiffFile[];
  /** Unified diff text, cut at `maxBytes`. */
  patch: string;
  truncated: boolean;
  generatedAt: string;
}

export interface PruneOptions {
  /** Report what would happen and change nothing. */
  dryRun?: boolean;
}

export interface PruneResult {
  dryRun: boolean;
  /** Lanes finished because they were idle and held no work. */
  finishedStale: string[];
  /** Lanes whose folder was found gone and that are now marked missing. */
  markedMissing: string[];
  /** Lanes closed because their folder had been gone for more than a day. */
  closedMissing: string[];
  /** Records of long-finished lanes dropped from the list. */
  removedRecords: number;
  /** Idle lanes kept because they still hold work, and why. */
  kept: Array<{ id: string; branch: string; reason: string }>;
  staleDays: number;
  historyDays: number;
}

export class LaneService {
  readonly lanesRoot: string;
  readonly maxLanes: number;
  readonly minFreeBytes: number;
  /** Idle days before a clean lane is finished by pruning (0 = never). */
  readonly staleDays: number;
  /** Days a finished lane stays in the list (0 = forever). */
  readonly historyDays: number;
  readonly setupTimeoutMs: number;
  private readonly db: LaneDatabase;
  private readonly commandRunner: CommandRunner;
  private readonly sessionActivity: (sessionId: string) => string | null;
  private readonly sessionBusy: (sessionId: string) => boolean;
  private readonly now: () => Date;
  /** Setups whose commands are still running, by lane id. */
  private readonly runningSetups = new Map<
    string,
    { done: Promise<void>; abort: AbortController }
  >();
  private readonly git: GitRunner;
  private readonly audit: () => LaneAuditSink | undefined;
  private readonly freeBytes: (dir: string) => number | null;
  /** Serialises create/finish so the cap cannot be raced past. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: LaneServiceOptions) {
    const env = opts.env ?? process.env;
    this.db = opts.db;
    this.git = opts.git ?? runGit;
    this.audit = opts.audit ?? (() => undefined);
    this.lanesRoot = path.join(opts.dataDir, "lanes");
    this.maxLanes = positiveIntFromEnv(env, "VIBE_AI_MAX_LANES", 8);
    this.minFreeBytes =
      positiveIntFromEnv(env, "VIBE_AI_LANES_MIN_FREE_MB", 2048) * 1024 * 1024;
    this.freeBytes = opts.freeBytes ?? defaultFreeBytes;
    this.staleDays = nonNegativeIntFromEnv(env, "VIBE_AI_LANE_STALE_DAYS", 14);
    this.historyDays = nonNegativeIntFromEnv(
      env,
      "VIBE_AI_LANE_HISTORY_DAYS",
      30,
    );
    this.setupTimeoutMs =
      positiveIntFromEnv(env, "VIBE_AI_LANE_SETUP_TIMEOUT_SEC", 600) * 1000;
    this.commandRunner = opts.commandRunner ?? runSetupCommand;
    this.sessionActivity = opts.sessionActivity ?? (() => null);
    this.sessionBusy = opts.sessionBusy ?? (() => false);
    this.now = opts.now ?? (() => new Date());
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async gitOk(args: string[], cwd: string): Promise<string> {
    const res = await this.git(args, cwd);
    if (res.code !== 0) {
      throw new LaneError(
        "LANE_GIT_FAILED",
        `git ${args[0]} failed: ${res.stderr.trim() || `exit ${res.code}`}`,
        "Check the repository on the agent machine (for example run `git status` there), then try again.",
      );
    }
    return res.stdout;
  }

  /** Resolves a user-supplied folder to its repository, or says why not. */
  async inspectRepo(repoPath: string): Promise<RepoInfo> {
    const notGit = (reason: string): RepoInfo => ({
      isGitRepo: false,
      repoRoot: null,
      currentBranch: null,
      defaultBase: null,
      branches: [],
      reason,
    });
    const dir = this.resolveExistingDir(repoPath);
    if (!dir) return notGit("The folder does not exist on the agent.");
    if (isInside(this.lanesRoot, dir)) {
      return notGit(
        "This folder is already a lane. Start new lanes from the main checkout.",
      );
    }
    const top = await this.git(["rev-parse", "--show-toplevel"], dir);
    if (top.code !== 0) {
      return notGit("The folder is not inside a Git repository.");
    }
    const repoRoot = safeRealpath(top.stdout.trim());
    const head = await this.git(
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      repoRoot,
    );
    const currentBranch = head.code === 0 ? head.stdout.trim() : null;
    const refs = await this.git(
      [
        "for-each-ref",
        "--format=%(refname:short)",
        "--sort=-committerdate",
        "--count=200",
        "refs/heads",
        "refs/remotes",
      ],
      repoRoot,
    );
    const branches =
      refs.code === 0
        ? refs.stdout
            .split("\n")
            .map((s) => s.trim())
            .filter((s) => s && !s.endsWith("/HEAD"))
        : [];
    let defaultBase = currentBranch;
    if (!defaultBase) {
      const originHead = await this.git(
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        repoRoot,
      );
      defaultBase =
        originHead.code === 0
          ? originHead.stdout.trim()
          : (branches[0] ?? null);
    }
    return {
      isGitRepo: true,
      repoRoot,
      currentBranch,
      defaultBase,
      branches,
      setup: previewLaneSetup(repoRoot),
    };
  }

  create(input: CreateLaneInput): Promise<LaneRecord> {
    return this.serial(() => this.createUnlocked(input));
  }

  private async createUnlocked(input: CreateLaneInput): Promise<LaneRecord> {
    const info = await this.inspectRepo(input.repoPath);
    if (!info.isGitRepo || !info.repoRoot) {
      throw new LaneError(
        "LANES_NOT_GIT",
        `Lanes need a Git repository: ${info.reason ?? "not a Git repository"}`,
        "Start a normal session, or run `git init` in the folder first.",
      );
    }
    const repoRoot = info.repoRoot;

    let open = this.db.open().length;
    if (open >= this.maxLanes) {
      // Make room from lanes that hold nothing before refusing.
      await this.pruneUnlocked({});
      open = this.db.open().length;
    }
    if (open >= this.maxLanes) {
      this.audit()?.emit("ai.lane.refused", {
        reason: "limit",
        repoRoot,
        open,
        max: this.maxLanes,
      });
      throw new LaneError(
        "LANE_LIMIT_REACHED",
        `This agent already has ${open} open lanes (limit ${this.maxLanes}).`,
        "Finish a lane you no longer need, or raise VIBE_AI_MAX_LANES on the agent.",
        { open, max: this.maxLanes },
      );
    }

    mkdirSync(this.lanesRoot, { recursive: true });
    let free = this.freeBytes(this.lanesRoot);
    if (free !== null && free < this.minFreeBytes) {
      const pruned = await this.pruneUnlocked({});
      if (pruned.finishedStale.length > 0) {
        free = this.freeBytes(this.lanesRoot);
      }
    }
    if (free !== null && free < this.minFreeBytes) {
      this.audit()?.emit("ai.lane.refused", {
        reason: "disk",
        repoRoot,
        freeBytes: free,
      });
      throw new LaneError(
        "LANE_DISK_LOW",
        `Only ${Math.floor(free / (1024 * 1024))} MB free on the agent disk; lanes need ${Math.floor(this.minFreeBytes / (1024 * 1024))} MB.`,
        "Free disk space or finish old lanes, or lower VIBE_AI_LANES_MIN_FREE_MB on the agent.",
        { freeBytes: free, minFreeBytes: this.minFreeBytes },
      );
    }

    const baseRef = (input.baseRef ?? info.defaultBase ?? "HEAD").trim();
    if (!isSafeRefInput(baseRef)) {
      throw new LaneError(
        "LANE_BASE_NOT_FOUND",
        `"${baseRef}" is not a valid base.`,
        "Pick a base branch from the list.",
      );
    }
    const base = await this.git(
      ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`],
      repoRoot,
    );
    if (base.code !== 0) {
      throw new LaneError(
        "LANE_BASE_NOT_FOUND",
        `The base "${baseRef}" does not exist in ${repoRoot}.`,
        "Pick a base branch from the list, or fetch the branch on the agent first.",
      );
    }
    const baseSha = base.stdout.trim();

    const name = (input.name ?? "").trim() || "lane";
    const shortId = randomUUID().slice(0, 8);
    const laneSlug = `${slugify(name)}-${shortId}`;
    const branch = (input.branch ?? "").trim() || `lane/${laneSlug}`;
    if (!isSafeRefInput(branch)) {
      throw new LaneError(
        "LANE_INVALID_BRANCH",
        `"${branch}" is not a valid branch name.`,
        "Use letters, digits, dashes and slashes, for example lane/fix-login.",
      );
    }
    const check = await this.git(
      ["check-ref-format", "--branch", branch],
      repoRoot,
    );
    if (check.code !== 0) {
      throw new LaneError(
        "LANE_INVALID_BRANCH",
        `"${branch}" is not a valid branch name.`,
        "Use letters, digits, dashes and slashes, for example lane/fix-login.",
      );
    }
    const exists = await this.git(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      repoRoot,
    );
    if (exists.code === 0) {
      throw new LaneError(
        "LANE_BRANCH_EXISTS",
        `The branch "${branch}" already exists.`,
        "Choose another branch name, or leave it empty to get a new one.",
      );
    }

    const worktreePath = path.join(
      this.lanesRoot,
      repoSlug(repoRoot),
      laneSlug,
    );
    mkdirSync(path.dirname(worktreePath), { recursive: true });
    await this.gitOk(
      ["worktree", "add", "-b", branch, "--", worktreePath, baseSha],
      repoRoot,
    );

    let rec: LaneRecord;
    try {
      rec = await this.db.create({
        id: randomUUID(),
        name,
        repoRoot,
        worktreePath,
        branch,
        baseRef,
        baseSha,
        sessionId: input.sessionId ?? null,
        vibeId: input.vibeId ?? null,
        createdByUserId: input.createdByUserId ?? null,
      });
    } catch (err) {
      // No record means nobody could find the worktree again: undo it.
      await this.git(
        ["worktree", "remove", "--force", "--", worktreePath],
        repoRoot,
      );
      await this.git(["branch", "-D", "--", branch], repoRoot);
      throw err;
    }
    this.audit()?.emit("ai.lane.created", {
      laneId: rec.id,
      repoRoot,
      branch,
      baseRef,
      worktreePath,
      sessionId: rec.sessionId,
      vibeId: rec.vibeId,
      userId: rec.createdByUserId,
    });
    return this.startSetup(rec, input.allowSetupCommands === true);
  }

  /** Links a lane to the session that runs in it. */
  async attachSession(laneId: string, sessionId: string): Promise<void> {
    await this.db.update(laneId, { sessionId });
  }

  /** Branch, changed files and ahead/behind, read from the worktree. */
  async liveStatus(lane: LaneRecord): Promise<LaneLiveStatus> {
    const empty: LaneLiveStatus = {
      exists: false,
      branch: lane.branch,
      changedFiles: 0,
      changedPaths: [],
      ahead: null,
      behind: null,
      comparedTo: null,
      unpushedCommits: [],
    };
    if (lane.status === "finished" || !existsSync(lane.worktreePath)) {
      return empty;
    }
    const st = await this.git(
      ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
      lane.worktreePath,
    );
    if (st.code !== 0) {
      return { ...empty, exists: true, error: st.stderr.trim() };
    }
    const parsed = parseStatusV2(st.stdout);
    // Links a setup file made are not the lane's work: removing them loses
    // nothing, so they are neither counted nor named.
    const links = setupLinkTargets(lane.setup);
    if (links.size > 0) {
      parsed.changedFiles = parsed.changedFiles.filter(
        (p) => !isUnderAny(p.replace(/\/$/, ""), links),
      );
    }
    let ahead = parsed.ahead;
    let behind = parsed.behind;
    let comparedTo = parsed.upstream;
    if (!parsed.upstream && (lane.baseSha || lane.baseRef)) {
      // No upstream yet: measure against the base the lane started from
      // (its current position when it still resolves, else the start sha).
      const target = await this.resolveBase(lane);
      if (target) {
        const counts = await this.git(
          ["rev-list", "--left-right", "--count", `${target.sha}...HEAD`],
          lane.worktreePath,
        );
        const m = /^(\d+)\s+(\d+)/.exec(counts.stdout.trim());
        if (counts.code === 0 && m) {
          behind = Number(m[1] ?? 0);
          ahead = Number(m[2] ?? 0);
          comparedTo = target.label;
        }
      }
    }
    const unpushed = await this.git(
      [
        "log",
        "--format=%h %s",
        `--max-count=${MAX_LISTED}`,
        "HEAD",
        "--not",
        "--remotes",
        // Commits another local branch also holds are not this lane's own.
        `--exclude=${lane.branch}`,
        "--branches",
        ...(lane.baseSha ? [lane.baseSha] : []),
      ],
      lane.worktreePath,
    );
    return {
      exists: true,
      branch: parsed.branch ?? lane.branch,
      changedFiles: parsed.changedFiles.length,
      changedPaths: parsed.changedFiles.slice(0, MAX_LISTED),
      ahead,
      behind,
      comparedTo,
      unpushedCommits:
        unpushed.code === 0
          ? unpushed.stdout
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
    };
  }

  private async resolveBase(
    lane: LaneRecord,
  ): Promise<{ sha: string; label: string } | null> {
    if (lane.baseRef && isSafeRefInput(lane.baseRef)) {
      const r = await this.git(
        ["rev-parse", "--verify", "--quiet", `${lane.baseRef}^{commit}`],
        lane.worktreePath,
      );
      if (r.code === 0) return { sha: r.stdout.trim(), label: lane.baseRef };
    }
    return lane.baseSha
      ? { sha: lane.baseSha, label: lane.baseSha.slice(0, 12) }
      : null;
  }

  async view(lane: LaneRecord): Promise<LaneView> {
    return { ...lane, live: await this.liveStatus(lane) };
  }

  /** Views for many lanes, four Git calls in flight at a time. */
  async views(lanes: LaneRecord[]): Promise<LaneView[]> {
    const out: LaneView[] = [];
    for (let i = 0; i < lanes.length; i += 4) {
      out.push(
        ...(await Promise.all(lanes.slice(i, i + 4).map((l) => this.view(l)))),
      );
    }
    return out;
  }

  finish(
    laneId: string,
    input: FinishLaneInput = {},
  ): Promise<FinishLaneResult> {
    return this.serial(() => this.finishUnlocked(laneId, input));
  }

  private async finishUnlocked(
    laneId: string,
    input: FinishLaneInput,
  ): Promise<FinishLaneResult> {
    const lane = this.db.getById(laneId);
    if (!lane || lane.status === "finished") {
      throw new LaneError(
        "LANE_NOT_FOUND",
        "This lane does not exist or is already finished.",
        "Refresh the session list.",
      );
    }
    if (input.sessionBusy) {
      throw new LaneError(
        "LANE_BUSY",
        "The AI session in this lane is still working.",
        "Wait for it to finish or stop it, then finish the lane.",
      );
    }
    if (this.runningSetups.has(lane.id)) {
      throw new LaneError(
        "LANE_BUSY",
        "The lane's setup commands are still running.",
        "Wait for the setup to end (see the lane's setup state), then finish the lane.",
      );
    }

    let discardedFiles: string[] = [];
    let unpushedCommits: string[] = [];
    if (existsSync(lane.worktreePath)) {
      const live = await this.liveStatus(lane);
      if (live.error) {
        throw new LaneError(
          "LANE_GIT_FAILED",
          `Could not read the lane's state: ${live.error}`,
          "Check the lane folder on the agent machine, then try again.",
        );
      }
      discardedFiles = live.changedPaths;
      unpushedCommits = live.unpushedCommits;
      if (discardedFiles.length > 0 || unpushedCommits.length > 0) {
        const code = lossConfirmationCode(
          lane.id,
          discardedFiles,
          unpushedCommits,
        );
        if (input.confirm !== code) {
          throw new LaneError(
            "LANE_HAS_UNSAVED_WORK",
            buildLossMessage(lane.branch, discardedFiles, unpushedCommits),
            "Commit or push the work first, or finish again with the confirmation code to discard the uncommitted files.",
            {
              uncommittedFiles: discardedFiles,
              unpushedCommits,
              confirm: code,
              branch: lane.branch,
            },
          );
        }
      }
      this.dropSetupLinks(lane);
      await this.gitOk(
        [
          "worktree",
          "remove",
          ...(discardedFiles.length > 0 ? ["--force"] : []),
          "--",
          lane.worktreePath,
        ],
        lane.repoRoot,
      );
    }
    if (existsSync(lane.repoRoot)) {
      await this.git(["worktree", "prune"], lane.repoRoot);
    }
    const now = new Date().toISOString();
    const updated =
      (await this.db.update(lane.id, {
        status: "finished",
        finishedAt: now,
      })) ?? lane;
    this.audit()?.emit("ai.lane.finished", {
      laneId: lane.id,
      repoRoot: lane.repoRoot,
      branch: lane.branch,
      sessionId: lane.sessionId,
      vibeId: lane.vibeId,
      discardedFiles: discardedFiles.length,
      unpushedCommits: unpushedCommits.length,
      confirmed: discardedFiles.length > 0 || unpushedCommits.length > 0,
    });
    return {
      lane: updated,
      keptBranch: lane.branch,
      discardedFiles,
      unpushedCommitsKeptOnBranch: unpushedCommits,
    };
  }

  /**
   * After an agent restart: mark lanes whose folder is gone as missing and
   * register worktrees under the lanes folder that have no record.
   */
  async recover(): Promise<{ missing: string[]; recovered: string[] }> {
    return this.serial(async () => {
      const missing: string[] = [];
      const recovered: string[] = [];
      const known = new Set<string>();
      for (const lane of this.db.open()) {
        known.add(normalise(lane.worktreePath));
        if (
          lane.setup?.status === "running" &&
          !this.runningSetups.has(lane.id)
        ) {
          await this.db.update(lane.id, {
            setup: interruptedSetup(lane.setup, this.now()),
          });
        }
        if (lane.status === "active" && !existsSync(lane.worktreePath)) {
          await this.markMissing(lane);
          missing.push(lane.id);
        } else if (lane.status === "missing" && existsSync(lane.worktreePath)) {
          await this.db.update(lane.id, {
            status: "active",
            missingSince: null,
          });
        }
      }
      if (!existsSync(this.lanesRoot)) return { missing, recovered };
      for (const repoDir of safeReaddir(this.lanesRoot)) {
        const repoPath = path.join(this.lanesRoot, repoDir);
        for (const laneDir of safeReaddir(repoPath)) {
          const wt = path.join(repoPath, laneDir);
          if (known.has(normalise(wt))) continue;
          const rec = await this.adoptOrphan(wt, laneDir);
          if (rec) recovered.push(rec.id);
        }
      }
      return { missing, recovered };
    });
  }

  private async adoptOrphan(
    wt: string,
    laneDir: string,
  ): Promise<LaneRecord | null> {
    const top = await this.git(["rev-parse", "--show-toplevel"], wt);
    if (
      top.code !== 0 ||
      normalise(safeRealpath(top.stdout.trim())) !== normalise(safeRealpath(wt))
    ) {
      return null;
    }
    const common = await this.git(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      wt,
    );
    if (common.code !== 0) return null;
    const repoRoot = path.dirname(common.stdout.trim());
    const head = await this.git(
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      wt,
    );
    const branch = head.code === 0 ? head.stdout.trim() : "HEAD";
    const rec = await this.db.create({
      id: randomUUID(),
      name: laneDir,
      repoRoot,
      worktreePath: wt,
      branch,
      baseRef: null,
      baseSha: null,
      sessionId: null,
      vibeId: null,
      createdByUserId: null,
      recovered: true,
    });
    this.audit()?.emit("ai.lane.recovered", {
      laneId: rec.id,
      repoRoot,
      branch,
      worktreePath: wt,
    });
    return rec;
  }

  // ── Setup (.vibe-worktree-setup) ────────────────────────────────────

  /**
   * Applies the repository's setup file to a new lane: links and copies
   * now, commands in the background. Never throws: a failed step is
   * recorded on the lane and the lane stays usable.
   */
  private async startSetup(
    rec: LaneRecord,
    allowCommands: boolean,
  ): Promise<LaneRecord> {
    let parsed: ReturnType<typeof readLaneSetup>;
    try {
      parsed = readLaneSetup(rec.repoRoot);
    } catch {
      parsed = null;
    }
    if (!parsed) return rec;
    const steps: LaneSetupStepResult[] = parsed.steps.map((step) => {
      if (step.kind !== "run") {
        return applyFileStep(step, rec.repoRoot, rec.worktreePath);
      }
      return allowCommands
        ? {
            line: step.line,
            kind: step.kind,
            target: step.target,
            status: "pending",
          }
        : {
            line: step.line,
            kind: step.kind,
            target: step.target,
            status: "skipped",
            message:
              "Commands from .vibe-worktree-setup run only when the agent allows commands from this caller. Set VIBE_ALLOW_LANE_SETUP_COMMANDS=1 on the agent, then use Run setup again.",
          };
    });
    const pending = parsed.steps.filter(
      (_, i) => steps[i]?.status === "pending",
    );
    const state: LaneSetupState = {
      file: parsed.file,
      status:
        pending.length > 0 ? "running" : finalStatus(steps, parsed.errors),
      steps,
      commandsAllowed: allowCommands,
      errors: parsed.errors,
      startedAt: this.now().toISOString(),
      finishedAt: pending.length > 0 ? null : this.now().toISOString(),
    };
    const saved = (await this.db.update(rec.id, { setup: state })) ?? rec;
    if (pending.length === 0) {
      this.emitSetup(saved, state);
      return saved;
    }
    const abort = new AbortController();
    const done = this.runSetupCommands(saved, state, abort.signal)
      .catch(() => undefined)
      .finally(() => this.runningSetups.delete(rec.id));
    this.runningSetups.set(rec.id, { done, abort });
    return saved;
  }

  private async runSetupCommands(
    lane: LaneRecord,
    initial: LaneSetupState,
    signal: AbortSignal,
  ): Promise<void> {
    const steps = initial.steps.map((s) => ({ ...s }));
    const parsed = readLaneSetup(lane.repoRoot);
    const argvByLine = new Map(
      (parsed?.steps ?? [])
        .filter((s) => s.kind === "run" && s.argv)
        .map((s) => [s.line, s.argv ?? []] as const),
    );
    const save = async (status: LaneSetupState["status"]) => {
      const finished = status !== "running";
      const state: LaneSetupState = {
        ...initial,
        status,
        steps: steps.map((s) => ({ ...s })),
        finishedAt: finished ? this.now().toISOString() : null,
      };
      await this.db.update(lane.id, { setup: state });
      if (finished) this.emitSetup(lane, state);
    };
    let failed = false;
    for (const step of steps) {
      if (step.status !== "pending") continue;
      if (failed || signal.aborted) {
        step.status = "skipped";
        step.message = signal.aborted
          ? "The agent stopped before this command ran."
          : "An earlier command failed.";
        continue;
      }
      const argv = argvByLine.get(step.line);
      if (!argv) {
        step.status = "failed";
        step.message =
          "The setup file changed while the lane was set up. Use Run setup again.";
        failed = true;
        continue;
      }
      step.status = "running";
      await save("running");
      const started = Date.now();
      const res = await this.commandRunner(
        argv,
        lane.worktreePath,
        {
          ...process.env,
          VIBE_LANE_PATH: lane.worktreePath,
          VIBE_LANE_BRANCH: lane.branch,
          VIBE_LANE_REPO_ROOT: lane.repoRoot,
        },
        this.setupTimeoutMs,
        signal,
      );
      step.durationMs = Date.now() - started;
      step.output = outputTail(res.output);
      if (res.code === 0) {
        step.status = "ok";
      } else {
        step.status = "failed";
        step.message = res.timedOut
          ? `Stopped after ${Math.round(this.setupTimeoutMs / 1000)} s. Raise VIBE_AI_LANE_SETUP_TIMEOUT_SEC on the agent if it needs longer.`
          : res.code === null
            ? "The command could not start."
            : `Exited with code ${res.code}.`;
        failed = true;
      }
    }
    await save(finalStatus(steps, initial.errors));
  }

  private emitSetup(lane: LaneRecord, state: LaneSetupState): void {
    const count = (status: string) =>
      state.steps.filter((s) => s.status === status).length;
    this.audit()?.emit("ai.lane.setup", {
      laneId: lane.id,
      repoRoot: lane.repoRoot,
      branch: lane.branch,
      status: state.status,
      ok: count("ok"),
      skipped: count("skipped"),
      failed: count("failed"),
      commands: state.steps.filter((s) => s.kind === "run").length,
      commandsAllowed: state.commandsAllowed,
    });
  }

  /** Runs the setup file again on an open lane (targets that exist stay). */
  rerunSetup(laneId: string, allowCommands: boolean): Promise<LaneRecord> {
    return this.serial(async () => {
      const lane = this.db.getById(laneId);
      if (!lane || lane.status !== "active" || !existsSync(lane.worktreePath)) {
        throw new LaneError(
          "LANE_NOT_FOUND",
          "This lane does not exist, is finished or its folder is gone.",
          "Refresh the lane list.",
        );
      }
      if (this.runningSetups.has(lane.id)) {
        throw new LaneError(
          "LANE_BUSY",
          "The lane's setup is already running.",
          "Wait for it to end, then try again.",
        );
      }
      if (!readLaneSetup(lane.repoRoot)) {
        throw new LaneError(
          "LANE_NO_SETUP",
          "The repository has no .vibe-worktree-setup file.",
          "Add a .vibe-worktree-setup file at the repository root (see the lanes docs), then run setup again.",
        );
      }
      return this.startSetup(lane, allowCommands);
    });
  }

  /** Resolves when the lane's setup commands have ended (tests, shutdown). */
  async waitForSetup(laneId: string): Promise<void> {
    await this.runningSetups.get(laneId)?.done;
  }

  /** Stops every running setup command (agent shutdown). */
  async stopSetups(): Promise<void> {
    const running = [...this.runningSetups.values()];
    for (const r of running) r.abort.abort();
    await Promise.all(running.map((r) => r.done));
  }

  /** Removes the links a setup made; refuses if one cannot be removed. */
  private dropSetupLinks(lane: LaneRecord): void {
    removeSetupLinks(lane.worktreePath, lane.setup);
    for (const target of setupLinkTargets(lane.setup)) {
      const p = path.join(lane.worktreePath, ...target.split("/"));
      if (isSymlink(p)) {
        throw new LaneError(
          "LANE_GIT_FAILED",
          `The link "${target}" made by the lane setup could not be removed.`,
          `Remove the link ${p} on the agent machine (only the link, not what it points to), then finish the lane again.`,
        );
      }
    }
  }

  // ── Diff ────────────────────────────────────────────────────────────

  /**
   * The lane's changes against the point it left its base: commits on the
   * lane, staged and unstaged edits, and files Git does not track yet.
   */
  async diff(
    laneId: string,
    opts: { maxBytes?: number } = {},
  ): Promise<LaneDiff> {
    const lane = this.db.getById(laneId);
    if (!lane || lane.status === "finished") {
      throw new LaneError(
        "LANE_NOT_FOUND",
        "This lane does not exist or is already finished.",
        "Refresh the lane list.",
      );
    }
    if (!existsSync(lane.worktreePath)) {
      throw new LaneError(
        "LANE_NOT_FOUND",
        "The lane's folder is gone, so there is nothing to compare.",
        "Finish the lane to close it; its branch is kept.",
      );
    }
    const maxBytes = Math.min(
      Math.max(opts.maxBytes ?? DEFAULT_DIFF_BYTES, 1024),
      MAX_DIFF_BYTES,
    );
    const wt = lane.worktreePath;
    const target = await this.resolveBase(lane);
    let fromSha: string | null = null;
    if (target) {
      const mb = await this.git(["merge-base", "HEAD", target.sha], wt);
      fromSha = mb.code === 0 ? mb.stdout.trim() : target.sha;
    }
    const from = fromSha ?? "HEAD";
    const common = [
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
    ];
    const [numstat, patch, others] = await Promise.all([
      this.git(["diff", ...common, "--numstat", from, "--"], wt),
      this.git(["diff", ...common, from, "--"], wt),
      this.git(["ls-files", "--others", "--exclude-standard", "-z"], wt),
    ]);
    if (numstat.code !== 0 || patch.code !== 0) {
      throw new LaneError(
        "LANE_GIT_FAILED",
        `git diff failed: ${(numstat.stderr || patch.stderr).trim()}`,
        "Check the lane folder on the agent machine (run `git status` there), then try again.",
      );
    }
    const files: LaneDiffFile[] = parseNumstat(numstat.stdout);
    const links = setupLinkTargets(lane.setup);
    const untracked = others.stdout
      .split("\0")
      .filter((p) => p && !isUnderAny(p, links));
    const parts: string[] = [patch.stdout];
    for (const file of untracked.slice(0, MAX_UNTRACKED_IN_DIFF)) {
      const res = await this.git(
        [
          "diff",
          "--no-index",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--",
          "/dev/null",
          file,
        ],
        wt,
      );
      // `--no-index` exits 1 when the files differ, which they always do.
      const text = res.code === 0 || res.code === 1 ? res.stdout : "";
      const binary = /^Binary files /m.test(text);
      files.push({
        path: file,
        additions: binary ? null : countLines(text, "+"),
        deletions: binary ? null : 0,
        binary,
        untracked: true,
      });
      parts.push(text);
    }
    for (const file of untracked.slice(MAX_UNTRACKED_IN_DIFF)) {
      files.push({
        path: file,
        additions: null,
        deletions: null,
        binary: false,
        untracked: true,
      });
    }
    const full = parts.filter(Boolean).join("");
    const truncated =
      Buffer.byteLength(full, "utf8") > maxBytes ||
      untracked.length > MAX_UNTRACKED_IN_DIFF;
    return {
      laneId: lane.id,
      branch: lane.branch,
      comparedTo: target?.label ?? null,
      fromSha,
      files,
      patch: cutAtLine(full, maxBytes),
      truncated,
      generatedAt: this.now().toISOString(),
    };
  }

  // ── Pruning ─────────────────────────────────────────────────────────

  /**
   * Closes lanes whose folder is gone, finishes idle lanes that hold no
   * work and drops old finished records. Never removes a lane with
   * uncommitted files or commits that exist nowhere else.
   */
  prune(opts: PruneOptions = {}): Promise<PruneResult> {
    return this.serial(() => this.pruneUnlocked(opts));
  }

  private async pruneUnlocked(opts: PruneOptions): Promise<PruneResult> {
    const dryRun = opts.dryRun === true;
    const now = this.now().getTime();
    const result: PruneResult = {
      dryRun,
      finishedStale: [],
      markedMissing: [],
      closedMissing: [],
      removedRecords: 0,
      kept: [],
      staleDays: this.staleDays,
      historyDays: this.historyDays,
    };
    for (const lane of this.db.open()) {
      const present = existsSync(lane.worktreePath);
      if (lane.status === "missing" && present) {
        // Its disk came back; its idle time is judged on the next run.
        if (!dryRun) {
          await this.db.update(lane.id, {
            status: "active",
            missingSince: null,
          });
        }
        continue;
      }
      if (!present) {
        // First time the folder is seen gone: mark it and give a folder on
        // a removable or network disk a day to come back.
        if (lane.status !== "missing") {
          result.markedMissing.push(lane.id);
          if (!dryRun) await this.markMissing(lane);
          continue;
        }
        const since = Date.parse(lane.missingSince ?? lane.updatedAt);
        if (Number.isFinite(since) && now - since < DAY_MS) continue;
        result.closedMissing.push(lane.id);
        if (!dryRun) await this.closePruned(lane, "missing");
        continue;
      }
      if (this.staleDays === 0) continue;
      const idleSince = await this.lastActivity(lane);
      if (now - idleSince < this.staleDays * DAY_MS) continue;
      const reason = await this.keepReason(lane);
      if (reason) {
        result.kept.push({ id: lane.id, branch: lane.branch, reason });
        continue;
      }
      result.finishedStale.push(lane.id);
      if (!dryRun) {
        try {
          this.dropSetupLinks(lane);
          await this.gitOk(
            ["worktree", "remove", "--", lane.worktreePath],
            lane.repoRoot,
          );
        } catch (err) {
          result.finishedStale.pop();
          result.kept.push({
            id: lane.id,
            branch: lane.branch,
            reason: `Could not remove the folder: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        await this.closePruned(lane, "stale");
      }
    }
    if (this.historyDays > 0) {
      for (const lane of this.db.all()) {
        if (lane.status !== "finished" || !lane.finishedAt) continue;
        if (now - Date.parse(lane.finishedAt) < this.historyDays * DAY_MS) {
          continue;
        }
        result.removedRecords++;
        if (!dryRun) await this.db.remove(lane.id);
      }
    }
    if (
      !dryRun &&
      (result.finishedStale.length > 0 ||
        result.closedMissing.length > 0 ||
        result.removedRecords > 0)
    ) {
      this.audit()?.emit("ai.lane.pruned", {
        finishedStale: result.finishedStale,
        closedMissing: result.closedMissing,
        removedRecords: result.removedRecords,
        kept: result.kept.length,
        staleDays: this.staleDays,
      });
    }
    return result;
  }

  /**
   * Marks a lane whose folder is gone as missing, from now. Git's worktree
   * entry is left alone so the lane works again if its disk comes back;
   * closing the lane a day later prunes it.
   */
  private async markMissing(lane: LaneRecord): Promise<void> {
    await this.db.update(lane.id, {
      status: "missing",
      missingSince: this.now().toISOString(),
    });
    this.audit()?.emit("ai.lane.missing", {
      laneId: lane.id,
      worktreePath: lane.worktreePath,
    });
  }

  private async closePruned(
    lane: LaneRecord,
    reason: "stale" | "missing",
  ): Promise<void> {
    if (existsSync(lane.repoRoot)) {
      await this.git(["worktree", "prune"], lane.repoRoot);
    }
    await this.db.update(lane.id, {
      status: "finished",
      finishedAt: this.now().toISOString(),
      prunedReason: reason,
    });
  }

  /** Newest of: lane record change, its session's activity, its last commit. */
  private async lastActivity(lane: LaneRecord): Promise<number> {
    const times = [Date.parse(lane.createdAt), Date.parse(lane.updatedAt)];
    if (lane.sessionId) {
      const at = this.sessionActivity(lane.sessionId);
      if (at) times.push(Date.parse(at));
    }
    const head = await this.git(
      ["log", "-1", "--format=%cI", "HEAD"],
      lane.worktreePath,
    );
    if (head.code === 0 && head.stdout.trim()) {
      times.push(Date.parse(head.stdout.trim()));
    }
    return Math.max(...times.filter((t) => Number.isFinite(t)));
  }

  /** Why an idle lane must stay, or null when finishing it loses nothing. */
  private async keepReason(lane: LaneRecord): Promise<string | null> {
    if (lane.sessionId && this.sessionBusy(lane.sessionId)) {
      return "Its AI session is working.";
    }
    if (this.runningSetups.has(lane.id)) return "Its setup is running.";
    const live = await this.liveStatus(lane);
    if (live.error) return `Git could not read it: ${live.error}`;
    if (live.changedFiles > 0) {
      return `${live.changedFiles} uncommitted file${live.changedFiles === 1 ? "" : "s"}.`;
    }
    if (live.unpushedCommits.length > 0) {
      return `${live.unpushedCommits.length} commit${live.unpushedCommits.length === 1 ? "" : "s"} on no remote.`;
    }
    return null;
  }

  private resolveExistingDir(p: string): string | null {
    if (typeof p !== "string" || !p.trim() || !path.isAbsolute(p.trim())) {
      return null;
    }
    try {
      const real = realpathSync(p.trim());
      return statSync(real).isDirectory() ? real : null;
    } catch {
      return null;
    }
  }
}

/** Whether `p` is one of `roots` or inside one (`/` separated paths). */
function isUnderAny(p: string, roots: Set<string>): boolean {
  for (const root of roots) {
    if (p === root || p.startsWith(`${root}/`)) return true;
  }
  return false;
}

function finalStatus(
  steps: LaneSetupStepResult[],
  errors: Array<{ line: number; message: string }>,
): LaneSetupState["status"] {
  return errors.length > 0 || steps.some((s) => s.status === "failed")
    ? "failed"
    : "done";
}

/** A setup the agent stopped in the middle of, as recorded after restart. */
function interruptedSetup(state: LaneSetupState, now: Date): LaneSetupState {
  return {
    ...state,
    status: "failed",
    finishedAt: now.toISOString(),
    steps: state.steps.map((s) =>
      s.status === "running" || s.status === "pending"
        ? {
            ...s,
            status: "failed",
            message: "Stopped by an agent restart. Use Run setup again.",
          }
        : s,
    ),
  };
}

/** Parses `git diff --numstat` (without -z; renames are off). */
export function parseNumstat(output: string): LaneDiffFile[] {
  const files: LaneDiffFile[] = [];
  for (const line of output.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    const binary = m[1] === "-" && m[2] === "-";
    files.push({
      path: unquoteGitPath(m[3] ?? ""),
      additions: binary ? null : Number(m[1]),
      deletions: binary ? null : Number(m[2]),
      binary,
      untracked: false,
    });
  }
  return files;
}

/** Undoes Git's C-style quoting of unusual paths ("a\tb", octal bytes). */
export function unquoteGitPath(p: string): string {
  if (!(p.startsWith('"') && p.endsWith('"') && p.length >= 2)) return p;
  const body = p.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    n: 10,
    t: 9,
    r: 13,
    '"': 34,
    "\\": 92,
    a: 7,
    b: 8,
    f: 12,
    v: 11,
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Lines that start with `marker` but are not a file header (`+++`). */
function countLines(text: string, marker: "+" | "-"): number {
  let n = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith(marker) && !line.startsWith(marker.repeat(3))) n++;
  }
  return n;
}

/** At most `maxBytes` of UTF-8, cut at the last whole line. */
function cutAtLine(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const head = buf.subarray(0, maxBytes).toString("utf8");
  const nl = head.lastIndexOf("\n");
  return nl > 0 ? head.slice(0, nl + 1) : head;
}

function buildLossMessage(
  branch: string,
  files: string[],
  commits: string[],
): string {
  const parts: string[] = [];
  if (files.length > 0) {
    parts.push(
      `${files.length} uncommitted file${files.length === 1 ? "" : "s"} would be deleted (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", ..." : ""})`,
    );
  }
  if (commits.length > 0) {
    parts.push(
      `${commits.length} commit${commits.length === 1 ? " is" : "s are"} on no remote and will stay only on the local branch ${branch}`,
    );
  }
  return `Finishing this lane would lose work: ${parts.join("; ")}.`;
}

function normalise(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function defaultFreeBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Session config keys a lane owns. A client can neither set them nor move
 * a lane session's working directory somewhere else.
 */
export const LANE_OWNED_SESSION_CONFIG_KEYS = ["lane"] as const;

/** Drops lane-owned keys from a client config; keeps a lane's folder fixed. */
export function protectLaneConfig(
  incoming: Record<string, unknown>,
  stored?: Record<string, unknown>,
): Record<string, unknown> {
  const copy = { ...incoming };
  for (const key of LANE_OWNED_SESSION_CONFIG_KEYS) delete copy[key];
  const storedLane = stored?.["lane"];
  if (storedLane && typeof storedLane === "object") {
    copy["lane"] = storedLane;
    if (typeof stored?.["workingDirectory"] === "string") {
      copy["workingDirectory"] = stored["workingDirectory"];
    }
  }
  return copy;
}

export type { LaneRecord };
