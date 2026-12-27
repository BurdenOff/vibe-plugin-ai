/**
 * AI tool posture routes (BOFF-23757). Mounted under /api/ai.
 *
 *   GET  /posture        what the last check did and exactly what it sent
 *   POST /posture/check  "Check now": asks the workspace whether sharing is on,
 *                        then collects and sends (at most once per 5 minutes)
 *
 * Nothing is read or sent while the agent's owner has sharing off.
 */
import { Elysia } from "elysia";

import type { AiPostureReporter } from "../services/ai-posture/reporter.js";

const MESSAGES: Record<string, string> = {
  sent: "AI tool posture sent to the workspace.",
  sharing_off:
    "Sharing is off for this agent. Its owner can turn on 'Share AI tool posture with this workspace' in the agent settings.",
  not_connected:
    "This agent is not connected to a workspace yet. Connect it, then check again.",
  busy: "A check is already running. Try again in a moment.",
  failed:
    "The check failed. See the agent log for the reason, then check again.",
};

export function createPostureRoutes(
  getReporter: () => AiPostureReporter | null,
) {
  return new Elysia()
    .get("/posture", ({ set }) => {
      const reporter = getReporter();
      if (!reporter) {
        set.status = 503;
        return {
          error: "The AI plugin is still starting. Try again in a moment.",
        };
      }
      return {
        ...reporter.getStatus(),
        retryAfterSeconds: reporter.retryAfterSeconds(),
      };
    })
    .post("/posture/check", async ({ set }) => {
      const reporter = getReporter();
      if (!reporter) {
        set.status = 503;
        return {
          error: "The AI plugin is still starting. Try again in a moment.",
        };
      }
      const outcome = await reporter.check("manual");
      if (outcome === "throttled") {
        const retryAfterSeconds = reporter.retryAfterSeconds();
        set.status = 429;
        set.headers["retry-after"] = String(retryAfterSeconds);
        return {
          outcome,
          retryAfterSeconds,
          message: `Checked less than 5 minutes ago. Check again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`,
        };
      }
      const status = reporter.getStatus();
      if (outcome === "failed") set.status = 502;
      return {
        outcome,
        message: MESSAGES[outcome] ?? outcome,
        lastError: status.lastError,
        lastSentAt: status.lastSentAt,
      };
    });
}
