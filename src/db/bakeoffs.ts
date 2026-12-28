/**
 * AI bake-offs — KV-backed record of one prompt run on two or three
 * harnesses side by side, each in its own lane (BOFF-23751).
 *
 * A bake-off ("group") keeps the prompt, the shared base commit, the cost
 * cap and time limit, and per entrant the session and lane it ran in, its
 * outcome and its measured result. The record is additive: it lives in its
 * own namespace of the agent's storage and older plugin builds never read
 * it. Sessions, logs and lanes keep their own records; this one only links
 * them and remembers what was measured and which entrant won.
 */

import { KVStore, query } from "./kv-store.js";
import type { KVLogger } from "./kv-store.js";
import type { StorageProvider } from "./storage-provider-types.js";

/**
 * - `running`: at least one entrant has not ended yet.
 * - `finished`: every entrant ended; no winner picked yet.
 * - `cancelled`: "Cancel all" stopped the group before a winner.
 * - `decided`: a winner was picked; the other lanes were finished.
 */
export type BakeoffStatus = "running" | "finished" | "cancelled" | "decided";

/**
 * - `starting`: the lane and session are being created.
 * - `running`: the prompt is being worked on.
 * - `completed`: the harness answered.
 * - `failed`: the harness or its process failed (reason says why).
 * - `timed_out`: stopped at the time limit.
 * - `stopped_at_cap`: stopped when its estimated cost reached the cap.
 * - `cancelled`: stopped by the user (Cancel all, Stop, or a winner
 *   picked while it still ran).
 * - `interrupted`: the agent restarted while it ran.
 */
export type BakeoffEntrantStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "stopped_at_cap"
  | "cancelled"
  | "interrupted";

/** Result of the vibe's proof checks (BOFF-23754) on the entrant's lane. */
export type BakeoffProofState =
  "not_configured" | "pending" | "running" | "passed" | "failed";

export interface BakeoffProof {
  state: BakeoffProofState;
  packId: string | null;
  /** Short reason, e.g. why the checks could not run. */
  detail: string | null;
}

export interface BakeoffMetrics {
  changedFiles: number;
  additions: number;
  deletions: number;
  /** Files whose line counts Git cannot give (binary). */
  binaryFiles: number;
  inputTokens: number;
  outputTokens: number;
  /** False when the harness logged no token counts: cost is unknown. */
  hasTokens: boolean;
  /** Estimated cost in USD; null when unknown (never shown as zero). */
  costUsd: number | null;
  /** When the metrics were read. */
  measuredAt: string;
}

export interface BakeoffEntrant {
  /** Stable id inside the group: "e1", "e2", "e3". */
  id: string;
  harness: string;
  model: string | null;
  mode: "sdk" | "cli" | null;
  permissionMode: string | null;
  sessionId: string | null;
  laneId: string | null;
  branch: string | null;
  turnId: string | null;
  status: BakeoffEntrantStatus;
  /** Why the entrant ended other than by completing. */
  reason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  /** Estimate shown before the start (median of recent sessions). */
  estimateUsd: number | null;
  estimateSamples: number;
  metrics: BakeoffMetrics | null;
  proof: BakeoffProof;
  /** True once the entrant's lane was finished (worktree removed). */
  laneFinished: boolean;
}

export interface BakeoffRecord {
  id: string;
  name: string;
  prompt: string;
  vibeId: string | null;
  agentId: string | null;
  workspaceId: string | null;
  createdByUserId: string | null;
  repoRoot: string;
  /** Base the user picked (branch name), for display. */
  baseRef: string;
  /** Commit every lane started from. */
  baseSha: string;
  /** Per entrant, in USD. Required; there is no run without a cap. */
  costCapUsd: number;
  /** Per entrant, in minutes. Required; there is no run without a limit. */
  timeLimitMinutes: number;
  status: BakeoffStatus;
  entrants: BakeoffEntrant[];
  winnerEntrantId: string | null;
  winnerPickedAt: string | null;
  winnerPickedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

const NAMESPACE = "ai:bakeoffs";

export class BakeoffDatabase {
  readonly store: KVStore<BakeoffRecord>;

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore(storage, NAMESPACE, "id", logger);
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  getById(id: string): BakeoffRecord | null {
    return this.store.get(id);
  }

  all(): BakeoffRecord[] {
    return this.store.all();
  }

  running(): BakeoffRecord[] {
    return this.store.all().filter((r) => r.status === "running");
  }

  list(
    filter?: { vibeId?: string; status?: BakeoffStatus },
    pagination?: { limit?: number; offset?: number },
  ): { items: BakeoffRecord[]; total: number; hasMore: boolean } {
    return query(this.store.all(), {
      filter: (r) =>
        (!filter?.vibeId || r.vibeId === filter.vibeId) &&
        (!filter?.status || r.status === filter.status),
      sort: (a, b) => b.createdAt.localeCompare(a.createdAt),
      limit: pagination?.limit ?? 50,
      offset: pagination?.offset ?? 0,
    });
  }

  /** Durable: a group whose lanes exist must never be without its record. */
  async save(record: BakeoffRecord): Promise<BakeoffRecord> {
    const next = { ...record, updatedAt: new Date().toISOString() };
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
