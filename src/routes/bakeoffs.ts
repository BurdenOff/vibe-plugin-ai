/**
 * Bake-off REST routes (BOFF-23751). Mounted under /api/ai.
 *
 *   GET  /bakeoffs/limits             Entrant, cap and time-limit bounds and
 *                                     the agent's free lanes.
 *   POST /bakeoffs/estimate           Expected cost per entrant and in total
 *                                     (median of recent sessions; null = no
 *                                     estimate).
 *   GET  /bakeoffs                    Bake-offs on this agent (vibeId filter).
 *   GET  /bakeoffs/:id                One bake-off with every entrant.
 *   POST /bakeoffs                    Start: one lane and session per
 *                                     entrant from the same base commit, the
 *                                     same prompt to each.
 *   POST /bakeoffs/:id/cancel         Cancel all: stop every running entrant.
 *   POST /bakeoffs/:id/entrants/:entrantId/stop
 *                                     Stop one entrant.
 *   POST /bakeoffs/:id/winner         Keep the winner's lane and branch and
 *                                     finish the other lanes (branches kept;
 *                                     BAKEOFF_CONFIRM_NEEDED with codes when
 *                                     work would be discarded).
 *
 * Reading needs the same access as reading the vibe's sessions; starting,
 * stopping and picking a winner need the access that starts a session (the
 * service's proxy decides both from the method).
 */

import { Elysia, t } from "elysia";
import {
  BakeoffError,
  type BakeoffService,
  type InternalCall,
} from "../services/bakeoff.js";

export interface BakeoffRouteDeps {
  bakeoffs: () => BakeoffService | null;
  /** Calls the plugin's own routes in the current request. */
  internal: () => InternalCall | null;
}

const UNAVAILABLE = {
  error: "Bake-offs are not available on this agent yet.",
  code: "BAKEOFF_UNAVAILABLE",
  nextStep:
    "Restart the agent, or update the AI plugin: vibe plugin update @vibecontrols/vibe-plugin-ai",
};

function errorResponse(
  err: unknown,
  set: { status?: number | string },
): Record<string, unknown> {
  if (err instanceof BakeoffError) {
    set.status = err.status;
    return err.toBody();
  }
  throw err;
}

const entrantSchema = t.Object({
  harness: t.String({ minLength: 1, maxLength: 64 }),
  model: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
  mode: t.Optional(t.Union([t.Literal("sdk"), t.Literal("cli"), t.Null()])),
  permissionMode: t.Optional(t.Union([t.String({ maxLength: 32 }), t.Null()])),
});

export function createBakeoffRoutes(deps: BakeoffRouteDeps) {
  const service = (set: { status?: number | string }) => {
    const svc = deps.bakeoffs();
    if (!svc) set.status = 503;
    return svc;
  };

  return new Elysia()
    .get("/bakeoffs/limits", ({ set }) => {
      const svc = service(set);
      return svc ? svc.limits() : UNAVAILABLE;
    })
    .post(
      "/bakeoffs/estimate",
      async ({ body, set }) => {
        const svc = service(set);
        if (!svc) return UNAVAILABLE;
        return svc.estimate(body.entrants);
      },
      {
        body: t.Object({
          entrants: t.Array(entrantSchema, { minItems: 1, maxItems: 3 }),
        }),
      },
    )
    .get(
      "/bakeoffs",
      ({ query, set }) => {
        const svc = service(set);
        if (!svc) return UNAVAILABLE;
        const limit = Number.parseInt(query.limit ?? "", 10);
        const offset = Number.parseInt(query.offset ?? "", 10);
        return {
          ...svc.list(query.vibeId ? { vibeId: query.vibeId } : undefined, {
            limit: Number.isFinite(limit) ? Math.min(limit, 100) : 20,
            offset: Number.isFinite(offset) ? Math.max(offset, 0) : 0,
          }),
          limits: svc.limits(),
        };
      },
      {
        query: t.Object({
          vibeId: t.Optional(t.String()),
          limit: t.Optional(t.String()),
          offset: t.Optional(t.String()),
        }),
      },
    )
    .get(
      "/bakeoffs/:id",
      ({ params, set }) => {
        const svc = service(set);
        if (!svc) return UNAVAILABLE;
        try {
          return svc.get(params.id);
        } catch (err) {
          return errorResponse(err, set);
        }
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/bakeoffs",
      async ({ body, set }) => {
        const svc = service(set);
        const call = deps.internal();
        if (!svc || !call) {
          set.status = 503;
          return UNAVAILABLE;
        }
        try {
          const record = await svc.start(body, call);
          set.status = 201;
          return record;
        } catch (err) {
          return errorResponse(err, set);
        }
      },
      {
        body: t.Object({
          name: t.Optional(t.String({ maxLength: 200 })),
          prompt: t.String({ minLength: 1 }),
          repoPath: t.String({ minLength: 1 }),
          baseRef: t.Optional(t.String()),
          costCapUsd: t.Number(),
          timeLimitMinutes: t.Number(),
          // The service checks the count again (2 or 3) with a clear message.
          entrants: t.Array(entrantSchema, { maxItems: 10 }),
          vibeId: t.Optional(t.String()),
          agentId: t.Optional(t.String()),
          workspaceId: t.Optional(t.String()),
          createdByUserId: t.Optional(t.String()),
        }),
      },
    )
    .post(
      "/bakeoffs/:id/cancel",
      async ({ params, body, set }) => {
        const svc = service(set);
        if (!svc) return UNAVAILABLE;
        try {
          return await svc.cancelAll(params.id, body?.userId ?? null);
        } catch (err) {
          return errorResponse(err, set);
        }
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Optional(t.Object({ userId: t.Optional(t.String()) })),
      },
    )
    .post(
      "/bakeoffs/:id/entrants/:entrantId/stop",
      async ({ params, set }) => {
        const svc = service(set);
        if (!svc) return UNAVAILABLE;
        try {
          return await svc.stopOne(params.id, params.entrantId);
        } catch (err) {
          return errorResponse(err, set);
        }
      },
      { params: t.Object({ id: t.String(), entrantId: t.String() }) },
    )
    .post(
      "/bakeoffs/:id/winner",
      async ({ params, body, set }) => {
        const svc = service(set);
        if (!svc) return UNAVAILABLE;
        try {
          return await svc.pickWinner(params.id, {
            entrantId: body.entrantId,
            confirm: body.confirm,
            userId: body.userId ?? null,
          });
        } catch (err) {
          return errorResponse(err, set);
        }
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Object({
          entrantId: t.String({ minLength: 1 }),
          // Lane id -> confirmation code from BAKEOFF_CONFIRM_NEEDED.
          confirm: t.Optional(t.Record(t.String(), t.String())),
          userId: t.Optional(t.String()),
        }),
      },
    );
}
