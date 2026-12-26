/**
 * Session git links (BOFF-23756).
 *
 * Which repository and branches an AI session worked on, so the session
 * can be matched to the pull request opened from that branch. Kept in its
 * own table, separate from the session config, because it is written only
 * by the agent: a web client can never set or change it.
 *
 * Stored per session: the repository root, the `origin` address with any
 * credentials removed, the branches seen while the session ran (newest
 * last) and the last commit. No file names, diffs or message text.
 */

import { KVStore } from "./kv-store.js";
import type { KVLogger } from "./kv-store.js";
import type { StorageProvider } from "./storage-provider-types.js";

/** At most this many branches are remembered per session. */
export const MAX_SESSION_BRANCHES = 20;

export interface SessionGitRecord {
  sessionId: string;
  /** Absolute path of the repository's main working tree or worktree. */
  repoRoot: string;
  /** `origin` (or first remote) address without credentials; null if none. */
  remote: string | null;
  /** Branches HEAD pointed at while the session ran, oldest first. */
  branches: string[];
  /** Commit HEAD pointed at the last time the link was refreshed. */
  headSha: string | null;
  updatedAt: string;
}

export interface SessionGitObservation {
  repoRoot: string;
  remote: string | null;
  branch: string | null;
  headSha: string | null;
  /**
   * A branch known for certain from the agent's own records (a lane's
   * branch). It is always kept in the list, even when HEAD has moved away
   * from it or the worktree is gone, and is never dropped by the cap.
   */
  knownBranch?: string | null;
}

const NAMESPACE = "ai:session-git";

export class SessionGitDatabase {
  readonly store: KVStore<SessionGitRecord>;

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore(storage, NAMESPACE, "sessionId", logger);
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  get(sessionId: string): SessionGitRecord | null {
    return this.store.get(sessionId);
  }

  /**
   * Merge one observation into the session's record. A new branch is
   * appended (moved to the end when seen before); the list is capped.
   * Returns the stored record.
   */
  record(sessionId: string, obs: SessionGitObservation): SessionGitRecord {
    const existing = this.store.get(sessionId);
    const sameRepo = existing?.repoRoot === obs.repoRoot;
    const branches = sameRepo ? [...existing.branches] : [];
    const known = obs.knownBranch || null;
    // The known branch is where the session started: first in the list.
    if (known && !branches.includes(known)) branches.unshift(known);
    if (obs.branch) {
      const at = branches.indexOf(obs.branch);
      if (at >= 0) branches.splice(at, 1);
      branches.push(obs.branch);
    }
    while (branches.length > MAX_SESSION_BRANCHES) {
      const oldest = branches.findIndex((b) => b !== known);
      branches.splice(oldest, 1);
    }
    const next: SessionGitRecord = {
      sessionId,
      repoRoot: obs.repoRoot,
      remote: obs.remote ?? (sameRepo ? existing.remote : null),
      branches,
      headSha: obs.headSha ?? (sameRepo ? existing.headSha : null),
      updatedAt: new Date().toISOString(),
    };
    this.store.put(next);
    return next;
  }

  remove(sessionId: string): boolean {
    return this.store.delete(sessionId);
  }
}
