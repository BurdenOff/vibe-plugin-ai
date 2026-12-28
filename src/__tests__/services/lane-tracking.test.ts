/**
 * BOFF-23752 and BOFF-23758: overlap warnings between lanes and commit
 * traces, with real `git` in temporary folders and a fake agent bridge.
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
import { LaneDatabase, type LaneRecord } from "../../db/lanes.js";
import { SessionDatabase } from "../../db/sessions.js";
import {
  TRACE_NOTES_REF,
  parseTraceNote,
} from "../../services/commit-trace-format.js";
import { repoKeyFor } from "../../services/lane-overlaps.js";
import {
  COMMIT_TRACE_DAILY_LIMIT,
  LaneInspector,
  LaneTracker,
  LocalOverlapService,
  TRACKING_COMMANDS,
  type TrackingResponse,
  isTrackingBridge,
  parseTrackingSettings,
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
let laneDb: LaneDatabase;
let sessionDb: SessionDatabase;
let lanes: LaneService;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-lane-track-")));
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "lanes@test.invalid"], repo);
  await git(["config", "user.name", "Lanes Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  await git(["remote", "add", "origin", "git@github.com:Org/Repo.git"], repo);
  writeFileSync(path.join(repo, "README.md"), "base\n");
  writeFileSync(path.join(repo, "bun.lock"), "{}\n");
  await git(["add", "."], repo);
  await git(["commit", "-q", "-m", "init"], repo);
  const storage = createMockStorage();
  laneDb = new LaneDatabase(storage);
  sessionDb = new SessionDatabase(storage);
  await Promise.all([laneDb.hydrate(), sessionDb.hydrate()]);
  lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
  });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function lane(name: string, vibeId = "vibe-1"): Promise<LaneRecord> {
  const session = await sessionDb.create({
    name,
    agentType: "claude",
    config: { model: "claude-sonnet-4.5", prompt: "secret prompt text" },
  });
  return lanes.create({ repoPath: repo, name, vibeId, sessionId: session.id });
}

function edit(l: LaneRecord, file: string, text = "changed\n"): void {
  const full = path.join(l.worktreePath, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}

// ── Step 1: lanes of one agent ────────────────────────────────────────

describe("LocalOverlapService", () => {
  it("warns both lanes that change the same file, ignores lock files", async () => {
    const a = await lane("Lane A");
    const b = await lane("Lane B");
    edit(a, "README.md");
    edit(b, "README.md", "other\n");
    edit(a, "bun.lock", '{ "a": 1 }\n');
    edit(b, "bun.lock", '{ "b": 1 }\n');
    edit(a, "src/only-a.ts");
    const svc = new LocalOverlapService(laneDb, new LaneInspector());
    const r = await svc.overlaps();
    expect(r.state).toBe("ok");
    expect(r.byLane[a.id]).toEqual([
      {
        laneId: b.id,
        name: "Lane B",
        branch: b.branch,
        sessionId: b.sessionId,
        vibeId: "vibe-1",
        paths: ["README.md"],
        count: 1,
      },
    ]);
    expect(r.byLane[b.id]?.[0]?.laneId).toBe(a.id);
  });

  it("counts committed changes and respects .vibe-overlap-ignore", async () => {
    const a = await lane("A");
    const b = await lane("B");
    edit(a, "docs/gen.md");
    edit(b, "docs/gen.md");
    edit(a, "src/shared.ts");
    await git(["add", "."], a.worktreePath);
    await git(["commit", "-q", "-m", "a work"], a.worktreePath);
    edit(b, "src/shared.ts");
    edit(b, ".vibe-overlap-ignore", "docs/\n");
    const svc = new LocalOverlapService(laneDb, new LaneInspector());
    const r = await svc.overlaps();
    expect(r.byLane[b.id]?.[0]?.paths).toEqual(["src/shared.ts"]);
  });

  it("caches for five seconds, and finishing a lane clears both warnings", async () => {
    let t = 1_000_000;
    const a = await lane("A");
    const b = await lane("B");
    edit(a, "README.md");
    edit(b, "README.md");
    const svc = new LocalOverlapService(
      laneDb,
      new LaneInspector(),
      () => new Date(t),
    );
    expect(Object.keys((await svc.overlaps()).byLane)).toHaveLength(2);
    // Revert b's change: within the cache window the old answer stays.
    await git(["checkout", "--", "README.md"], b.worktreePath);
    expect(Object.keys((await svc.overlaps()).byLane)).toHaveLength(2);
    t += 6_000;
    expect((await svc.overlaps()).byLane).toEqual({});
    edit(b, "README.md");
    svc.invalidate();
    expect(Object.keys((await svc.overlaps()).byLane)).toHaveLength(2);
    const fin = await lanes
      .finish(b.id, {})
      .catch(async (err: { body?: { confirm?: string } } & Error) => {
        const code = (
          err as unknown as { toBody(): { confirm?: string } }
        ).toBody().confirm;
        return lanes.finish(b.id, { confirm: code });
      });
    expect(fin.lane.status).toBe("finished");
    svc.invalidate();
    expect((await svc.overlaps()).byLane).toEqual({});
  });

  it("says unavailable, not clear, when no lane can be read", async () => {
    const a = await lane("A");
    const broken = new LaneInspector(async () => ({
      code: 128,
      stdout: "",
      stderr: "boom",
    }));
    const svc = new LocalOverlapService(laneDb, broken);
    const r = await svc.overlaps();
    expect(r.state).toBe("unavailable");
    void a;
  });
});

// ── Steps 2 and 3: reports to the service ─────────────────────────────

interface Sent {
  command: string;
  payload: Record<string, unknown>;
}

function fakeBridge(opts: {
  settings?: Record<string, unknown> | null;
  connected?: boolean;
  fail?: Set<string>;
}) {
  const sent: Sent[] = [];
  const bridge = {
    isConnected: () => opts.connected ?? true,
    async trackingRequest(
      command: string,
      payload: unknown,
    ): Promise<TrackingResponse> {
      sent.push({ command, payload: payload as Record<string, unknown> });
      if (opts.fail?.has(command))
        return { ok: false, error: { code: "UNAVAILABLE" } };
      if (command === TRACKING_COMMANDS.settings) {
        return opts.settings === null
          ? { ok: true, result: { nonsense: true } }
          : { ok: true, result: opts.settings };
      }
      return { ok: true, result: { accepted: 1 } };
    },
  };
  return { bridge, sent };
}

const SALT = "ws-salt-0001";

function settingsFor(
  vibes: Record<
    string,
    { overlapSharing?: boolean; commitTrace?: boolean; ignore?: string[] }
  >,
) {
  return { salt: SALT, agentId: "agent-42", vibes };
}

describe("parseTrackingSettings / isTrackingBridge", () => {
  it("accepts only a well-formed answer and defaults choices to off", () => {
    expect(parseTrackingSettings(null)).toBeNull();
    expect(parseTrackingSettings({ salt: "short", vibes: {} })).toBeNull();
    expect(parseTrackingSettings({ salt: SALT })).toBeNull();
    expect(
      parseTrackingSettings({
        salt: SALT,
        agentId: "bad id!",
        vibes: { v: { overlapSharing: "yes", ignore: ["a", 1] }, w: null },
      }),
    ).toEqual({
      salt: SALT,
      agentId: null,
      vibes: {
        v: { overlapSharing: false, commitTrace: false, ignore: ["a"] },
      },
    });
  });

  it("recognises the agent's bridge only with trackingRequest", () => {
    expect(isTrackingBridge(null)).toBe(false);
    expect(isTrackingBridge({ isConnected: () => true })).toBe(false);
    expect(
      isTrackingBridge({
        isConnected: () => true,
        trackingRequest: async () => ({}),
      }),
    ).toBe(true);
  });
});

describe("LaneTracker overlap reports", () => {
  it("sends nothing but the settings question while the vibe has not opted in", async () => {
    const a = await lane("A");
    edit(a, "README.md");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({ "vibe-1": {} }),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    await tracker.tick();
    expect(sent.map((s) => s.command)).toEqual([TRACKING_COMMANDS.settings]);
    expect(JSON.stringify(sent)).not.toContain("README");
    expect(tracker.getStatus().remoteOverlap).toBe("off");
  });

  it("reports paths, salted repo key and base only, then only on change or heartbeat", async () => {
    let t = Date.parse("2026-12-27T10:00:00Z");
    const a = await lane("Lane A");
    edit(a, "README.md", "my secret file content\n");
    edit(a, "bun.lock", "{}{}\n");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({
        "vibe-1": { overlapSharing: true, ignore: ["*.tmp"] },
      }),
    });
    edit(a, "notes.tmp");
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
      now: () => new Date(t),
    });
    await tracker.tick();
    const reports = () =>
      sent.filter((s) => s.command === TRACKING_COMMANDS.overlapReport);
    expect(reports()).toHaveLength(1);
    const report = reports()[0]?.payload as {
      lanes: Array<Record<string, unknown>>;
      ended: string[];
    };
    expect(report.lanes[0]).toEqual({
      laneId: a.id,
      name: "Lane A",
      branch: a.branch,
      sessionId: a.sessionId,
      vibeId: "vibe-1",
      repoKey: repoKeyFor(SALT, "github.com/org/repo"),
      baseSha: a.baseSha,
      paths: ["README.md"],
      partial: false,
    });
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain("secret file content");
    expect(wire).not.toContain("github.com");
    expect(wire).not.toContain(tmp);
    expect(tracker.getStatus().remoteOverlap).toBe("on");
    expect(tracker.getStatus().reportedLanes).toEqual([a.id]);

    // Within five seconds: nothing, even after a change.
    edit(a, "src/new.ts");
    t += 2_000;
    await tracker.tick();
    expect(reports()).toHaveLength(1);
    // After five seconds the changed set goes out.
    t += 4_000;
    await tracker.tick();
    expect(reports()).toHaveLength(2);
    // Unchanged: nothing until the heartbeat.
    t += 10_000;
    await tracker.tick();
    expect(reports()).toHaveLength(2);
    t += 61_000;
    await tracker.tick();
    expect(reports()).toHaveLength(3);
  });

  it("clears a finished lane and stops for a vibe that turned sharing off", async () => {
    let t = Date.parse("2026-12-27T10:00:00Z");
    const a = await lane("A");
    const b = await lane("B", "vibe-2");
    edit(a, "README.md");
    edit(b, "README.md");
    const settings = settingsFor({
      "vibe-1": { overlapSharing: true },
      "vibe-2": { overlapSharing: true },
    });
    const { bridge, sent } = fakeBridge({ settings });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
      now: () => new Date(t),
    });
    await tracker.tick();
    tracker.laneEnded(a.id);
    t += 6_000;
    await tracker.tick();
    const last = sent
      .filter((s) => s.command === TRACKING_COMMANDS.overlapReport)
      .at(-1)?.payload as { ended: string[] };
    expect(last.ended).toEqual([a.id]);
    // vibe-2 opts out: its lane is ended at the next report.
    settings.vibes["vibe-2"] = { overlapSharing: false };
    t += 61_000;
    await tracker.tick();
    const after = sent
      .filter((s) => s.command === TRACKING_COMMANDS.overlapReport)
      .at(-1)?.payload as { lanes: Array<{ laneId: string }>; ended: string[] };
    expect(after.ended).toContain(b.id);
    expect(after.lanes.map((l) => l.laneId)).not.toContain(b.id);
  });

  it("shows agent-too-old, unavailable or off, never a false clear", async () => {
    const a = await lane("A");
    edit(a, "README.md");
    const old = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => ({ isConnected: () => true }),
    });
    await old.tick();
    expect(old.getStatus().remoteOverlap).toBe("agent-too-old");

    const bad = fakeBridge({ settings: null });
    const t1 = new LaneTracker({ laneDb, sessionDb, bridge: () => bad.bridge });
    await t1.tick();
    expect(t1.getStatus().remoteOverlap).toBe("unavailable");

    const refused = fakeBridge({
      settings: settingsFor({ "vibe-1": { overlapSharing: true } }),
      fail: new Set([TRACKING_COMMANDS.overlapReport]),
    });
    const t2 = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => refused.bridge,
    });
    await t2.tick();
    expect(t2.getStatus().remoteOverlap).toBe("unavailable");

    const offline = fakeBridge({ settings: settingsFor({}), connected: false });
    const t3 = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => offline.bridge,
    });
    await t3.tick();
    expect(offline.sent).toHaveLength(0);
  });

  it("counts a file that is staged but restored on disk", async () => {
    const a = await lane("A");
    edit(a, "src/staged.ts", "new\n");
    await git(["add", "src/staged.ts"], a.worktreePath);
    await git(["rm", "-q", "--cached", "README.md"], a.worktreePath);
    const inspector = new LaneInspector();
    const paths = await inspector.changedPaths(a);
    expect(paths).toContain("src/staged.ts");
    // README.md is still on disk unchanged but removed from the index.
    expect(paths).toContain("README.md");
  });

  it("says unavailable for an opted-in lane Git cannot read", async () => {
    const a = await lane("A");
    edit(a, "README.md");
    const { bridge } = fakeBridge({
      settings: settingsFor({ "vibe-1": { overlapSharing: true } }),
    });
    const inspector = new LaneInspector();
    inspector.changedPaths = async () => null;
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      inspector,
      bridge: () => bridge,
    });
    await tracker.tick();
    const status = tracker.getStatus();
    expect(status.remoteOverlap).toBe("unavailable");
    expect(status.unavailableLanes).toEqual([a.id]);
  });

  it("is off with no lanes, and throws never", async () => {
    const { bridge, sent } = fakeBridge({ settings: settingsFor({}) });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    await tracker.tick();
    expect(sent).toHaveLength(0);
    expect(tracker.getStatus().remoteOverlap).toBe("off");
    const throwing = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => {
        throw new Error("host gone");
      },
    });
    await lane("A");
    await throwing.tick();
    throwing.start(60_000);
    throwing.stop();
  });
});

describe("LaneTracker commit traces", () => {
  it("notes and reports each new lane commit with ids only, once", async () => {
    let t = Date.parse("2026-12-27T10:00:00Z");
    const a = await lane("A");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({ "vibe-1": { commitTrace: true } }),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
      toolVersion: "2026.1227.1",
      now: () => new Date(t),
    });
    await tracker.tick();
    expect(
      sent.filter((s) => s.command === TRACKING_COMMANDS.commitReport),
    ).toHaveLength(0);

    edit(a, "src/feature.ts");
    await git(["add", "."], a.worktreePath);
    await git(["commit", "-q", "-m", "feature"], a.worktreePath);
    const sha = await git(["rev-parse", "HEAD"], a.worktreePath);
    t += 10_000;
    await tracker.tick();

    const noteText = await git(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "show", sha],
      a.worktreePath,
    );
    expect(noteText).not.toContain("secret prompt text");
    expect(noteText).not.toContain("Lanes Test");
    const note = parseTraceNote(noteText);
    expect(note).toMatchObject({
      sha,
      sessionId: a.sessionId,
      laneId: a.id,
      agentId: "agent-42",
      vibeId: "vibe-1",
      harness: "claude",
      model: "claude-sonnet-4.5",
    });
    const reports = sent.filter(
      (s) => s.command === TRACKING_COMMANDS.commitReport,
    );
    expect(reports).toHaveLength(1);
    const commit = (
      reports[0]?.payload as { commits: Array<Record<string, unknown>> }
    ).commits[0];
    expect(commit).toMatchObject({
      sha,
      laneId: a.id,
      sessionId: a.sessionId,
      repoKey: repoKeyFor(SALT, "github.com/org/repo"),
      harness: "claude",
      model: "claude-sonnet-4.5",
    });
    expect(JSON.stringify(reports)).not.toContain("secret prompt");
    expect(tracker.getStatus().commitTrace.tracedToday).toBe(1);

    // Nothing new: nothing sent again.
    t += 10_000;
    await tracker.tick();
    expect(
      sent.filter((s) => s.command === TRACKING_COMMANDS.commitReport),
    ).toHaveLength(1);

    // notes.rewriteRef lets an amend carry the note to the new commit.
    expect(
      await git(["config", "--get-all", "notes.rewriteRef"], a.worktreePath),
    ).toContain(TRACE_NOTES_REF);
    await git(
      ["commit", "-q", "--amend", "-m", "feature (amended)"],
      a.worktreePath,
    );
    const amended = await git(["rev-parse", "HEAD"], a.worktreePath);
    // Git copied the old note, which still names the old commit.
    expect(
      parseTraceNote(
        await git(
          ["notes", `--ref=${TRACE_NOTES_REF}`, "show", amended],
          a.worktreePath,
        ),
      )?.sha,
    ).toBe(sha);
    // The next look rewrites it for the amended commit and reports that.
    t += 10_000;
    await tracker.tick();
    const amendedNote = parseTraceNote(
      await git(
        ["notes", `--ref=${TRACE_NOTES_REF}`, "show", amended],
        a.worktreePath,
      ),
    );
    expect(amendedNote).toMatchObject({ sha: amended, sessionId: a.sessionId });
    const after = sent.filter(
      (s) => s.command === TRACKING_COMMANDS.commitReport,
    );
    expect(after).toHaveLength(2);
    expect(
      (after[1]?.payload as { commits: Array<{ sha: string }> }).commits.map(
        (c) => c.sha,
      ),
    ).toEqual([amended]);
    // Looking again sends nothing new.
    t += 10_000;
    await tracker.tick();
    expect(
      sent.filter((s) => s.command === TRACKING_COMMANDS.commitReport),
    ).toHaveLength(2);
  });

  it("traces a rebased lane commit, never the main commits it was rebased onto", async () => {
    const a = await lane("A");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({ "vibe-1": { commitTrace: true } }),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    edit(a, "lane.ts");
    await git(["add", "."], a.worktreePath);
    await git(["commit", "-q", "-m", "lane work"], a.worktreePath);
    await tracker.tick();
    writeFileSync(path.join(repo, "main.txt"), "main\n");
    await git(["add", "."], repo);
    await git(["commit", "-q", "-m", "main moves on"], repo);
    const mainSha = await git(["rev-parse", "HEAD"], repo);
    await git(["rebase", "-q", "main"], a.worktreePath);
    const rebased = await git(["rev-parse", "HEAD"], a.worktreePath);
    await tracker.tick();
    const reported = sent
      .filter((s) => s.command === TRACKING_COMMANDS.commitReport)
      .flatMap((s) =>
        (s.payload as { commits: Array<{ sha: string }> }).commits.map(
          (c) => c.sha,
        ),
      );
    expect(reported).toContain(rebased);
    expect(reported).not.toContain(mainSha);
    expect(
      (
        await runGit(
          ["notes", `--ref=${TRACE_NOTES_REF}`, "show", mainSha],
          a.worktreePath,
        )
      ).code,
    ).not.toBe(0);
    expect(
      parseTraceNote(
        await git(
          ["notes", `--ref=${TRACE_NOTES_REF}`, "show", rebased],
          a.worktreePath,
        ),
      )?.sha,
    ).toBe(rebased);
  });

  it("leaves a merged outside commit and the merge commit without a trace", async () => {
    const a = await lane("A");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({ "vibe-1": { commitTrace: true } }),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    await tracker.tick();
    // A colleague's branch, merged into the lane.
    await git(["checkout", "-q", "-b", "colleague"], repo);
    writeFileSync(path.join(repo, "theirs.txt"), "theirs\n");
    await git(["add", "."], repo);
    await git(["commit", "-q", "-m", "colleague work"], repo);
    const theirs = await git(["rev-parse", "HEAD"], repo);
    await git(["checkout", "-q", "main"], repo);
    edit(a, "mine.ts");
    await git(["add", "."], a.worktreePath);
    await git(["commit", "-q", "-m", "my work"], a.worktreePath);
    const mine = await git(["rev-parse", "HEAD"], a.worktreePath);
    await git(
      ["merge", "-q", "--no-ff", "-m", "merge colleague", "colleague"],
      a.worktreePath,
    );
    const merge = await git(["rev-parse", "HEAD"], a.worktreePath);
    await tracker.tick();
    const reported = sent
      .filter((s) => s.command === TRACKING_COMMANDS.commitReport)
      .flatMap((s) =>
        (s.payload as { commits: Array<{ sha: string }> }).commits.map(
          (c) => c.sha,
        ),
      );
    expect(reported).toEqual([mine]);
    for (const sha of [theirs, merge]) {
      expect(
        (
          await runGit(
            ["notes", `--ref=${TRACE_NOTES_REF}`, "show", sha],
            a.worktreePath,
          )
        ).code,
      ).not.toBe(0);
    }
    await git(["branch", "-D", "colleague"], repo);
  });

  it("traces more than one tick's worth of commits oldest first, none lost", async () => {
    const a = await lane("A");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({ "vibe-1": { commitTrace: true } }),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    await tracker.tick();
    const made: string[] = [];
    for (let i = 0; i < 105; i++) {
      await git(
        ["commit", "-q", "--allow-empty", "-m", `c${i}`],
        a.worktreePath,
      );
      made.push(await git(["rev-parse", "HEAD"], a.worktreePath));
    }
    await tracker.tick();
    await tracker.tick();
    const reported = sent
      .filter((s) => s.command === TRACKING_COMMANDS.commitReport)
      .flatMap((s) =>
        (s.payload as { commits: Array<{ sha: string }> }).commits.map(
          (c) => c.sha,
        ),
      );
    expect(reported).toEqual(made);
  }, 60_000);

  it("never pushes notes, and a commit outside a lane gets none", async () => {
    const a = await lane("A");
    const { bridge } = fakeBridge({
      settings: settingsFor({ "vibe-1": { commitTrace: true } }),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    writeFileSync(path.join(repo, "main.txt"), "main\n");
    await git(["add", "."], repo);
    await git(["commit", "-q", "-m", "outside"], repo);
    const outside = await git(["rev-parse", "HEAD"], repo);
    edit(a, "x.ts");
    await git(["add", "."], a.worktreePath);
    await git(["commit", "-q", "-m", "inside"], a.worktreePath);
    await tracker.tick();
    const r = await runGit(
      ["notes", `--ref=${TRACE_NOTES_REF}`, "show", outside],
      repo,
    );
    expect(r.code).not.toBe(0);
    // No push config was touched.
    const push = await runGit(
      ["config", "--get-all", "remote.origin.push"],
      repo,
    );
    expect(push.stdout.trim()).toBe("");
  });

  it("retries a refused report once and keeps the note", async () => {
    const a = await lane("A");
    const { bridge, sent } = fakeBridge({
      settings: settingsFor({ "vibe-1": { commitTrace: true } }),
      fail: new Set([TRACKING_COMMANDS.commitReport]),
    });
    const tracker = new LaneTracker({
      laneDb,
      sessionDb,
      bridge: () => bridge,
    });
    edit(a, "x.ts");
    await git(["add", "."], a.worktreePath);
    await git(["commit", "-q", "-m", "inside"], a.worktreePath);
    await tracker.tick();
    expect(
      sent.filter((s) => s.command === TRACKING_COMMANDS.commitReport),
    ).toHaveLength(2);
    expect(tracker.getStatus().commitTrace.lastError).toContain("UNAVAILABLE");
    const sha = await git(["rev-parse", "HEAD"], a.worktreePath);
    expect(
      (
        await runGit(
          ["notes", `--ref=${TRACE_NOTES_REF}`, "show", sha],
          a.worktreePath,
        )
      ).code,
    ).toBe(0);
  });

  it("exposes the daily limit", () => {
    expect(COMMIT_TRACE_DAILY_LIMIT).toBe(2000);
  });
});
