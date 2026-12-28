/**
 * Lane REST routes (BOFF-23750). Mounted under /api/ai.
 *
 *   GET  /lanes/repo?path=<folder>   Is the folder a Git repository, and
 *                                    which branches can a lane start from?
 *   GET  /lanes                      Open lanes with branch, changed files
 *                                    and ahead/behind (filters: vibeId,
 *                                    sessionId, repoRoot, includeFinished).
 *   GET  /lanes/:id                  One lane with its live state.
 *   POST /lanes                      Create a lane without a session.
 *   POST /lanes/:id/finish           Remove the worktree, keep the branch.
 *                                    Refuses with LANE_HAS_UNSAVED_WORK and
 *                                    a confirmation code while work would be
 *                                    lost; repeat with `confirm` to proceed.
 *                                    When the vibe has proof checks, refuses
 *                                    with LANE_CHECKS_NOT_RUN until a pack
 *                                    ran on the current code; `skipChecks`
 *                                    finishes anyway and records the checks
 *                                    as skipped (BOFF-23754).
 *   POST /lanes/recover              Re-run the restart scan.
 *   GET  /lanes/:id/diff             The lane's changes against its base as
 *                                    a unified diff (committed, staged,
 *                                    unstaged and new files).
 *   POST /lanes/:id/setup            Run the repository's
 *                                    .vibe-worktree-setup again on the lane.
 *   POST /lanes/prune                Close lanes whose folder is gone, finish
 *                                    idle lanes that hold no work, drop old
 *                                    finished records (`dryRun` to preview).
 *   GET  /lanes/overlaps             Active lanes of this agent that change
 *                                    the same paths of the same repository
 *                                    (BOFF-23752, step 1; nothing leaves the
 *                                    machine).
 *   GET  /lanes/tracking             State of the cross-machine overlap
 *                                    reports and of commit tracing
 *                                    (BOFF-23752 step 2, BOFF-23758).
 *   POST /lanes/:id/push-trace-notes Push the lane's commit trace notes
 *                                    (refs/notes/vibecontrols) to a remote.
 *                                    Only ever on this explicit request.
 *   POST /lanes/cloud-apply          Apply a cloud coding job's patch to a
 *                                    new lane at its base commit (BOFF-23753;
 *                                    see services/cloud-apply.ts). Never
 *                                    commits or pushes.
 *
 * Sessions start in a lane through POST /sessions with a `lane` field (see
 * routes/sessions.ts).
 */

import { Elysia, t } from "elysia";
import type { LaneDatabase } from "../db/lanes.js";
import type { SessionDatabase } from "../db/sessions.js";
import type { CloudApplyService } from "../services/cloud-apply.js";
import { TRACE_NOTES_REF } from "../services/commit-trace-format.js";
import type {
  LaneTracker,
  LocalOverlapResult,
  LocalOverlapService,
} from "../services/lane-tracking.js";
import {
  type GitRunner,
  LaneError,
  type LaneService,
  runGit,
} from "../services/lanes.js";
import {
  laneSetupCommandsAllowed,
  type RemoteGateHostServices,
} from "./permission-guard.js";
import { ProofError, type ProofService } from "../services/proof.js";

export interface LaneRouteDeps {
  laneDb: LaneDatabase;
  lanes: LaneService;
  sessionDb: SessionDatabase;
  /** Decides whether setup commands may run for the caller. */
  hostServices?: RemoteGateHostServices | null;
  /** Overlaps between this agent's lanes (BOFF-23752); absent in old hosts. */
  overlaps?: () => LocalOverlapService | null;
  /** Cross-machine reports and commit traces (BOFF-23752, BOFF-23758). */
  tracker?: () => LaneTracker | null;
  git?: GitRunner;
  /** Applies cloud job patches; the route answers 404 without it. */
  cloudApply?: CloudApplyService | null;
  /** Proof packs (BOFF-23754); finishing a lane checks for a current one. */
  proof?: ProofService;
}

/** A remote name `git push` accepts without reading it as an option. */
const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What the lane list says when the overlap check could not run. */
const OVERLAPS_UNAVAILABLE: LocalOverlapResult = {
  state: "unavailable",
  byLane: {},
  partialLanes: [],
  checkedAt: new Date(0).toISOString(),
};

/** Sends a LaneError as its JSON body; anything else is rethrown. */
export function laneErrorResponse(
  err: unknown,
  set: { status?: number | string },
): Record<string, unknown> {
  if (err instanceof LaneError || err instanceof ProofError) {
    set.status = err.status;
    return err.toBody();
  }
  throw err;
}

export function createLaneRoutes(deps: LaneRouteDeps) {
  const { laneDb, lanes, sessionDb, hostServices, cloudApply, proof } = deps;
  const git = deps.git ?? runGit;

  /** Local overlaps; "unavailable" rather than a false "no overlap". */
  const readOverlaps = async (): Promise<LocalOverlapResult> => {
    const svc = deps.overlaps?.();
    if (!svc) return OVERLAPS_UNAVAILABLE;
    try {
      return await svc.overlaps();
    } catch {
      return OVERLAPS_UNAVAILABLE;
    }
  };

  const trackingState = () => {
    const tracker = deps.tracker?.();
    return tracker ? tracker.getStatus() : null;
  };

  const laneEnded = (laneId: string) => {
    deps.overlaps?.()?.invalidate();
    deps.tracker?.()?.laneEnded(laneId);
  };

  const limits = () => ({
    max: lanes.maxLanes,
    open: laneDb.open().length,
    minFreeMb: Math.floor(lanes.minFreeBytes / (1024 * 1024)),
  });

  return new Elysia()
    .get(
      "/lanes/repo",
      async ({ query }) => ({
        ...(await lanes.inspectRepo(query.path)),
        limits: limits(),
      }),
      { query: t.Object({ path: t.String({ minLength: 1 }) }) },
    )
    .get(
      "/lanes",
      async ({ query }) => {
        const page = laneDb.list(
          {
            vibeId: query.vibeId,
            sessionId: query.sessionId,
            repoRoot: query.repoRoot,
            includeFinished:
              query.includeFinished === "1" || query.includeFinished === "true",
          },
          {
            limit: query.limit ? Number.parseInt(query.limit, 10) : 100,
            offset: query.offset ? Number.parseInt(query.offset, 10) : 0,
          },
        );
        const [items, overlaps] = await Promise.all([
          lanes.views(page.items),
          readOverlaps(),
        ]);
        return {
          items: items.map((item) => ({
            ...item,
            overlaps: overlaps.byLane[item.id] ?? [],
            overlapPartial: overlaps.partialLanes.includes(item.id),
          })),
          total: page.total,
          hasMore: page.hasMore,
          limits: limits(),
          overlapCheck: {
            state: overlaps.state,
            checkedAt: overlaps.checkedAt,
          },
          tracking: trackingState(),
        };
      },
      {
        query: t.Object({
          vibeId: t.Optional(t.String()),
          sessionId: t.Optional(t.String()),
          repoRoot: t.Optional(t.String()),
          includeFinished: t.Optional(t.String()),
          limit: t.Optional(t.String()),
          offset: t.Optional(t.String()),
        }),
      },
    )
    .get("/lanes/overlaps", async () => readOverlaps())
    .get("/lanes/tracking", () => ({
      tracking: trackingState(),
      // False means this plugin build has no tracker (never "off").
      supported: Boolean(deps.tracker?.()),
    }))
    .get(
      "/lanes/:id",
      async ({ params, set }) => {
        const lane = laneDb.getById(params.id);
        if (!lane) {
          set.status = 404;
          return {
            error: "Lane not found",
            code: "LANE_NOT_FOUND",
            nextStep: "Refresh the session list.",
          };
        }
        return lanes.view(lane);
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/lanes",
      async ({ body, set }) => {
        try {
          const lane = await lanes.create({
            repoPath: body.repoPath,
            baseRef: body.baseRef,
            branch: body.branch,
            name: body.name,
            vibeId: body.vibeId ?? null,
            createdByUserId: body.createdByUserId ?? null,
            allowSetupCommands: await laneSetupCommandsAllowed(hostServices),
          });
          set.status = 201;
          return lanes.view(lane);
        } catch (err) {
          return laneErrorResponse(err, set);
        }
      },
      {
        body: t.Object({
          repoPath: t.String({ minLength: 1 }),
          baseRef: t.Optional(t.String()),
          branch: t.Optional(t.String()),
          name: t.Optional(t.String()),
          vibeId: t.Optional(t.String()),
          createdByUserId: t.Optional(t.String()),
        }),
      },
    )
    .post(
      "/lanes/:id/finish",
      async ({ params, body, set }) => {
        const lane = laneDb.getById(params.id);
        const session = lane?.sessionId
          ? sessionDb.getById(lane.sessionId)
          : null;
        try {
          const pack = proof
            ? await proof.beforeFinish(params.id, {
                skipChecks: body?.skipChecks === true,
              })
            : null;
          const result = await lanes.finish(params.id, {
            confirm: body?.confirm,
            sessionBusy: session?.status === "processing",
          });
          laneEnded(params.id);
          return pack ? { ...result, proofPackId: pack.id } : result;
        } catch (err) {
          return laneErrorResponse(err, set);
        }
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Optional(
          t.Object({
            confirm: t.Optional(t.String()),
            skipChecks: t.Optional(t.Boolean()),
          }),
        ),
      },
    )
    .post(
      "/lanes/cloud-apply",
      async ({ body, set }) => {
        if (!cloudApply) {
          set.status = 404;
          return {
            error: "Cloud patches cannot be applied on this agent.",
            code: "LANE_CLOUD_APPLY_UNAVAILABLE",
            nextStep:
              "Update the AI plugin, or apply the patch with `git apply`.",
          };
        }
        try {
          const result = await cloudApply.apply({
            jobId: body.jobId,
            repoPath: body.repoPath,
            repoUrl: body.repoUrl,
            baseCommit: body.baseCommit,
            diff: body.diff,
            diffTruncated: body.diffTruncated === true,
            changedFiles: body.changedFiles ?? [],
            vibeId: body.vibeId ?? null,
            createdByUserId: body.createdByUserId ?? null,
          });
          // The new lane changes files: the overlap list must see it.
          deps.overlaps?.()?.invalidate();
          set.status = 201;
          return result;
        } catch (err) {
          return laneErrorResponse(err, set);
        }
      },
      {
        body: t.Object({
          jobId: t.String({ minLength: 1, maxLength: 64 }),
          repoPath: t.String({ minLength: 1, maxLength: 4096 }),
          repoUrl: t.String({ minLength: 1, maxLength: 512 }),
          baseCommit: t.String({ minLength: 40, maxLength: 64 }),
          diff: t.String({ minLength: 1 }),
          diffTruncated: t.Optional(t.Boolean()),
          changedFiles: t.Optional(t.Array(t.String(), { maxItems: 5000 })),
          vibeId: t.Optional(t.Union([t.String(), t.Null()])),
          createdByUserId: t.Optional(t.Union([t.String(), t.Null()])),
        }),
      },
    )
    .post("/lanes/recover", () => lanes.recover())
    .post(
      "/lanes/prune",
      ({ body }) => lanes.prune({ dryRun: body?.dryRun === true }),
      {
        body: t.Optional(t.Object({ dryRun: t.Optional(t.Boolean()) })),
      },
    )
    .get(
      "/lanes/:id/diff",
      async ({ params, query, set }) => {
        try {
          const maxBytes = query.maxBytes
            ? Number.parseInt(query.maxBytes, 10)
            : undefined;
          return await lanes.diff(params.id, {
            maxBytes:
              maxBytes !== undefined && Number.isFinite(maxBytes)
                ? maxBytes
                : undefined,
          });
        } catch (err) {
          return laneErrorResponse(err, set);
        }
      },
      {
        params: t.Object({ id: t.String() }),
        query: t.Object({ maxBytes: t.Optional(t.String()) }),
      },
    )
    .post(
      "/lanes/:id/setup",
      async ({ params, set }) => {
        try {
          const lane = await lanes.rerunSetup(
            params.id,
            await laneSetupCommandsAllowed(hostServices),
          );
          set.status = 202;
          return lanes.view(lane);
        } catch (err) {
          return laneErrorResponse(err, set);
        }
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/lanes/:id/push-trace-notes",
      async ({ params, body, set }) => {
        const lane = laneDb.getById(params.id);
        if (!lane || lane.status === "finished") {
          set.status = 404;
          return {
            error: "Lane not found or finished",
            code: "LANE_NOT_FOUND",
            nextStep: "Push trace notes from an active lane.",
          };
        }
        const remote = body?.remote ?? "origin";
        if (!REMOTE_NAME_RE.test(remote)) {
          set.status = 400;
          return {
            error: "Not a valid remote name",
            code: "BAD_REMOTE",
            nextStep: "Use the name of a configured remote, such as origin.",
          };
        }
        const has = await git(
          ["show-ref", "--verify", "--quiet", TRACE_NOTES_REF],
          lane.worktreePath,
        );
        if (has.code !== 0) {
          set.status = 409;
          return {
            error: "This repository has no commit trace notes yet",
            code: "NO_TRACE_NOTES",
            nextStep:
              "Turn on 'Link commits to AI sessions' for the vibe and commit in the lane first.",
          };
        }
        const push = await git(
          ["push", remote, `${TRACE_NOTES_REF}:${TRACE_NOTES_REF}`],
          lane.worktreePath,
        );
        hostServices?.audit?.emit("ai.lane.trace_notes_pushed", {
          laneId: lane.id,
          remote,
          ok: push.code === 0,
        });
        if (push.code !== 0) {
          set.status = 502;
          return {
            error: "git push of the trace notes failed",
            code: "PUSH_FAILED",
            detail: push.stderr.trim().slice(0, 500),
            nextStep:
              "Check that you can push to the remote from this machine, then try again.",
          };
        }
        return { pushed: true, remote, ref: TRACE_NOTES_REF };
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Optional(t.Object({ remote: t.Optional(t.String()) })),
      },
    );
}
