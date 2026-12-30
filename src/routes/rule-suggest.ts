/**
 * "Suggest rules" routes (BOFF-23755, step 2). Mounted under /api/ai.
 *
 *   POST /rules/suggest/preview   what a run would read and cost; no provider call
 *   POST /rules/suggest           start a run with the provider the person picked
 *   POST /rules/suggest/status    the run's state and, once done, its suggestions
 *   POST /rules/suggest/feedback  accept and dismiss counts (no text) for the audit log
 *
 * All four are POST: the workspace proxy caches agent GET answers, and a run's
 * state must always be fresh. `requestedByUserId` is the signed-in person the
 * app sends; only that person's own sessions are read and only they can read
 * the run (another id answers NOT_FOUND).
 */
import { Elysia, t } from "elysia";

import {
  RULE_SUGGEST_ERROR_STATUS,
  type RuleSuggestError,
  type RuleSuggestService,
} from "../services/rule-suggest.js";

const ID = t.String({ minLength: 1, maxLength: 255 });

function refuse(
  set: { status?: number | string; headers: Record<string, string | number> },
  outcome: RuleSuggestError,
): RuleSuggestError {
  set.status = RULE_SUGGEST_ERROR_STATUS[outcome.code];
  if (outcome.retryAfterSeconds !== undefined) {
    set.headers["retry-after"] = String(outcome.retryAfterSeconds);
  }
  return outcome;
}

export function createRuleSuggestRoutes(getService: () => RuleSuggestService) {
  return new Elysia()
    .post(
      "/rules/suggest/preview",
      ({ body, set }) => {
        const outcome = getService().preview(body);
        return outcome.ok ? outcome : refuse(set, outcome);
      },
      {
        body: t.Object({
          vibeId: t.Optional(ID),
          requestedByUserId: t.Optional(ID),
        }),
      },
    )
    .post(
      "/rules/suggest",
      ({ body, set }) => {
        const outcome = getService().start(body);
        if (!outcome.ok) return refuse(set, outcome);
        set.status = 202;
        return outcome;
      },
      {
        body: t.Object({
          vibeId: t.Optional(ID),
          requestedByUserId: t.Optional(ID),
          provider: t.Optional(t.String({ maxLength: 64 })),
          model: t.Optional(t.String({ maxLength: 200 })),
          existingContent: t.Optional(t.String({ maxLength: 512 * 1024 })),
        }),
      },
    )
    .post(
      "/rules/suggest/status",
      ({ body, set }) => {
        const outcome = getService().status(body);
        return outcome.ok ? outcome : refuse(set, outcome);
      },
      {
        body: t.Object({ jobId: ID, requestedByUserId: t.Optional(ID) }),
      },
    )
    .post(
      "/rules/suggest/feedback",
      ({ body, set }) => {
        const outcome = getService().feedback(body);
        return outcome.ok ? outcome : refuse(set, outcome);
      },
      {
        body: t.Object({
          jobId: ID,
          requestedByUserId: t.Optional(ID),
          accepted: t.Optional(t.Integer({ minimum: 0, maximum: 100 })),
          dismissed: t.Optional(t.Integer({ minimum: 0, maximum: 100 })),
        }),
      },
    );
}
