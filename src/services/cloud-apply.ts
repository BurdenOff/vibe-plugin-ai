/**
 * Apply a cloud coding job's patch to a new lane (BOFF-23753).
 *
 * The platform runs a coding agent in a cloud sandbox and keeps the patch it
 * produced, with the commit it started from. "Apply to a lane" brings that
 * patch back to this machine:
 *
 * 1. The repository folder must be a checkout of the same repository the job
 *    cloned (one of its remotes points at the same host and path).
 * 2. The job's base commit must be in the repository. When it is missing it is
 *    fetched from that remote, by commit id, with prompts off.
 * 3. A new lane is created at the base commit (the usual lane limit and disk
 *    floor apply; setup commands never run for it).
 * 4. `git apply --check` runs first, then `git apply`, both reading the patch
 *    from stdin and without a shell. The change is left uncommitted in the
 *    lane: nothing is committed or pushed.
 *
 * Any refusal says why: the patch was truncated, the base is unknown, the
 * patch does not apply (with the files named), the remote does not match, or
 * the lane limit or disk floor was reached. A lane made for a patch that does
 * not apply is removed again with its empty branch, so a refusal leaves
 * nothing behind. Both outcomes are audited as `ai.lane.cloud_applied` and
 * `ai.lane.cloud_refused`.
 */

import type { LaneRecord } from "../db/lanes.js";
import {
  type GitResult,
  LaneError,
  type LaneAuditSink,
  type LaneService,
  type LaneView,
  isSafeRefInput,
  runGit,
} from "./lanes.js";

/** Runs `git <args>` in `cwd` with `input` on stdin, without a shell. */
export type GitInputRunner = (
  args: string[],
  cwd: string,
  input: string,
) => Promise<GitResult>;

export const runGitWithInput: GitInputRunner = async (args, cwd, input) => {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdin: new TextEncoder().encode(input),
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

/** Largest patch accepted (the platform caps job diffs well below this). */
export const MAX_CLOUD_PATCH_BYTES = 4 * 1024 * 1024;

export interface CloudApplyInput {
  jobId: string;
  repoPath: string;
  repoUrl: string;
  baseCommit: string;
  diff: string;
  diffTruncated?: boolean;
  changedFiles?: string[];
  vibeId?: string | null;
  createdByUserId?: string | null;
}

export interface CloudApplyResult {
  lane: LaneView;
  appliedFiles: string[];
  nextStep: string;
}

/**
 * `host/path` of a Git remote, lower-cased, without credentials, port, a
 * trailing `.git` or slash; scp-style `git@host:owner/repo` is understood.
 * Null when it is not a remote URL.
 */
export function normaliseRemote(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(raw);
  let host: string;
  let pathname: string;
  if (scp && !raw.includes("://")) {
    host = scp[1] ?? "";
    pathname = scp[2] ?? "";
  } else {
    try {
      const parsed = new URL(raw);
      if (!parsed.hostname) return null;
      host = parsed.hostname;
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  }
  const cleanPath = pathname
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!host || !cleanPath) return null;
  return `${host.toLowerCase()}/${cleanPath.toLowerCase()}`;
}

/**
 * Remote names and their configured URLs, from
 * `git config --get-regexp ^remote\..*\.url$`. The configured value is
 * compared, not the one `insteadOf` rewrites it to, so a mirror setting does
 * not hide which repository a checkout belongs to.
 */
export function parseRemotes(
  output: string,
): Array<{ name: string; url: string }> {
  const seen = new Set<string>();
  const remotes: Array<{ name: string; url: string }> = [];
  for (const line of output.split("\n")) {
    const m = /^remote\.(.+)\.url\s+(\S+)$/.exec(line.trim());
    if (!m) continue;
    const key = `${m[1]}\0${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    remotes.push({ name: m[1] ?? "", url: m[2] ?? "" });
  }
  return remotes;
}

/**
 * Paths whose submodule pointer (a gitlink, mode 160000) the patch changes. A worktree-only
 * `git apply` cannot record a new gitlink, so such a patch would report success while
 * silently dropping that part; the apply refuses it instead.
 */
export function submodulePathsIn(diff: string): string[] {
  const paths: string[] = [];
  let current: string | null = null;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      current = header[2] ?? null;
      continue;
    }
    if (
      current !== null &&
      (/^(new file|deleted file|old|new) mode 160000\s*$/.test(line) ||
        /^index [0-9a-f]+\.\.[0-9a-f]+ 160000\s*$/.test(line)) &&
      !paths.includes(current)
    ) {
      paths.push(current);
    }
  }
  return paths;
}

/** Files `git apply --check` names in its errors, without duplicates. */
export function conflictFilesFrom(stderr: string): string[] {
  const files = new Set<string>();
  const patterns = [
    /^error: patch failed: (.+?):\d+$/,
    /^error: (.+?): does not exist in index$/,
    /^error: (.+?): No such file or directory$/,
    /^error: (.+?): already exists in working directory$/,
    /^error: (.+?): patch does not apply$/,
    /^error: (.+?): does not match index$/,
  ];
  for (const line of stderr.split("\n")) {
    for (const re of patterns) {
      const m = re.exec(line.trim());
      if (m?.[1]) {
        files.add(m[1]);
        break;
      }
    }
  }
  return [...files].slice(0, 200);
}

export interface CloudApplyOptions {
  lanes: LaneService;
  git?: (args: string[], cwd: string) => Promise<GitResult>;
  gitWithInput?: GitInputRunner;
  audit?: () => LaneAuditSink | undefined;
}

export class CloudApplyService {
  private readonly lanes: LaneService;
  private readonly git: (args: string[], cwd: string) => Promise<GitResult>;
  private readonly gitWithInput: GitInputRunner;
  private readonly audit: () => LaneAuditSink | undefined;

  constructor(opts: CloudApplyOptions) {
    this.lanes = opts.lanes;
    this.git = opts.git ?? runGit;
    this.gitWithInput = opts.gitWithInput ?? runGitWithInput;
    this.audit = opts.audit ?? (() => undefined);
  }

  async apply(input: CloudApplyInput): Promise<CloudApplyResult> {
    try {
      const result = await this.applyUnaudited(input);
      this.audit()?.emit("ai.lane.cloud_applied", {
        jobId: input.jobId,
        laneId: result.lane.id,
        branch: result.lane.branch,
        repoRoot: result.lane.repoRoot,
        baseCommit: input.baseCommit,
        files: result.appliedFiles.length,
        vibeId: input.vibeId ?? null,
        userId: input.createdByUserId ?? null,
      });
      return result;
    } catch (err) {
      if (err instanceof LaneError) {
        this.audit()?.emit("ai.lane.cloud_refused", {
          jobId: input.jobId,
          code: err.code,
          baseCommit: input.baseCommit,
          vibeId: input.vibeId ?? null,
          userId: input.createdByUserId ?? null,
          files: Array.isArray(err.details["files"])
            ? (err.details["files"] as unknown[]).length
            : 0,
        });
      }
      throw err;
    }
  }

  private async applyUnaudited(
    input: CloudApplyInput,
  ): Promise<CloudApplyResult> {
    if (input.diffTruncated) {
      throw new LaneError(
        "LANE_PATCH_TRUNCATED",
        "The patch was cut at the size limit, so it cannot be applied safely.",
        "Run a smaller task, or download the patch to review it.",
      );
    }
    const baseCommit = input.baseCommit.trim().toLowerCase();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseCommit)) {
      throw new LaneError(
        "LANE_BASE_NOT_FOUND",
        "The job did not record a full commit id to start from.",
        "Download the patch and apply it yourself.",
      );
    }
    if (!input.diff.trim()) {
      throw new LaneError(
        "LANE_PATCH_INVALID",
        "The patch is empty.",
        "The job changed no files; there is nothing to apply.",
      );
    }
    if (Buffer.byteLength(input.diff, "utf8") > MAX_CLOUD_PATCH_BYTES) {
      throw new LaneError(
        "LANE_PATCH_TRUNCATED",
        "The patch is larger than this agent accepts.",
        "Download the patch and apply it yourself.",
      );
    }
    const wanted = normaliseRemote(input.repoUrl);
    if (!wanted) {
      throw new LaneError(
        "LANE_PATCH_INVALID",
        "The job's repository address is not a Git remote URL.",
        "Download the patch and apply it yourself.",
      );
    }

    const submodules = submodulePathsIn(input.diff);
    if (submodules.length > 0) {
      throw new LaneError(
        "LANE_PATCH_INVALID",
        `The patch changes the submodule pointer of ${submodules.slice(0, 5).join(", ")}${submodules.length > 5 ? ` and ${submodules.length - 5} more` : ""}, which this agent cannot apply to a lane.`,
        "Download the patch and apply it yourself with `git apply --index`, then update the submodule.",
        { files: submodules },
      );
    }

    const info = await this.lanes.inspectRepo(input.repoPath);
    if (!info.isGitRepo || !info.repoRoot) {
      throw new LaneError(
        "LANES_NOT_GIT",
        `Lanes need a Git repository: ${info.reason ?? "not a Git repository"}`,
        "Pick the folder of the repository's checkout on this machine.",
      );
    }
    const repoRoot = info.repoRoot;

    const remotes = await this.git(
      ["config", "--get-regexp", "^remote\\..*\\.url$"],
      repoRoot,
    );
    const remote = parseRemotes(remotes.stdout).find(
      (r) => normaliseRemote(r.url) === wanted,
    );
    if (!remote || !isSafeRefInput(remote.name)) {
      throw new LaneError(
        "LANE_REMOTE_MISMATCH",
        `No remote of ${repoRoot} points at ${wanted}, the repository the job ran on.`,
        "Pick the folder of a checkout of that repository, or add it as a remote.",
        { repository: wanted },
      );
    }

    if (!(await this.hasCommit(repoRoot, baseCommit))) {
      // Fetch the one commit by id; the remote's own settings decide access.
      await this.git(
        ["fetch", "--no-tags", "--quiet", "--", remote.name, baseCommit],
        repoRoot,
      );
      if (!(await this.hasCommit(repoRoot, baseCommit))) {
        throw new LaneError(
          "LANE_BASE_NOT_FOUND",
          `The commit ${baseCommit.slice(0, 12)} the job started from is not in ${repoRoot} and could not be fetched from ${remote.name}.`,
          `Run \`git fetch ${remote.name}\` on this machine (the branch may have been rewritten), or download the patch and apply it yourself.`,
          { baseCommit },
        );
      }
    }

    const lane = await this.lanes.create({
      repoPath: repoRoot,
      baseRef: baseCommit,
      name: `cloud-${input.jobId.slice(0, 8)}`,
      vibeId: input.vibeId ?? null,
      createdByUserId: input.createdByUserId ?? null,
      allowSetupCommands: false,
    });

    const check = await this.gitWithInput(
      ["apply", "--check", "--intent-to-add", "--whitespace=nowarn", "-"],
      lane.worktreePath,
      input.diff,
    );
    if (check.code !== 0) {
      await this.discard(lane);
      const files = conflictFilesFrom(check.stderr);
      throw new LaneError(
        "LANE_PATCH_CONFLICT",
        files.length > 0
          ? `The patch does not apply to ${baseCommit.slice(0, 12)}: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}.`
          : `The patch does not apply to ${baseCommit.slice(0, 12)}.`,
        "Download the patch and resolve it by hand, or run the job again on the current branch.",
        { files },
      );
    }

    // --intent-to-add records new files in the lane's index (without staging their content),
    // so a file the checkout's ignore rules match still shows in the lane's changes and is
    // protected by the unsaved-work check when the lane is finished.
    const applied = await this.gitWithInput(
      ["apply", "--intent-to-add", "--whitespace=nowarn", "-"],
      lane.worktreePath,
      input.diff,
    );
    if (applied.code !== 0) {
      await this.discard(lane);
      throw new LaneError(
        "LANE_GIT_FAILED",
        `git apply failed: ${applied.stderr.trim() || `exit ${applied.code}`}`,
        "Download the patch and apply it yourself.",
      );
    }

    const view = await this.lanes.view(lane);
    return {
      lane: view,
      appliedFiles: view.live.changedPaths,
      nextStep: `Review the change in lane ${lane.branch}, then commit it there. Nothing was committed or pushed.`,
    };
  }

  private async hasCommit(repoRoot: string, sha: string): Promise<boolean> {
    const res = await this.git(["cat-file", "-e", `${sha}^{commit}`], repoRoot);
    return res.code === 0;
  }

  /** Removes a lane this service just made, and its empty branch. */
  private async discard(lane: LaneRecord): Promise<void> {
    try {
      await this.lanes.finish(lane.id, {});
    } catch (err) {
      if (
        err instanceof LaneError &&
        err.code === "LANE_HAS_UNSAVED_WORK" &&
        typeof err.details["confirm"] === "string"
      ) {
        await this.lanes.finish(lane.id, {
          confirm: err.details["confirm"],
        });
      } else {
        throw err;
      }
    }
    await this.git(["branch", "-D", "--", lane.branch], lane.repoRoot);
  }
}
