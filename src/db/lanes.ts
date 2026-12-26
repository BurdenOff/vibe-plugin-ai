/**
 * AI lanes — KV-backed registry of the Git worktrees the agent manages for
 * AI sessions (BOFF-23750).
 *
 * A lane is one branch checked out in its own worktree under the agent's
 * data directory, so two AI sessions in one repository never share a
 * working copy. The registry remembers which repository, branch and base
 * each lane came from and which session runs in it. The working copy itself
 * is the source of truth for files and commits; this record only says where
 * to find it.
 */

import { KVStore, query } from "./kv-store.js";
import type { KVLogger } from "./kv-store.js";
import type { StorageProvider } from "./storage-provider-types.js";
import type { LaneSetupState } from "../services/lane-setup.js";

/**
 * - `active`: the worktree exists and may be used.
 * - `missing`: the record exists but the worktree folder was removed outside
 *   VibeControls (found on agent start).
 * - `finished`: "Finish lane" removed the worktree; the branch was kept.
 */
export type LaneStatus = "active" | "missing" | "finished";

export interface LaneRecord {
  id: string;
  /** Display name, usually the session name. */
  name: string;
  /** Absolute path of the main working tree the lane was created from. */
  repoRoot: string;
  /** Absolute path of the lane's worktree. */
  worktreePath: string;
  /** Branch checked out in the worktree. */
  branch: string;
  /** Ref the branch was created from; null for a recovered orphan. */
  baseRef: string | null;
  /** Commit the base ref pointed at when the lane was created. */
  baseSha: string | null;
  /** AI session running in the lane, if any. */
  sessionId: string | null;
  vibeId: string | null;
  createdByUserId: string | null;
  status: LaneStatus;
  /** True when the lane was found on disk without a record (agent restart). */
  recovered: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /**
   * Result of the repository's `.vibe-worktree-setup` file, when it has
   * one. Absent on lanes created before setup files existed.
   */
  setup?: LaneSetupState | null;
  /** Why the lane was finished by the agent itself ("stale", "missing"). */
  prunedReason?: "stale" | "missing" | null;
  /**
   * When the agent first saw the lane's folder gone. Pruning closes a
   * missing lane only a day after this, so a removable or network disk has
   * time to come back. Absent on lanes marked missing by older builds,
   * which fall back to `updatedAt`.
   */
  missingSince?: string | null;
}

export type CreateLaneRecordInput = Omit<
  LaneRecord,
  | "status"
  | "createdAt"
  | "updatedAt"
  | "finishedAt"
  | "recovered"
  | "setup"
  | "prunedReason"
  | "missingSince"
> & { recovered?: boolean };

const NAMESPACE = "ai:lanes";

export class LaneDatabase {
  readonly store: KVStore<LaneRecord>;

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore(storage, NAMESPACE, "id", logger);
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  /** Durable: a lane on disk must never be left without its record. */
  async create(input: CreateLaneRecordInput): Promise<LaneRecord> {
    const now = new Date().toISOString();
    const rec: LaneRecord = {
      ...input,
      recovered: input.recovered ?? false,
      status: "active",
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    await this.store.putDurable(rec);
    return rec;
  }

  getById(id: string): LaneRecord | null {
    return this.store.get(id);
  }

  all(): LaneRecord[] {
    return this.store.all();
  }

  /** Lanes still holding a worktree (active or missing), oldest first. */
  open(): LaneRecord[] {
    return this.store
      .all()
      .filter((r) => r.status !== "finished")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  list(
    filter?: {
      vibeId?: string;
      repoRoot?: string;
      sessionId?: string;
      includeFinished?: boolean;
    },
    pagination?: { limit?: number; offset?: number },
  ): { items: LaneRecord[]; total: number; hasMore: boolean } {
    return query(this.store.all(), {
      filter: (r) =>
        (filter?.includeFinished || r.status !== "finished") &&
        (!filter?.vibeId || r.vibeId === filter.vibeId) &&
        (!filter?.repoRoot || r.repoRoot === filter.repoRoot) &&
        (!filter?.sessionId || r.sessionId === filter.sessionId),
      sort: (a, b) => b.createdAt.localeCompare(a.createdAt),
      limit: pagination?.limit ?? 100,
      offset: pagination?.offset ?? 0,
    });
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        LaneRecord,
        | "name"
        | "sessionId"
        | "status"
        | "finishedAt"
        | "setup"
        | "prunedReason"
        | "missingSince"
      >
    >,
  ): Promise<LaneRecord | null> {
    const existing = this.store.get(id);
    if (!existing) return null;
    const next: LaneRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await this.store.putDurable(next);
    return next;
  }

  async remove(id: string): Promise<boolean> {
    return this.store.deleteDurable(id);
  }

  close(): void {
    /* KVStore is fire-and-forget; nothing to close. */
  }
}
