/**
 * Queue Processor
 *
 * Background service that drains the prompt queue and dispatches
 * queued prompts to their target AI sessions via provider plugins.
 *
 * Wakeup strategy:
 *   1. Event-driven: `QueueDatabase.on("enqueued", …)` triggers an
 *      immediate drain. Producers (dispatch routes) and the processor
 *      live in the same agent process, so an in-process EventEmitter
 *      is the right primitive here — no broker required.
 *   2. Safety timer: a low-frequency (60s) `setInterval` re-runs the
 *      drain so any item that was somehow missed by an event (e.g. a
 *      listener crash, scheduled-for-future items now ready, server
 *      restart with un-drained backlog) still gets picked up.
 */

import type { QueueDatabase } from "../db/queue.js";
import type { DispatchedPromptDatabase } from "../db/dispatched-prompts.js";
import type { SessionDatabase } from "../db/sessions.js";
import type { LogDatabase } from "../db/logs.js";
import {
  applySessionMcpSelection,
  providerSessionConfig,
} from "./session-mcp.js";
import {
  sessionAttentionFields,
  trackActivity,
  type ActivityReporter,
} from "./activity-events.js";
import {
  detectProviderLimit,
  MAX_LIMIT_WAITS,
  ProviderPauses,
  resumeTimeFor,
  type ProviderLimit,
} from "./provider-limits.js";

const SAFETY_INTERVAL_MS = 60_000;

export interface QueueProcessorDeps {
  queueDb: QueueDatabase;
  dispatchDb: DispatchedPromptDatabase;
  sessionDb: SessionDatabase;
  logDb: LogDatabase;
  getAIProvider: (agentType: string) => unknown | undefined;
  /** Reports task.started / completed / failed to the workspace. */
  activity?: ActivityReporter;
  /**
   * Providers whose usage limit is used up (BOFF-23759). Share the same
   * instance with the queue routes so they can show and end a pause.
   */
  pauses?: ProviderPauses;
  logger?: {
    info?: (
      source: string,
      msg: string,
      meta?: Record<string, unknown>,
    ) => void;
    error?: (
      source: string,
      msg: string,
      meta?: Record<string, unknown>,
    ) => void;
    debug?: (
      source: string,
      msg: string,
      meta?: Record<string, unknown>,
    ) => void;
  };
}

export class QueueProcessor {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private processing = false;
  private pendingDrain = false;
  private unsubscribeEnqueue: (() => void) | null = null;
  private deps: QueueProcessorDeps;
  private readonly pauses: ProviderPauses;
  private readonly wakeTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  constructor(deps: QueueProcessorDeps) {
    this.deps = deps;
    this.pauses = deps.pauses ?? new ProviderPauses();
  }

  /**
   * Start the processor.
   *
   * @param safetyIntervalMs - Low-frequency safety drain. Defaults to 60s;
   *   only intended as a backstop for missed events. Pass smaller values
   *   in tests.
   */
  start(safetyIntervalMs = SAFETY_INTERVAL_MS): void {
    if (this.intervalId || this.unsubscribeEnqueue) return;

    this.deps.logger?.info?.(
      "queue-processor",
      `Started (event-driven, safety drain every ${safetyIntervalMs}ms)`,
    );

    // Wire up the event-driven path. We coalesce bursts via `pendingDrain`
    // so a flood of enqueues doesn't spawn a flood of overlapping drains.
    this.unsubscribeEnqueue = this.deps.queueDb.on("enqueued", () => {
      this.scheduleDrain();
    });

    // Safety timer — runs much less often than the old 5s poll.
    this.intervalId = setInterval(() => {
      this.scheduleDrain();
    }, safetyIntervalMs);

    // Drain anything that was already pending at startup (e.g. items
    // persisted across an agent restart).
    this.scheduleDrain();
  }

  stop(): void {
    if (this.unsubscribeEnqueue) {
      this.unsubscribeEnqueue();
      this.unsubscribeEnqueue = null;
    }
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      this.deps.logger?.info?.("queue-processor", "Stopped");
    }
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
  }

  /** Drain again just after a provider's pause ends. */
  private wakeAt(provider: string, until: Date): void {
    const existing = this.wakeTimers.get(provider);
    if (existing) clearTimeout(existing);
    const delay = Math.max(0, until.getTime() - Date.now()) + 50;
    const timer = setTimeout(() => {
      this.wakeTimers.delete(provider);
      this.scheduleDrain();
    }, delay);
    // A pause must never keep the agent process alive on its own.
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    this.wakeTimers.set(provider, timer);
  }

  /** Whether an item's provider is paused, so it must stay queued. */
  private isPaused = (item: { sessionId: string }): boolean => {
    const agentType = this.deps.sessionDb.getById(item.sessionId)?.agentType;
    return agentType !== undefined && this.pauses.get(agentType) !== null;
  };

  /**
   * Coalesce drain requests. If a drain is already running, mark a
   * follow-up so any items that arrived mid-drain still get picked up.
   * Microtask scheduling lets multiple synchronous `enqueue()` calls fold
   * into a single drain pass.
   */
  private scheduleDrain(): void {
    if (this.processing) {
      this.pendingDrain = true;
      return;
    }
    queueMicrotask(() => {
      void this.runDrain();
    });
  }

  private async runDrain(): Promise<void> {
    if (this.processing) {
      this.pendingDrain = true;
      return;
    }
    this.processing = true;
    try {
      do {
        this.pendingDrain = false;
        await this.processQueue();
      } while (this.pendingDrain);
    } finally {
      this.processing = false;
    }
  }

  private async processQueue(): Promise<void> {
    try {
      const items = this.deps.queueDb.getReady(5, this.isPaused);
      if (items.length === 0) return;

      this.deps.logger?.debug?.(
        "queue-processor",
        `Processing ${items.length} queued items`,
      );

      for (const item of items) {
        // An earlier item in this batch may have just hit the limit.
        if (this.isPaused(item)) continue;
        await this.processItem(item.id);
      }
    } catch (err) {
      this.deps.logger?.error?.(
        "queue-processor",
        `Queue processing error: ${err instanceof Error ? err.message : "unknown"}`,
      );
    }
  }

  private async processItem(queueItemId: string): Promise<void> {
    const claimed = this.deps.queueDb.markProcessing(queueItemId);
    if (!claimed) return;

    const item = this.deps.queueDb.getById(queueItemId);
    if (!item) return;

    const dispatch = this.deps.dispatchDb.getById(item.dispatchedPromptId);
    if (!dispatch) {
      this.deps.queueDb.markFailed(queueItemId, "Dispatch record not found");
      return;
    }

    const session = this.deps.sessionDb.getById(item.sessionId);
    if (!session) {
      this.deps.queueDb.markFailed(queueItemId, "Session not found");
      return;
    }

    if (session.status === "terminated") {
      this.deps.queueDb.markFailed(queueItemId, "Session is terminated");
      return;
    }

    const provider = this.deps.getAIProvider(session.agentType) as
      | {
          sendPrompt?: (
            sessionId: string,
            prompt: string,
            context?: unknown[],
          ) => Promise<unknown>;
          createSession?: (config: Record<string, unknown>) => Promise<unknown>;
        }
      | undefined;

    if (!provider?.sendPrompt) {
      this.deps.queueDb.markFailed(
        queueItemId,
        `No provider for agent type '${session.agentType}'`,
      );
      return;
    }

    // Update dispatch status
    this.deps.dispatchDb.update(dispatch.id, { status: "processing" });
    this.deps.sessionDb.update(session.id, { status: "processing" });

    // Log input
    this.deps.logDb.append({
      sessionId: session.id,
      type: "input",
      content: dispatch.content,
    });

    const sessionConfig = session.config as Record<string, unknown> | undefined;
    const createConfig = providerSessionConfig(provider, sessionConfig);
    await applySessionMcpSelection(provider, session.id, sessionConfig);
    const finishActivity = trackActivity(this.deps.activity, {
      agentType: session.agentType,
      sessionId: session.id,
      sessionName: session.name,
      origin: "queue",
      queueItemId,
      model: sessionConfig?.["model"] as string | undefined,
      ...sessionAttentionFields(sessionConfig),
    });

    try {
      let response: unknown;
      try {
        response = await provider.sendPrompt(session.id, dispatch.content);
      } catch (firstErr) {
        // The provider forgets its sessions when the agent restarts (an
        // overnight queue often outlives a restart): recreate and retry once.
        const msg = firstErr instanceof Error ? firstErr.message : "";
        if (/not found/i.test(msg) && provider.createSession) {
          await provider.createSession({
            ...createConfig,
            name: session.name,
            agentType: session.agentType,
            providerConfig: {
              ...((session.config?.providerConfig as Record<string, unknown>) ||
                {}),
              sessionId: session.id,
            },
          });
          response = await provider.sendPrompt(session.id, dispatch.content);
        } else {
          throw firstErr;
        }
      }

      // Log output
      const resp = response as Record<string, unknown>;
      this.deps.logDb.append({
        sessionId: session.id,
        type: "output",
        content:
          typeof resp.content === "string"
            ? resp.content
            : JSON.stringify(resp),
        tokenCount: (resp.outputTokens as number) || undefined,
        model: (resp.model as string) || undefined,
        durationMs: (resp.durationMs as number) || undefined,
      });

      // Mark completed
      this.deps.dispatchDb.update(dispatch.id, {
        status: "completed",
        result: resp,
      });
      this.deps.sessionDb.update(session.id, { status: "active" });
      this.deps.queueDb.markCompleted(queueItemId);
      finishActivity({ response });

      this.deps.logger?.info?.(
        "queue-processor",
        `Completed: ${dispatch.id} → session ${session.id}`,
      );
    } catch (err) {
      finishActivity({ error: err });
      const limit = detectProviderLimit(err, session.agentType);
      if (limit) {
        this.parkForLimit(queueItemId, session, dispatch.id, limit);
        return;
      }
      const errorMsg =
        err instanceof Error ? err.message : "Unknown dispatch error";

      this.deps.logDb.append({
        sessionId: session.id,
        type: "error",
        content: errorMsg,
      });

      this.deps.dispatchDb.update(dispatch.id, { status: "failed" });
      this.deps.sessionDb.update(session.id, { status: "error" });
      this.deps.queueDb.markFailed(queueItemId, errorMsg);

      this.deps.logger?.error?.(
        "queue-processor",
        `Failed: ${dispatch.id} — ${errorMsg}`,
      );
    }
  }

  /**
   * The provider's usage limit stopped this prompt: keep the item queued
   * for the reset instead of failing it, and hold the provider's other
   * queued items too, so the rest of the night's work waits rather than
   * burning its attempts on the same limit.
   */
  private parkForLimit(
    queueItemId: string,
    session: { id: string; agentType: string },
    dispatchId: string,
    limit: ProviderLimit,
  ): void {
    const item = this.deps.queueDb.getById(queueItemId);
    const waits = (item?.limitWait?.waits ?? 0) + 1;
    const provider = session.agentType;

    if (waits > MAX_LIMIT_WAITS) {
      const reason = `Stopped after waiting for the ${provider} usage limit ${MAX_LIMIT_WAITS} times. Last message: ${limit.message}`;
      this.deps.queueDb.failNow(queueItemId, reason);
      this.deps.dispatchDb.update(dispatchId, { status: "failed" });
      this.deps.sessionDb.update(session.id, { status: "active" });
      this.deps.logDb.append({
        sessionId: session.id,
        type: "error",
        content: reason,
      });
      this.deps.logger?.error?.("queue-processor", reason, { queueItemId });
      return;
    }

    const until = resumeTimeFor(limit, waits);
    const pause = this.pauses.pause(provider, until, limit.message);
    this.deps.queueDb.parkForLimit(queueItemId, {
      provider,
      until: pause.until,
      message: limit.message,
    });
    this.deps.dispatchDb.update(dispatchId, { status: "queued" });
    this.deps.sessionDb.update(session.id, { status: "active" });
    const note = `Paused: the ${provider} usage limit is used up. This prompt and the other queued ${provider} prompts run again at ${pause.until}.`;
    this.deps.logDb.append({
      sessionId: session.id,
      type: "event",
      content: note,
    });
    this.deps.logger?.info?.("queue-processor", note, {
      queueItemId,
      resetStated: limit.resetAt !== null,
    });
    this.wakeAt(provider, new Date(pause.until));
  }
}
