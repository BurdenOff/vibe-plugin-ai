/**
 * BOFF-23752 and BOFF-23758: overlap and tracking fields of the lane routes,
 * and the explicit push of trace notes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { LaneDatabase } from "../../db/lanes.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createLaneRoutes } from "../../routes/lanes.js";
import { TRACE_NOTES_REF } from "../../services/commit-trace-format.js";
import {
  LaneInspector,
  LaneTracker,
  LocalOverlapService,
} from "../../services/lane-tracking.js";
import { LaneService, runGit } from "../../services/lanes.js";
import { createMockStorage } from "../helpers/mock-storage.js";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;
let remote: string;

beforeEach(async () => {
  tmp = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "vibe-lane-trk-routes-")),
  );
  repo = path.join(tmp, "repo");
  remote = path.join(tmp, "remote.git");
  mkdirSync(repo);
  await git(["init", "-q", "--bare", remote], tmp);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "lanes@test.invalid"], repo);
  await git(["config", "user.name", "Lanes Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  await git(["remote", "add", "origin", remote], repo);
  writeFileSync(path.join(repo, "README.md"), "a\n");
  await git(["add", "."], repo);
  await git(["commit", "-q", "-m", "init"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function harness(opts: { overlaps?: boolean; tracker?: boolean } = {}) {
  const storage = createMockStorage();
  const laneDb = new LaneDatabase(storage);
  const sessionDb = new SessionDatabase(storage);
  await Promise.all([laneDb.hydrate(), sessionDb.hydrate()]);
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
  });
  const overlaps = new LocalOverlapService(laneDb, new LaneInspector());
  const tracker = new LaneTracker({ laneDb, sessionDb, bridge: () => null });
  const audit: string[] = [];
  const app = createLaneRoutes({
    laneDb,
    lanes,
    sessionDb,
    hostServices: { audit: { emit: (e: string) => audit.push(e) } },
    ...(opts.overlaps === false ? {} : { overlaps: () => overlaps }),
    ...(opts.tracker === false ? {} : { tracker: () => tracker }),
  });
  return { app, lanes, laneDb, tracker, audit };
}

const req = (url: string, init?: RequestInit) =>
  new Request(`http://local${url}`, init);
const post = (url: string, body?: unknown) =>
  req(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe("GET /lanes with overlaps", () => {
  it("adds each lane's overlaps and the check state", async () => {
    const h = await harness();
    const a = await h.lanes.create({ repoPath: repo, name: "A", vibeId: "v" });
    const b = await h.lanes.create({ repoPath: repo, name: "B", vibeId: "v" });
    writeFileSync(path.join(a.worktreePath, "README.md"), "x\n");
    writeFileSync(path.join(b.worktreePath, "README.md"), "y\n");
    const res = await h.app.handle(req("/lanes"));
    const body = (await res.json()) as {
      items: Array<{
        id: string;
        overlaps: Array<{ laneId: string; paths: string[] }>;
        overlapPartial: boolean;
      }>;
      overlapCheck: { state: string };
      tracking: { remoteOverlap: string } | null;
    };
    expect(body.overlapCheck.state).toBe("ok");
    const itemA = body.items.find((i) => i.id === a.id);
    expect(itemA?.overlaps[0]).toMatchObject({
      laneId: b.id,
      paths: ["README.md"],
    });
    expect(itemA?.overlapPartial).toBe(false);
    expect(body.tracking?.remoteOverlap).toBe("off");

    const direct = (await (
      await h.app.handle(req("/lanes/overlaps"))
    ).json()) as { byLane: Record<string, unknown> };
    expect(Object.keys(direct.byLane).sort()).toEqual([a.id, b.id].sort());
  });

  it("says unavailable without an overlap service, never clear", async () => {
    const h = await harness({ overlaps: false, tracker: false });
    await h.lanes.create({ repoPath: repo, name: "A", vibeId: "v" });
    const body = (await (await h.app.handle(req("/lanes"))).json()) as {
      overlapCheck: { state: string };
      tracking: unknown;
    };
    expect(body.overlapCheck.state).toBe("unavailable");
    expect(body.tracking).toBeNull();
    const tracking = (await (
      await h.app.handle(req("/lanes/tracking"))
    ).json()) as { supported: boolean };
    expect(tracking.supported).toBe(false);
  });

  it("clears the warning when a lane finishes", async () => {
    const h = await harness();
    const a = await h.lanes.create({ repoPath: repo, name: "A", vibeId: "v" });
    const b = await h.lanes.create({ repoPath: repo, name: "B", vibeId: "v" });
    writeFileSync(path.join(a.worktreePath, "README.md"), "x\n");
    writeFileSync(path.join(b.worktreePath, "README.md"), "y\n");
    await h.app.handle(req("/lanes"));
    const first = (await (
      await h.app.handle(post(`/lanes/${b.id}/finish`, {}))
    ).json()) as { confirm?: string };
    const done = await h.app.handle(
      post(`/lanes/${b.id}/finish`, { confirm: first.confirm }),
    );
    expect(done.status).toBe(200);
    const body = (await (await h.app.handle(req("/lanes"))).json()) as {
      items: Array<{ id: string; overlaps: unknown[] }>;
    };
    expect(body.items.find((i) => i.id === a.id)?.overlaps).toEqual([]);
  });
});

describe("GET /lanes/tracking", () => {
  it("reports the tracker state", async () => {
    const h = await harness();
    const body = (await (
      await h.app.handle(req("/lanes/tracking"))
    ).json()) as {
      supported: boolean;
      tracking: { remoteOverlap: string; commitTrace: { tracedToday: number } };
    };
    expect(body.supported).toBe(true);
    expect(body.tracking.remoteOverlap).toBe("off");
    expect(body.tracking.commitTrace.tracedToday).toBe(0);
  });
});

describe("POST /lanes/:id/push-trace-notes", () => {
  it("refuses unknown lanes, bad remotes and repositories without notes", async () => {
    const h = await harness();
    expect(
      (await h.app.handle(post("/lanes/nope/push-trace-notes", {}))).status,
    ).toBe(404);
    const a = await h.lanes.create({ repoPath: repo, name: "A", vibeId: "v" });
    const bad = await h.app.handle(
      post(`/lanes/${a.id}/push-trace-notes`, { remote: "--upload-pack=x" }),
    );
    expect(bad.status).toBe(400);
    const none = await h.app.handle(
      post(`/lanes/${a.id}/push-trace-notes`, {}),
    );
    expect(none.status).toBe(409);
    expect(((await none.json()) as { code: string }).code).toBe(
      "NO_TRACE_NOTES",
    );
  });

  it("pushes only the notes ref, only on request, and audits it", async () => {
    const h = await harness();
    const a = await h.lanes.create({ repoPath: repo, name: "A", vibeId: "v" });
    await git(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "add", "-m", "{}", "HEAD"],
      a.worktreePath,
    );
    expect((await runGit(["show-ref", TRACE_NOTES_REF], remote)).code).not.toBe(
      0,
    );
    const res = await h.app.handle(post(`/lanes/${a.id}/push-trace-notes`, {}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      pushed: true,
      remote: "origin",
      ref: TRACE_NOTES_REF,
    });
    expect((await runGit(["show-ref", TRACE_NOTES_REF], remote)).code).toBe(0);
    expect(h.audit).toContain("ai.lane.trace_notes_pushed");
  });

  it("explains a failed push", async () => {
    const h = await harness();
    const a = await h.lanes.create({ repoPath: repo, name: "A", vibeId: "v" });
    await git(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "add", "-m", "{}", "HEAD"],
      a.worktreePath,
    );
    const res = await h.app.handle(
      post(`/lanes/${a.id}/push-trace-notes`, { remote: "missing" }),
    );
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("PUSH_FAILED");
  });
});
