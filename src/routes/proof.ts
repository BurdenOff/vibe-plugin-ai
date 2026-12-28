/**
 * Proof pack routes (BOFF-23754). Mounted under /api/ai.
 *
 *   GET  /proof/settings?vibeId=<id>   The vibe's checks, retention and
 *                                      whether finishing needs a pack.
 *   POST /proof/settings               Save them (body: vibeId, checks,
 *                                      retentionDays, requireBeforeFinish).
 *   POST /proof/runs                   Run the vibe's checks on a lane
 *                                      (body: laneId). Answers at once with
 *                                      the running pack; poll it by id.
 *   GET  /proof/packs                  Packs, newest first (filters: laneId,
 *                                      vibeId, sessionId; limit, offset).
 *   GET  /proof/packs/:id              One pack, with `freshness` saying
 *                                      whether the code changed since.
 *   POST /proof/packs/:id/cancel       Stop a running pack.
 *
 * Saving checks decides which commands this agent runs, so the workspace
 * service lets only the agent's administrators reach POST /proof/settings
 * (see wspace-vibecontrols-svc `agent.service.ts`). Every refusal is
 * `{ error, code, nextStep }`.
 */

import { Elysia, t } from "elysia";
import {
  PROOF_DEFAULT_RETENTION_DAYS,
  PROOF_DEFAULT_TIMEOUT_SEC,
  PROOF_MAX_CHECKS,
  PROOF_MAX_RETENTION_DAYS,
  PROOF_MAX_TIMEOUT_SEC,
  PROOF_MIN_RETENTION_DAYS,
  PROOF_MIN_TIMEOUT_SEC,
} from "../db/proof.js";
import { ProofError, type ProofService } from "../services/proof.js";

export interface ProofRouteDeps {
  proof: ProofService;
}

/** Sends a ProofError as its JSON body; anything else is rethrown. */
export function proofErrorResponse(
  err: unknown,
  set: { status?: number | string },
): Record<string, unknown> {
  if (err instanceof ProofError) {
    set.status = err.status;
    return err.toBody();
  }
  throw err;
}

export const PROOF_LIMITS = {
  maxChecks: PROOF_MAX_CHECKS,
  minTimeoutSec: PROOF_MIN_TIMEOUT_SEC,
  maxTimeoutSec: PROOF_MAX_TIMEOUT_SEC,
  defaultTimeoutSec: PROOF_DEFAULT_TIMEOUT_SEC,
  minRetentionDays: PROOF_MIN_RETENTION_DAYS,
  maxRetentionDays: PROOF_MAX_RETENTION_DAYS,
  defaultRetentionDays: PROOF_DEFAULT_RETENTION_DAYS,
} as const;

function intOrUndefined(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
}

export function createProofRoutes(deps: ProofRouteDeps) {
  const { proof } = deps;

  return new Elysia()
    .get(
      "/proof/settings",
      ({ query }) => ({
        ...proof.getSettings(query.vibeId),
        limits: PROOF_LIMITS,
      }),
      { query: t.Object({ vibeId: t.String({ minLength: 1 }) }) },
    )
    .post(
      "/proof/settings",
      async ({ body, set }) => {
        try {
          const saved = await proof.saveSettings(body);
          return { ...saved, limits: PROOF_LIMITS };
        } catch (err) {
          return proofErrorResponse(err, set);
        }
      },
      {
        body: t.Object({
          vibeId: t.String({ minLength: 1, maxLength: 200 }),
          checks: t.Array(
            t.Object({
              id: t.Optional(t.String({ maxLength: 64 })),
              name: t.String({ maxLength: 200 }),
              command: t.String({ maxLength: 4000 }),
              timeoutSec: t.Optional(t.Integer()),
            }),
            { maxItems: 50 },
          ),
          retentionDays: t.Optional(t.Integer()),
          requireBeforeFinish: t.Optional(t.Boolean()),
        }),
      },
    )
    .post(
      "/proof/runs",
      async ({ body, set }) => {
        try {
          const pack = await proof.startRun(body.laneId);
          set.status = 202;
          return pack;
        } catch (err) {
          return proofErrorResponse(err, set);
        }
      },
      { body: t.Object({ laneId: t.String({ minLength: 1 }) }) },
    )
    .get(
      "/proof/packs",
      ({ query }) =>
        proof.list(
          {
            laneId: query.laneId,
            vibeId: query.vibeId,
            sessionId: query.sessionId,
          },
          {
            limit: intOrUndefined(query.limit),
            offset: intOrUndefined(query.offset),
          },
        ),
      {
        query: t.Object({
          laneId: t.Optional(t.String()),
          vibeId: t.Optional(t.String()),
          sessionId: t.Optional(t.String()),
          limit: t.Optional(t.String()),
          offset: t.Optional(t.String()),
        }),
      },
    )
    .get(
      "/proof/packs/:id",
      async ({ params, set }) => {
        try {
          return await proof.get(params.id);
        } catch (err) {
          return proofErrorResponse(err, set);
        }
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/proof/packs/:id/cancel",
      async ({ params, set }) => {
        try {
          return await proof.cancel(params.id);
        } catch (err) {
          return proofErrorResponse(err, set);
        }
      },
      { params: t.Object({ id: t.String() }) },
    );
}
