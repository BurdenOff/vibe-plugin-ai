/**
 * Prompt Queue — KV-backed priority queue.
 *
 * Priority-based queue for prompt dispatch. Supports immediate,
 * scheduled, and event-triggered execution.
 */

import { EventEmitter } from "node:events";
import { KVStore, query } from "./kv-store.js";
import type { KVLogger } from "./kv-store.js";
import type { StorageProvider } from "./storage-provider-types.js";

// ── Types ───────────────────────────────────────────────────────────────

export type QueueStatus =
  "pending" | "processing" | "completed" | "failed" | "cancelled";

export interface QueueItem {
  id: string;
  dispatchedPromptId: string;
  sessionId: string;
  priority: number;
  scheduledAt: string | null;
  status: QueueStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  /**
   * Set while the item waits for a provider usage limit to reset
   * (BOFF-23759). Records written before this field existed have none.
   */
  limitWait?: QueueLimitWait | null;
  createdAt: string;
  updatedAt: string;
}

/** Why and until when a queue item is parked behind a usage limit. */
export interface QueueLimitWait {
  /** The agent type whose limit was hit (e.g. "claude", "codex"). */
  provider: string;
  /** When the item runs again (ISO time). */
  until: string;
  /** The provider's limit message, shortened. */
  message: string;
  /** How many times this item has hit the limit. */
  waits: number;
}

export interface EnqueueInput {
  dispatchedPromptId: string;
  sessionId: string;
  priority?: number;
  scheduledAt?: string;
  maxAttempts?: number;
}

const NAMESPACE = "ai:queue";

/**
 * Event names emitted by `QueueDatabase`. Consumers (e.g. `QueueProcessor`)
 * listen to `enqueued` so they can drain the queue immediately instead of
 * waiting for the next poll tick.
 */
export type QueueEvent = "enqueued";

export class QueueDatabase {
  readonly store: KVStore<QueueItem>;
  private readonly emitter = new EventEmitter();

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore(storage, NAMESPACE, "id", logger);
    // Avoid the default 10-listener warning if multiple consumers (CLI,
    // tests, processor) attach in the same process lifetime.
    this.emitter.setMaxListeners(50);
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  /** Subscribe to queue events. Returns an unsubscribe function. */
  on(event: QueueEvent, listener: (item: QueueItem) => void): () => void {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  enqueue(input: EnqueueInput): QueueItem {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const rec: QueueItem = {
      id,
      dispatchedPromptId: input.dispatchedPromptId,
      sessionId: input.sessionId,
      priority: input.priority ?? 0,
      scheduledAt: input.scheduledAt ?? null,
      status: "pending",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 3,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.put(rec);
    // Fire-and-forget: listeners are local in-process callbacks, so a
    // synchronous emit is fine. We deliberately do NOT await listeners —
    // enqueue must remain non-blocking from the caller's perspective.
    this.emitter.emit("enqueued", rec);
    return rec;
  }

  getById(id: string): QueueItem | null {
    return this.store.get(id);
  }

  list(
    filter?: { status?: QueueStatus },
    pagination?: { limit?: number; offset?: number },
  ): { items: QueueItem[]; total: number; hasMore: boolean } {
    return query(this.store.all(), {
      filter: (r) => !filter?.status || r.status === filter.status,
      sort: (a, b) =>
        b.priority - a.priority || a.createdAt.localeCompare(b.createdAt),
      limit: pagination?.limit ?? 50,
      offset: pagination?.offset ?? 0,
    });
  }

  /**
   * Get next batch of items ready for processing. `skip` leaves out items
   * that must wait (e.g. their provider's usage limit is used up) before
   * the batch is cut, so they cannot starve the rest of the queue.
   */
  getReady(limit?: number, skip?: (item: QueueItem) => boolean): QueueItem[] {
    const now = new Date().toISOString();
    return this.store
      .all()
      .filter(
        (r) =>
          r.status === "pending" &&
          (r.scheduledAt === null || r.scheduledAt <= now) &&
          r.attempts < r.maxAttempts &&
          !skip?.(r),
      )
      .sort(
        (a, b) =>
          b.priority - a.priority || a.createdAt.localeCompare(b.createdAt),
      )
      .slice(0, limit ?? 5);
  }

  markProcessing(id: string): boolean {
    const existing = this.store.get(id);
    if (!existing || existing.status !== "pending") return false;
    this.store.put({
      ...existing,
      status: "processing",
      attempts: existing.attempts + 1,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  markCompleted(id: string): boolean {
    const existing = this.store.get(id);
    if (!existing) return false;
    this.store.put({
      ...existing,
      status: "completed",
      limitWait: null,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  markFailed(id: string, error: string): boolean {
    const existing = this.store.get(id);
    if (!existing) return false;
    const newStatus: QueueStatus =
      existing.attempts >= existing.maxAttempts ? "failed" : "pending";
    this.store.put({
      ...existing,
      status: newStatus,
      lastError: error,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  /**
   * Park a processing item behind a provider usage limit: it goes back to
   * pending, scheduled for `until`, and the attempt it just used is given
   * back, because a limit is not a failure of the prompt.
   */
  parkForLimit(
    id: string,
    wait: Omit<QueueLimitWait, "waits">,
  ): QueueItem | null {
    const existing = this.store.get(id);
    if (!existing || existing.status !== "processing") return null;
    const rec: QueueItem = {
      ...existing,
      status: "pending",
      attempts: Math.max(0, existing.attempts - 1),
      scheduledAt: wait.until,
      lastError: wait.message,
      limitWait: { ...wait, waits: (existing.limitWait?.waits ?? 0) + 1 },
      updatedAt: new Date().toISOString(),
    };
    this.store.put(rec);
    return rec;
  }

  /**
   * Run now the pending items parked behind `provider`'s usage limit (a
   * person chose to resume early). Returns how many were released.
   */
  releaseLimitWaits(provider: string): number {
    let released = 0;
    for (const item of this.store.all()) {
      if (item.status !== "pending" || item.limitWait?.provider !== provider) {
        continue;
      }
      const rec: QueueItem = {
        ...item,
        scheduledAt: null,
        updatedAt: new Date().toISOString(),
      };
      this.store.put(rec);
      this.emitter.emit("enqueued", rec);
      released += 1;
    }
    return released;
  }

  /** Fail an item outright, whatever attempts it has left. */
  failNow(id: string, error: string): boolean {
    const existing = this.store.get(id);
    if (!existing) return false;
    this.store.put({
      ...existing,
      status: "failed",
      lastError: error,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  cancel(id: string): boolean {
    const existing = this.store.get(id);
    if (
      !existing ||
      (existing.status !== "pending" && existing.status !== "processing")
    ) {
      return false;
    }
    this.store.put({
      ...existing,
      status: "cancelled",
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  /**
   * Put a failed or cancelled item back in the queue with a fresh attempt
   * budget. `scheduledAt` replaces the original time; `null` runs it as
   * soon as the processor drains. Returns the updated item, or `null` when
   * the item does not exist or is not failed / cancelled.
   */
  retry(id: string, scheduledAt: string | null = null): QueueItem | null {
    const existing = this.store.get(id);
    if (
      !existing ||
      (existing.status !== "failed" && existing.status !== "cancelled")
    ) {
      return null;
    }
    const rec: QueueItem = {
      ...existing,
      status: "pending",
      attempts: 0,
      lastError: null,
      limitWait: null,
      scheduledAt,
      updatedAt: new Date().toISOString(),
    };
    this.store.put(rec);
    this.emitter.emit("enqueued", rec);
    return rec;
  }

  async deleteBySessionDurable(sessionId: string): Promise<number> {
    return this.store.deleteWhereDurable((r) => r.sessionId === sessionId);
  }

  close(): void {
    this.emitter.removeAllListeners();
  }
}
