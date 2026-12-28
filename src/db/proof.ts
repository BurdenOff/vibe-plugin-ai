/**
 * Proof packs (BOFF-23754): checks the VibeControls agent runs itself on a
 * lane, and the record of what happened.
 *
 * Two tables live in the agent's encrypted storage:
 *
 * - `ai:proof-settings`, keyed by vibe id: the vibe's checks (at most ten,
 *   each a command given as an argument list with its own time limit), how
 *   long packs are kept and whether finishing a lane needs a current pack.
 * - `ai:proof-packs`, keyed by pack id: one run of those checks on one lane,
 *   with the commit, a fingerprint of the working copy, the diff summary and
 *   per check the command, exit code, duration and the redacted end of its
 *   output.
 *
 * Packs are kept on the agent, like the AI sessions they belong to, so they
 * follow the same access rules: whoever may read the agent's AI sessions
 * may read its packs. Each pack carries an expiry date and is deleted after
 * it.
 */

import { KVStore, query } from "./kv-store.js";
import type { KVLogger } from "./kv-store.js";
import type { StorageProvider } from "./storage-provider-types.js";

// ── Limits ────────────────────────────────────────────────────────────

export const PROOF_MAX_CHECKS = 10;
export const PROOF_MIN_TIMEOUT_SEC = 10;
export const PROOF_MAX_TIMEOUT_SEC = 1800;
export const PROOF_DEFAULT_TIMEOUT_SEC = 600;
export const PROOF_MIN_RETENTION_DAYS = 1;
export const PROOF_MAX_RETENTION_DAYS = 365;
export const PROOF_DEFAULT_RETENTION_DAYS = 30;
/** Packs kept per lane; older ones are removed when a new run starts. */
export const PROOF_MAX_PACKS_PER_LANE = 20;

// ── Settings ──────────────────────────────────────────────────────────

export interface ProofCheck {
  id: string;
  /** Short label, for example "Build" or "Unit tests". */
  name: string;
  /** The command line as the user typed it (shown back in the editor). */
  command: string;
  /** The same command split into arguments; run without a shell. */
  argv: string[];
  /** Time limit for this check, in seconds. */
  timeoutSec: number;
}

export interface ProofSettings {
  vibeId: string;
  checks: ProofCheck[];
  retentionDays: number;
  /**
   * When true (the default once checks exist), "Finish lane" asks for a
   * current pack first; the user can still finish and record the checks as
   * skipped.
   */
  requireBeforeFinish: boolean;
  updatedAt: string;
}

// ── Packs ─────────────────────────────────────────────────────────────

/**
 * - `pending`: not started yet.
 * - `running`: running now.
 * - `passed`: exit code 0 within the time limit.
 * - `failed`: any other exit code.
 * - `timed_out`: stopped at the time limit.
 * - `cancelled`: stopped by the user, or by an agent restart.
 * - `skipped`: never run (the run was cancelled before it, or the user
 *   finished the lane without checks).
 * - `error`: could not be started (command not found, folder missing).
 *
 * Only `passed` counts as passed.
 */
export type ProofCheckStatus =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "skipped"
  | "error";

export interface ProofCheckResult {
  checkId: string;
  name: string;
  argv: string[];
  timeoutSec: number;
  status: ProofCheckStatus;
  exitCode: number | null;
  durationMs: number | null;
  /** End of stdout and stderr together, redacted and capped. */
  output: string;
  /** True when the output was cut to its last part. */
  outputTruncated: boolean;
  /** Bytes the command wrote in total. */
  outputBytes: number;
  /** Why the check did not pass, in words a user can act on. */
  message: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * Absolute path of the program the agent started, null when it was not
   * started. Missing on packs written before it was recorded.
   */
  program?: string | null;
  /**
   * True when that program lies inside the lane's own folder, where the
   * coding agent can change it (also in files Git ignores, such as
   * `node_modules`). Only an explicit relative path in the check can lead
   * there: a bare name is looked up on the agent's PATH only.
   */
  programInWorktree?: boolean;
}

/**
 * - `running`: checks are running.
 * - `passed`: every check passed.
 * - `failed`: at least one check did not pass.
 * - `cancelled`: the user stopped the run.
 * - `interrupted`: the agent stopped while the run was going on.
 * - `skipped`: the lane was finished without running the checks.
 */
export type ProofPackStatus =
  "running" | "passed" | "failed" | "cancelled" | "interrupted" | "skipped";

export interface ProofDiffSummary {
  /** What the lane is compared with: its base ref, or the base commit. */
  base: string | null;
  baseSha: string | null;
  filesChanged: number;
  insertions: number;
  deletions: number;
  /** Changed paths (tracked and new), at most 50. */
  files: string[];
  untrackedFiles: number;
}

export interface ProofPack {
  id: string;
  vibeId: string | null;
  laneId: string;
  sessionId: string | null;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  /** Commit checked out when the checks started. */
  headSha: string | null;
  /** Uncommitted changes were present when the checks started. */
  dirty: boolean;
  /** Working copy fingerprint when the checks started. */
  startFingerprint: string | null;
  /** Working copy fingerprint when the checks ended. */
  endFingerprint: string | null;
  /** The checks themselves changed tracked or new files. */
  changedByChecks: boolean;
  diff: ProofDiffSummary | null;
  status: ProofPackStatus;
  trigger: "manual" | "finish_without_checks";
  checks: ProofCheckResult[];
  createdAt: string;
  startedAt: string;
  finishedAt: string | null;
  expiresAt: string;
}

const SETTINGS_NAMESPACE = "ai:proof-settings";
const PACKS_NAMESPACE = "ai:proof-packs";

export class ProofSettingsDatabase {
  readonly store: KVStore<ProofSettings>;

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore(storage, SETTINGS_NAMESPACE, "vibeId", logger);
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  get(vibeId: string): ProofSettings | null {
    return this.store.get(vibeId);
  }

  async save(settings: ProofSettings): Promise<ProofSettings> {
    return this.store.putDurable(settings);
  }
}

export class ProofPackDatabase {
  readonly store: KVStore<ProofPack>;

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore(storage, PACKS_NAMESPACE, "id", logger);
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  get(id: string): ProofPack | null {
    return this.store.get(id);
  }

  /** Fire-and-forget write, for progress while a run is going on. */
  put(pack: ProofPack): ProofPack {
    return this.store.put(pack);
  }

  async putDurable(pack: ProofPack): Promise<ProofPack> {
    return this.store.putDurable(pack);
  }

  list(
    filter: {
      laneId?: string;
      vibeId?: string;
      sessionId?: string;
    },
    pagination?: { limit?: number; offset?: number },
  ): { items: ProofPack[]; total: number; hasMore: boolean } {
    return query(this.store.all(), {
      filter: (p) =>
        (!filter.laneId || p.laneId === filter.laneId) &&
        (!filter.vibeId || p.vibeId === filter.vibeId) &&
        (!filter.sessionId || p.sessionId === filter.sessionId),
      sort: (a, b) => b.createdAt.localeCompare(a.createdAt),
      limit: pagination?.limit ?? 20,
      offset: pagination?.offset ?? 0,
    });
  }

  /** Newest pack of a lane, or null. */
  latestForLane(laneId: string): ProofPack | null {
    return this.list({ laneId }, { limit: 1 }).items[0] ?? null;
  }

  all(): ProofPack[] {
    return this.store.all();
  }

  /** Remove packs whose retention ended. Returns how many were removed. */
  async pruneExpired(now = new Date()): Promise<number> {
    const cutoff = now.toISOString();
    return this.store.deleteWhereDurable(
      (p) => p.status !== "running" && p.expiresAt <= cutoff,
    );
  }

  /** Keep the newest `keep` packs of a lane (running ones always stay). */
  async trimLane(laneId: string, keep: number): Promise<number> {
    const old = this.list({ laneId }, { limit: 10_000 })
      .items.filter((p) => p.status !== "running")
      .slice(keep);
    const ids = new Set(old.map((p) => p.id));
    if (ids.size === 0) return 0;
    return this.store.deleteWhereDurable((p) => ids.has(p.id));
  }
}
