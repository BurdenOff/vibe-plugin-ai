/**
 * `/api/ai/run/*`: the agent side of `vibe ai run` and `vibe ai sdk`
 * (BOFF-33909).
 *
 * The CLI process has no service registry, so it cannot see the installed
 * AI providers or the session manager; the agent can. These routes run the
 * shared logic in services/ai-run.ts and answer with its outcome:
 *
 *   GET  /run/harnesses  the AI providers `vibe ai run` can start
 *   POST /run            start (or attach to) a harness in a session
 *   POST /run/sdk        one non-interactive prompt against a provider
 *
 * A failure answers its status (404 unknown harness or provider, 409 busy
 * session, 422 no CLI/SDK mode, 400 missing prompt, 503 no session manager,
 * 502 provider error) with `{ ok: false, code, error }`.
 */
import { Elysia, t } from "elysia";

import {
  AI_RUN_ERROR_STATUS,
  listRunHarnesses,
  runSdkOneShot,
  startAiRun,
  type AiRunLookups,
} from "../services/ai-run.js";

const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function createRunRoutes(lookups: AiRunLookups) {
  return new Elysia()
    .get("/run/harnesses", () => ({
      ok: true,
      harnesses: listRunHarnesses(lookups),
    }))
    .post(
      "/run",
      async ({ body, set }) => {
        if (body.session !== undefined && !SESSION_NAME.test(body.session)) {
          set.status = 400;
          return {
            ok: false,
            code: "INVALID_SESSION_NAME",
            error: `Session name '${body.session}' is not valid. Use letters, digits, '.', '_' or '-' (up to 64 characters).`,
          };
        }
        const outcome = await startAiRun(
          {
            harness: body.harness,
            harnessArgs: body.harnessArgs ?? [],
            session: body.session,
          },
          lookups,
        );
        if (!outcome.ok) set.status = AI_RUN_ERROR_STATUS[outcome.code];
        else if (outcome.action === "create") set.status = 201;
        return outcome;
      },
      {
        body: t.Object({
          harness: t.String({ minLength: 1, maxLength: 64 }),
          harnessArgs: t.Optional(t.Array(t.String(), { maxItems: 64 })),
          session: t.Optional(t.String()),
        }),
      },
    )
    .post(
      "/run/sdk",
      async ({ body, set }) => {
        const outcome = await runSdkOneShot(
          { provider: body.provider, sdkArgs: body.sdkArgs ?? [] },
          lookups,
        );
        if (!outcome.ok) set.status = AI_RUN_ERROR_STATUS[outcome.code];
        return outcome;
      },
      {
        body: t.Object({
          provider: t.String({ minLength: 1, maxLength: 64 }),
          sdkArgs: t.Optional(t.Array(t.String(), { maxItems: 64 })),
        }),
      },
    );
}
