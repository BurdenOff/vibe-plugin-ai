/**
 * BOFF-23754: proof pack routes, and "Finish lane" asking for a current pack
 * when the vibe has checks.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Elysia } from "elysia";
import { LaneDatabase } from "../../db/lanes.js";
import { ProofPackDatabase, ProofSettingsDatabase } from "../../db/proof.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createLaneRoutes } from "../../routes/lanes.js";
import { createProofRoutes, proofErrorResponse } from "../../routes/proof.js";
import { LaneService, runGit } from "../../services/lanes.js";
import { ProofService } from "../../services/proof.js";
import { createMockStorage } from "../helpers/mock-storage.js";

const BUN = JSON.stringify(process.execPath);

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-proof-routes-")));
  repo = path.join(tmp, "repo");
  await git(["init", "-q", "-b", "main", repo], tmp);
  await git(["config", "user.email", "proof@test.invalid"], repo);
  await git(["config", "user.name", "Proof Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  await git(["add", "a.txt"], repo);
  await git(["commit", "-q", "-m", "init"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Handler {
  handle(request: Request): Promise<Response>;
}

async function harness(): Promise<{
  app: Handler;
  proof: ProofService;
  lanes: LaneService;
  laneId: string;
  worktree: string;
}> {
  const storage = createMockStorage();
  const laneDb = new LaneDatabase(storage);
  const sessionDb = new SessionDatabase(storage);
  const settingsDb = new ProofSettingsDatabase(storage);
  const packDb = new ProofPackDatabase(storage);
  await Promise.all([
    laneDb.hydrate(),
    sessionDb.hydrate(),
    settingsDb.hydrate(),
    packDb.hydrate(),
  ]);
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
  });
  const proof = new ProofService({
    settingsDb,
    packDb,
    laneDb,
    env: () => ({ PATH: process.env["PATH"] }),
  });
  const lane = await lanes.create({
    repoPath: repo,
    name: "routes",
    vibeId: "vibe-1",
    createdByUserId: null,
  });
  const app = new Elysia()
    .use(createLaneRoutes({ laneDb, lanes, sessionDb, proof }))
    .use(createProofRoutes({ proof }));
  return {
    app,
    proof,
    lanes,
    laneId: lane.id,
    worktree: lane.worktreePath,
  };
}

async function call(
  app: Handler,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app.handle(
    new Request(`http://local${url}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

describe("proof routes", () => {
  it("reads default settings with the limits", async () => {
    const { app } = await harness();
    const r = await call(app, "GET", "/proof/settings?vibeId=vibe-1");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      vibeId: "vibe-1",
      checks: [],
      retentionDays: 30,
      requireBeforeFinish: true,
      limits: { maxChecks: 10, maxTimeoutSec: 1800 },
    });
  });

  it("saves checks and explains a refusal", async () => {
    const { app } = await harness();
    const bad = await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [{ name: "Both", command: "bun run build && bun test" }],
    });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({
      code: "PROOF_INVALID_SETTINGS",
      checkIndex: 0,
    });
    expect(String(bad.json["nextStep"])).toContain("own check");

    const ok = await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [{ name: "Test", command: "bun test", timeoutSec: 120 }],
      retentionDays: 14,
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({
      retentionDays: 14,
      checks: [{ name: "Test", argv: ["bun", "test"], timeoutSec: 120 }],
    });
  });

  it("runs checks, lists and reads packs, and finishes the lane", async () => {
    const { app, proof, laneId, worktree } = await harness();
    await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "console.log('ok')"` }],
    });

    const refused = await call(app, "POST", `/lanes/${laneId}/finish`, {});
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({
      code: "LANE_CHECKS_NOT_RUN",
      checks: 1,
    });
    expect(existsSync(worktree)).toBe(true);

    const started = await call(app, "POST", "/proof/runs", { laneId });
    expect(started.status).toBe(202);
    const id = String(started.json["id"]);
    await proof.waitFor(id);

    const one = await call(app, "GET", `/proof/packs/${id}`);
    expect(one.json).toMatchObject({
      status: "passed",
      passed: true,
      freshness: "current",
    });
    const list = await call(
      app,
      "GET",
      `/proof/packs?laneId=${laneId}&limit=5`,
    );
    expect(list.json["total"]).toBe(1);

    const finished = await call(app, "POST", `/lanes/${laneId}/finish`, {});
    expect(finished.status).toBe(200);
    expect(finished.json["proofPackId"]).toBe(id);
    expect(existsSync(worktree)).toBe(false);
  });

  it("finishes without checks when asked, and records them as skipped", async () => {
    const { app, laneId } = await harness();
    await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: "ok" }],
    });
    const finished = await call(app, "POST", `/lanes/${laneId}/finish`, {
      skipChecks: true,
    });
    expect(finished.status).toBe(200);
    const pack = await call(
      app,
      "GET",
      `/proof/packs/${String(finished.json["proofPackId"])}`,
    );
    expect(pack.json).toMatchObject({
      status: "skipped",
      passed: false,
      trigger: "finish_without_checks",
    });
  });

  it("keeps the contract the bake-off uses (BOFF-23751)", async () => {
    // src/services/bakeoff.ts calls these routes in-process: a missing
    // vibe check answers PROOF_NO_CHECKS, a start answers 202 with an id,
    // and a pack read carries `status` and a boolean `passed`.
    const { app, proof, laneId } = await harness();
    const none = await call(app, "POST", "/proof/runs", { laneId });
    expect(none.json["code"]).toBe("PROOF_NO_CHECKS");

    await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [{ name: "Fail", command: `${BUN} -e "process.exit(3)"` }],
    });
    const started = await call(app, "POST", "/proof/runs", { laneId });
    expect(started.status).toBe(202);
    expect(typeof started.json["id"]).toBe("string");
    const id = String(started.json["id"]);
    await proof.waitFor(id);
    const read = await call(app, "GET", `/proof/packs/${id}`);
    expect(read.status).toBe(200);
    expect(read.json["status"]).toBe("failed");
    expect(read.json["passed"]).toBe(false);
  });

  it("gates the finish route only; LaneService.finish (the bake-off fallback without routes) is not gated", async () => {
    const { app, lanes, laneId, worktree } = await harness();
    await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "0"` }],
    });
    const refused = await call(app, "POST", `/lanes/${laneId}/finish`, {});
    expect(refused.json["code"]).toBe("LANE_CHECKS_NOT_RUN");
    const result = await lanes.finish(laneId);
    expect(result.lane.status).toBe("finished");
    expect(existsSync(worktree)).toBe(false);
  });

  it("answers unknown packs and lanes with a next step", async () => {
    const { app } = await harness();
    const pack = await call(app, "GET", "/proof/packs/nope");
    expect(pack.status).toBe(404);
    expect(pack.json["code"]).toBe("PROOF_PACK_NOT_FOUND");
    const cancel = await call(app, "POST", "/proof/packs/nope/cancel");
    expect(cancel.status).toBe(404);
    const run = await call(app, "POST", "/proof/runs", { laneId: "nope" });
    expect(run.status).toBe(404);
    expect(run.json["code"]).toBe("PROOF_LANE_NOT_FOUND");
  });

  it("cancels a running pack", async () => {
    const { app, laneId } = await harness();
    await call(app, "POST", "/proof/settings", {
      vibeId: "vibe-1",
      checks: [
        { name: "Wait", command: `${BUN} -e "setTimeout(() => {}, 30000)"` },
      ],
    });
    const started = await call(app, "POST", "/proof/runs", { laneId });
    const again = await call(app, "POST", "/proof/runs", { laneId });
    expect(again.status).toBe(409);
    expect(again.json["code"]).toBe("PROOF_RUN_ACTIVE");
    const cancelled = await call(
      app,
      "POST",
      `/proof/packs/${String(started.json["id"])}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.json["status"]).toBe("cancelled");
  });

  it("rethrows errors that are not refusals", () => {
    expect(() => proofErrorResponse(new Error("boom"), {})).toThrow("boom");
  });
});
