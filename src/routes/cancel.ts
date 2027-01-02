/**
 * AI Cancel REST API Routes
 *
 * Cancel in-progress AI requests for a session.
 * Mounted at /api/ai/sessions by the plugin system.
 */

import { Elysia, t } from "elysia";
import type { SessionDatabase } from "../db/sessions.js";
import type { CancelLog } from "../services/partial-reply.js";
import type { ReplyTurnStore } from "../services/reply-turns.js";

/**
 * How long Stop waits for the provider to end a background turn before it
 * ends the turn itself (BOFF-37066).
 */
export const STOP_GRACE_MS = 5_000;

/** Shown for a turn that Stop ended while the provider had not stopped yet. */
export const STOPPED_TURN_MESSAGE =
  "Stopped. The AI tool had not finished yet; you can send a new message now.";

export interface CancelRouteDeps {
  sessionDb: SessionDatabase;
  getAIProvider: (agentType: string) => unknown | undefined;
  /**
   * Notes the stop, so the reply that ends because of it is saved as a
   * stopped reply with its text, not as a failure (BOFF-37032).
   */
  cancelLog?: CancelLog;
  /**
   * Background turns. After Stop, a turn the provider did not end within
   * `stopGraceMs` is ended here, so the next message is accepted at once
   * instead of "A reply is still being written" until the agent restarts
   * (BOFF-37066). Also serves `GET /turns/running` for the agent's update,
   * which must not restart while a reply is being written.
   */
  replyTurns?: ReplyTurnStore;
  /** Grace time for the provider to stop (tests). Default STOP_GRACE_MS. */
  stopGraceMs?: number;
}

export function createCancelRoutes(deps: CancelRouteDeps) {
  const { sessionDb, getAIProvider, cancelLog, replyTurns } = deps;
  const stopGraceMs = deps.stopGraceMs ?? STOP_GRACE_MS;

  return (
    new Elysia()
      // ── GET /turns/running — replies being written (BOFF-37066) ─────
      // The agent's update asks this before it restarts: a background turn
      // keeps running after its request answered, so the agent's in-flight
      // request count alone reads 0 while a reply is still being written.
      .get("/turns/running", () => ({
        running: replyTurns?.runningCount() ?? 0,
      }))
      // ── POST /sessions/:id/cancel — Cancel ongoing request ───────────
      .post(
        "/sessions/:id/cancel",
        async ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }
          if (session.status === "terminated") {
            set.status = 400;
            return { error: "Session is terminated" };
          }
          const turnRunning = replyTurns?.activeTurnId(params.id) !== undefined;
          if (session.status !== "processing" && !turnRunning) {
            return { success: true, message: "No request in progress" };
          }

          const provider = getAIProvider(session.agentType) as
            | {
                cancelRequest?: (sessionId: string) => Promise<void> | void;
              }
            | undefined;

          // Noted before the provider is stopped: the running turn ends as
          // soon as it is, and must already see that it was stopped.
          cancelLog?.note(params.id);

          if (provider?.cancelRequest) {
            try {
              await provider.cancelRequest(params.id);
            } catch {
              // Best-effort cancellation
            }
          }

          // The provider may not stop at once, or not at all (for example an
          // OpenCode run waiting for a permission nobody answers). Give it a
          // moment, then end the turn here so the session takes a new
          // message now (BOFF-37066).
          let released = false;
          if (replyTurns && turnRunning) {
            const ended = await replyTurns.waitForEnd(params.id, stopGraceMs);
            if (!ended) {
              released = replyTurns.release(params.id, STOPPED_TURN_MESSAGE);
            }
          }

          sessionDb.update(params.id, { status: "active" });

          return {
            success: true,
            message: "Request cancelled",
            ...(released ? { released: true } : {}),
          };
        },
        { params: t.Object({ id: t.String() }) },
      )
  );
}
