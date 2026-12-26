/**
 * Session git tracker (BOFF-23756).
 *
 * Records which repository and branch an AI session works on. It reads the
 * session's working folder with read-only git commands (no shell, and with
 * the repository's fsmonitor setting switched off so a folder's own config
 * cannot start a program) when the session produces output, at most once a
 * minute per session. Coding agents often create or switch branches while
 * they run, so every branch seen is kept, not only the first one.
 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import type {
  SessionGitDatabase,
  SessionGitObservation,
  SessionGitRecord,
} from "../db/session-git.js";
import type { SessionDatabase } from "../db/sessions.js";
import { runGit, type GitRunner } from "./lanes.js";

/** Minimum time between two reads of the same session's folder. */
export const SESSION_GIT_THROTTLE_MS = 60_000;

const SAFE_GIT = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "--no-optional-locks",
];

/** Remove user, password, query and fragment from a git address. */
export function stripRemoteCredentials(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
  // scp-like "git@host:owner/repo.git" carries no secret.
  if (!scheme) return value;
  try {
    const url = new URL(value);
    if (scheme === "http" || scheme === "https") url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // An address that cannot be parsed might hold a credential; drop it.
    return null;
  }
}

/** Read the repository root, branch, commit and remote of a folder. */
export async function readSessionGit(
  folder: string,
  run: GitRunner = runGit,
): Promise<SessionGitObservation | null> {
  if (!isAbsolute(folder) || !existsSync(folder)) return null;
  try {
    if (!statSync(folder).isDirectory()) return null;
  } catch {
    return null;
  }
  const git = (...args: string[]) => run([...SAFE_GIT, ...args], folder);
  const top = await git("rev-parse", "--show-toplevel");
  if (top.code !== 0) return null;
  const repoRoot = top.stdout.trim();
  if (!repoRoot) return null;
  const [branchRes, headRes, remoteRes] = await Promise.all([
    git("symbolic-ref", "--quiet", "--short", "HEAD"),
    git("rev-parse", "--verify", "--quiet", "HEAD"),
    git("remote", "get-url", "origin"),
  ]);
  let remote: string | null = null;
  if (remoteRes.code === 0) {
    remote = stripRemoteCredentials(remoteRes.stdout);
  } else {
    const list = await git("remote");
    const first = list.code === 0 ? list.stdout.split("\n")[0]?.trim() : "";
    if (first) {
      const url = await git("remote", "get-url", first);
      if (url.code === 0) remote = stripRemoteCredentials(url.stdout);
    }
  }
  return {
    repoRoot,
    remote,
    branch: branchRes.code === 0 ? branchRes.stdout.trim() || null : null,
    headSha: headRes.code === 0 ? headRes.stdout.trim() || null : null,
  };
}

export interface SessionGitTrackerOptions {
  sessionDb: SessionDatabase;
  gitDb: SessionGitDatabase;
  run?: GitRunner;
  now?: () => number;
  throttleMs?: number;
}

export class SessionGitTracker {
  private readonly lastRead = new Map<string, number>();
  private readonly inFlight = new Map<
    string,
    Promise<SessionGitRecord | null>
  >();
  private readonly run: GitRunner;
  private readonly now: () => number;
  private readonly throttleMs: number;

  constructor(private readonly opts: SessionGitTrackerOptions) {
    this.run = opts.run ?? runGit;
    this.now = opts.now ?? Date.now;
    this.throttleMs = opts.throttleMs ?? SESSION_GIT_THROTTLE_MS;
  }

  /**
   * Note activity in a session. Reads its folder unless it was read less
   * than the throttle interval ago. Never throws.
   */
  observe(sessionId: string): void {
    const last = this.lastRead.get(sessionId);
    if (last !== undefined && this.now() - last < this.throttleMs) return;
    void this.refresh(sessionId).catch(() => undefined);
  }

  /** Read the session's folder now and store what was found. */
  refresh(sessionId: string): Promise<SessionGitRecord | null> {
    const pending = this.inFlight.get(sessionId);
    if (pending) return pending;
    this.lastRead.set(sessionId, this.now());
    const job = this.readAndStore(sessionId).finally(() => {
      this.inFlight.delete(sessionId);
    });
    this.inFlight.set(sessionId, job);
    return job;
  }

  /** Forget a deleted session. */
  forget(sessionId: string): void {
    this.lastRead.delete(sessionId);
    this.opts.gitDb.remove(sessionId);
  }

  private async readAndStore(
    sessionId: string,
  ): Promise<SessionGitRecord | null> {
    const session = this.opts.sessionDb.getById(sessionId);
    if (!session) return null;
    const folder = session.config["workingDirectory"];
    if (typeof folder !== "string" || !folder) return null;
    const obs = await readSessionGit(folder, this.run);
    if (!obs) return null;
    // A lane's branch is known for certain; record it even when the
    // worktree's HEAD has moved since.
    const lane = session.config["lane"];
    const laneBranch =
      lane && typeof lane === "object"
        ? Reflect.get(lane, "branch")
        : undefined;
    if (typeof laneBranch === "string" && laneBranch && !obs.branch) {
      obs.branch = laneBranch;
    }
    return this.opts.gitDb.record(sessionId, obs);
  }
}
