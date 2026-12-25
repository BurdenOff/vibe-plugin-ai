/**
 * Queue REST API Routes
 *
 * Manage the prompt dispatch queue: list, enqueue (now or at a time),
 * read one item with its result, cancel and retry.
 * Mounted at /api/ai/queue by the plugin system.
 *
 * Queued prompts run on this agent, so the agent must stay online until
 * the item's time has passed; an item whose time passed while the agent
 * was off runs on the next start.
 */

import { Elysia, t } from "elysia";
import type { QueueDatabase, QueueItem, QueueStatus } from "../db/queue.js";
import type {
  DispatchedPromptDatabase,
  DispatchedPromptRecord,
} from "../db/dispatched-prompts.js";
import type { SessionDatabase } from "../db/sessions.js";
import type { ProviderPauses } from "../services/provider-limits.js";

const QUEUE_STATUSES: readonly QueueStatus[] = [
  "pending",
  "processing",
  "completed",
  "failed",
  "cancelled",
];

function isQueueStatus(value: string): value is QueueStatus {
  return (QUEUE_STATUSES as readonly string[]).includes(value);
}

/** Parse an ISO time; `undefined` when absent, `null` when invalid. */
function parseScheduledAt(
  value: string | undefined,
): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = raw === undefined ? NaN : parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export interface QueueItemResult {
  content: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
}

/** The response of a finished item, from its dispatch record. */
export function queueItemResult(
  dispatch: DispatchedPromptRecord | null,
): QueueItemResult | null {
  const r = dispatch?.result;
  if (!r) return null;
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  return {
    content:
      typeof r["content"] === "string" ? r["content"] : JSON.stringify(r),
    model: typeof r["model"] === "string" ? r["model"] : null,
    inputTokens: num(r["inputTokens"]),
    outputTokens: num(r["outputTokens"]),
    durationMs: num(r["durationMs"]),
  };
}

export interface QueueRouteDeps {
  queueDb: QueueDatabase;
  dispatchDb?: DispatchedPromptDatabase;
  sessionDb?: SessionDatabase;
  /** Providers paused by a usage limit (BOFF-23759). */
  pauses?: ProviderPauses;
}

export function createQueueRoutes(
  depsOrQueueDb: QueueRouteDeps | QueueDatabase,
) {
  const deps: QueueRouteDeps =
    "queueDb" in depsOrQueueDb ? depsOrQueueDb : { queueDb: depsOrQueueDb };
  const { queueDb, dispatchDb, sessionDb, pauses } = deps;

  const withDetails = (item: QueueItem) => {
    const dispatch = dispatchDb?.getById(item.dispatchedPromptId) ?? null;
    const session = sessionDb?.getById(item.sessionId) ?? null;
    return {
      ...item,
      sessionName: session?.name ?? null,
      promptPreview: dispatch ? dispatch.content.slice(0, 280) : null,
      result: item.status === "completed" ? queueItemResult(dispatch) : null,
      // The provider pause that holds this item, if any: either the item
      // itself hit the limit, or another prompt to the same provider did.
      waitingForLimit:
        item.status === "pending" && session
          ? (pauses?.get(session.agentType) ?? null)
          : null,
    };
  };

  return (
    new Elysia()
      // ── GET /queue — List queue items ─────────────────────────────────
      .get(
        "/queue",
        ({ query, set }) => {
          const filter: { status?: QueueStatus } = {};
          if (query.status) {
            if (!isQueueStatus(query.status)) {
              set.status = 400;
              return {
                error: `Unknown status '${query.status}'. Use one of: ${QUEUE_STATUSES.join(", ")}`,
              };
            }
            filter.status = query.status;
          }

          const page = queueDb.list(
            Object.keys(filter).length > 0 ? filter : undefined,
            {
              limit: clampInt(query.limit, 50, 1, 200),
              offset: clampInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
            },
          );
          return {
            ...page,
            items: page.items.map((item) => ({
              ...withDetails(item),
              // Lists stay light: open one item for the full response.
              result: null,
            })),
          };
        },
        {
          query: t.Object({
            status: t.Optional(t.String()),
            limit: t.Optional(t.String()),
            offset: t.Optional(t.String()),
          }),
        },
      )

      // ── POST /queue/enqueue — Add to queue ────────────────────────────
      .post(
        "/queue/enqueue",
        ({ body, set }) => {
          const scheduledAt = parseScheduledAt(body.scheduledAt);
          if (scheduledAt === null) {
            set.status = 400;
            return {
              error:
                "scheduledAt is not a valid date and time. Send an ISO 8601 time such as 2026-12-31T22:00:00Z.",
            };
          }
          if (dispatchDb && !dispatchDb.getById(body.dispatchedPromptId)) {
            set.status = 404;
            return {
              error:
                "Prepared prompt not found. Compose the prompt again with POST /dispatch/compose, then enqueue it.",
            };
          }
          try {
            const item = queueDb.enqueue({
              dispatchedPromptId: body.dispatchedPromptId,
              sessionId: body.sessionId,
              ...(body.priority !== undefined
                ? { priority: body.priority }
                : {}),
              ...(body.maxAttempts !== undefined
                ? { maxAttempts: body.maxAttempts }
                : {}),
              ...(scheduledAt ? { scheduledAt } : {}),
            });
            dispatchDb?.update(body.dispatchedPromptId, {
              status: "queued",
              sessionId: body.sessionId,
            });
            set.status = 201;
            return withDetails(item);
          } catch (err) {
            set.status = 400;
            return {
              error: err instanceof Error ? err.message : "Failed to enqueue",
            };
          }
        },
        {
          body: t.Object({
            dispatchedPromptId: t.String({ minLength: 1 }),
            sessionId: t.String({ minLength: 1 }),
            priority: t.Optional(t.Number()),
            scheduledAt: t.Optional(t.String()),
            maxAttempts: t.Optional(t.Number({ minimum: 1, maximum: 10 })),
          }),
        },
      )

      // ── GET /queue/limits — Providers paused by a usage limit ─────────
      // Registered before /queue/:id so "limits" is not read as an id.
      .get("/queue/limits", () => ({ pauses: pauses?.list() ?? [] }))

      // ── POST /queue/limits/:provider/resume — Resume a provider now ───
      // For when the person knows the limit has reset (e.g. they upgraded
      // the plan or switched account): runs its parked items right away.
      .post(
        "/queue/limits/:provider/resume",
        ({ params, set }) => {
          const wasPaused = pauses?.resume(params.provider) ?? false;
          const released = queueDb.releaseLimitWaits(params.provider);
          if (!wasPaused && released === 0) {
            set.status = 404;
            return {
              error: `Queued work for ${params.provider} is not paused for a usage limit.`,
            };
          }
          return { success: true, provider: params.provider, released };
        },
        {
          params: t.Object({
            provider: t.String({ minLength: 1, maxLength: 64 }),
          }),
        },
      )

      // ── GET /queue/:id — Get queue item with its result ───────────────
      .get(
        "/queue/:id",
        ({ params, set }) => {
          const item = queueDb.getById(params.id);
          if (!item) {
            set.status = 404;
            return { error: "Queue item not found" };
          }
          return withDetails(item);
        },
        { params: t.Object({ id: t.String() }) },
      )

      // ── POST /queue/:id/cancel — Cancel queue item ────────────────────
      .post(
        "/queue/:id/cancel",
        ({ params, set }) => {
          const cancelled = queueDb.cancel(params.id);
          if (!cancelled) {
            set.status = 404;
            return { error: "Queue item not found or already processed" };
          }
          return { success: true };
        },
        { params: t.Object({ id: t.String() }) },
      )

      // ── POST /queue/:id/retry — Run a failed or cancelled item again ──
      .post(
        "/queue/:id/retry",
        ({ params, body, set }) => {
          const scheduledAt = parseScheduledAt(body?.scheduledAt);
          if (scheduledAt === null) {
            set.status = 400;
            return {
              error:
                "scheduledAt is not a valid date and time. Send an ISO 8601 time, or leave it out to run now.",
            };
          }
          const existing = queueDb.getById(params.id);
          if (!existing) {
            set.status = 404;
            return { error: "Queue item not found" };
          }
          const item = queueDb.retry(params.id, scheduledAt ?? null);
          if (!item) {
            set.status = 409;
            return {
              error: `Only failed or cancelled items can be retried; this item is ${existing.status}.`,
            };
          }
          dispatchDb?.update(item.dispatchedPromptId, { status: "queued" });
          return withDetails(item);
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Optional(t.Object({ scheduledAt: t.Optional(t.String()) })),
        },
      )

      // ── DELETE /queue/:id — Remove queue item ─────────────────────────
      .delete(
        "/queue/:id",
        ({ params, set }) => {
          const cancelled = queueDb.cancel(params.id);
          if (!cancelled) {
            set.status = 404;
            return { error: "Queue item not found or already processed" };
          }
          return { success: true };
        },
        { params: t.Object({ id: t.String() }) },
      )
  );
}
