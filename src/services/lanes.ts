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
 *   is gone is marked `missing` and Git's worktree list is pruned; a
 *   worktree found under the lanes folder without a record is registered
 *   again as a recovered lane so it can be seen and finished.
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
  | "LANE_GIT_FAILED";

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
  LANE_GIT_FAILED: 500,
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

export class LaneService {
  readonly lanesRoot: string;
  readonly maxLanes: number;
  readonly minFreeBytes: number;
  private readonly db: LaneDatabase;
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

    const open = this.db.open().length;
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
    const free = this.freeBytes(this.lanesRoot);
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

    try {
      const rec = await this.db.create({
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
      return rec;
    } catch (err) {
      // No record means nobody could find the worktree again: undo it.
      await this.git(
        ["worktree", "remove", "--force", "--", worktreePath],
        repoRoot,
      );
      await this.git(["branch", "-D", "--", branch], repoRoot);
      throw err;
    }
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
        if (lane.status === "active" && !existsSync(lane.worktreePath)) {
          await this.db.update(lane.id, { status: "missing" });
          if (existsSync(lane.repoRoot)) {
            await this.git(["worktree", "prune"], lane.repoRoot);
          }
          missing.push(lane.id);
          this.audit()?.emit("ai.lane.missing", {
            laneId: lane.id,
            worktreePath: lane.worktreePath,
          });
        } else if (lane.status === "missing" && existsSync(lane.worktreePath)) {
          await this.db.update(lane.id, { status: "active" });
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
