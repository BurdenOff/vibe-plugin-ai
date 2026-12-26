/**
 * BOFF-23750: lane setup files, per-lane diffs and stale-lane pruning,
 * against real `git` in temporary folders.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { LaneDatabase } from "../../db/lanes.js";
import type { CommandRunner } from "../../services/lane-setup.js";
import {
  LaneError,
  LaneService,
  parseNumstat,
  runGit,
  unquoteGitPath,
  type LaneErrorCode,
} from "../../services/lanes.js";
import { createMockStorage } from "../helpers/mock-storage.js";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;
let dataDir: string;
let audit: Array<{ event: string; payload?: Record<string, unknown> }>;
let clock: Date;
const DAY = 24 * 60 * 60 * 1000;

async function makeService(
  overrides: Partial<ConstructorParameters<typeof LaneService>[0]> = {},
): Promise<{ svc: LaneService; db: LaneDatabase }> {
  const db = new LaneDatabase(createMockStorage());
  await db.hydrate();
  const svc = new LaneService({
    db,
    dataDir,
    audit: () => ({
      emit: (event, payload) => audit.push({ event, payload }),
    }),
    env: {},
    freeBytes: () => 100 * 1024 * 1024 * 1024,
    now: () => clock,
    ...overrides,
  });
  return { svc, db };
}

async function expectLaneError(
  p: Promise<unknown>,
  code: LaneErrorCode,
): Promise<LaneError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(LaneError);
    expect((err as LaneError).code).toBe(code);
    return err as LaneError;
  }
  throw new Error(`expected ${code}`);
}

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-lanes-life-")));
  repo = path.join(tmp, "my repo");
  dataDir = path.join(tmp, "data");
  mkdirSync(repo);
  mkdirSync(dataDir);
  audit = [];
  clock = new Date();
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "lanes@test.invalid"], repo);
  await git(["config", "user.name", "Lanes Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(path.join(repo, ".gitignore"), ".env.local\n");
  writeFileSync(path.join(repo, "app.txt"), "one\ntwo\n");
  await git(["add", ".gitignore", "app.txt"], repo);
  await git(["commit", "-q", "-m", "initial"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeSetup(text: string): void {
  writeFileSync(path.join(repo, ".vibe-worktree-setup"), text);
}

// ── Setup ─────────────────────────────────────────────────────────────

describe("lane setup file", () => {
  it("is summarised by inspectRepo and absent without a file", async () => {
    const { svc } = await makeService();
    expect((await svc.inspectRepo(repo)).setup).toBeNull();
    writeSetup("link .env\nrun bun install\n");
    expect((await svc.inspectRepo(repo)).setup).toMatchObject({
      links: 1,
      commands: 1,
    });
  });

  it("leaves a lane without a setup file untouched", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    expect(lane.setup).toBeUndefined();
    expect(audit.some((e) => e.event === "ai.lane.setup")).toBe(false);
  });

  it("links and copies untracked files and keeps them out of the finish guard", async () => {
    writeFileSync(path.join(repo, ".env"), "KEY=1\n");
    writeFileSync(path.join(repo, ".env.local"), "LOCAL=1\n");
    mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "x");
    writeSetup(
      "link .env\nlink node_modules\ncopy .env.local\nrun bun install\n",
    );
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    expect(lane.setup?.status).toBe("done");
    expect(lane.setup?.commandsAllowed).toBe(false);
    expect(lane.setup?.steps.map((s) => s.status)).toEqual([
      "ok",
      "ok",
      "ok",
      "skipped",
    ]);
    expect(lane.setup?.steps[3]?.message).toContain(
      "VIBE_ALLOW_LANE_SETUP_COMMANDS=1",
    );
    const wt = lane.worktreePath;
    expect(readFileSync(path.join(wt, ".env"), "utf8")).toBe("KEY=1\n");
    expect(lstatSync(path.join(wt, "node_modules")).isSymbolicLink()).toBe(
      true,
    );
    expect(lstatSync(path.join(wt, ".env.local")).isSymbolicLink()).toBe(false);
    expect(
      audit.find((e) => e.event === "ai.lane.setup")?.payload,
    ).toMatchObject({
      status: "done",
      ok: 3,
      skipped: 1,
      commandsAllowed: false,
    });

    // The links are not the lane's work: nothing to confirm, finish works,
    // and the main checkout keeps everything the links pointed to.
    const live = await svc.liveStatus(lane);
    expect(live.changedPaths).toEqual([]);
    const done = await svc.finish(lane.id);
    expect(done.discardedFiles).toEqual([]);
    expect(existsSync(wt)).toBe(false);
    expect(readFileSync(path.join(repo, ".env"), "utf8")).toBe("KEY=1\n");
    expect(
      readFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "utf8"),
    ).toBe("x");
  });

  it("runs commands in the lane in order when allowed, with the lane in the environment", async () => {
    writeSetup('run tool first\nrun tool "second arg"\n');
    const calls: Array<{ argv: string[]; cwd: string; branch?: string }> = [];
    const runner: CommandRunner = async (argv, cwd, env) => {
      calls.push({ argv, cwd, branch: env["VIBE_LANE_BRANCH"] });
      return { code: 0, output: `ran ${argv.join(" ")}\n`, timedOut: false };
    };
    const { svc, db } = await makeService({ commandRunner: runner });
    const lane = await svc.create({ repoPath: repo, allowSetupCommands: true });
    expect(lane.setup?.status).toBe("running");
    await svc.waitForSetup(lane.id);
    const after = db.getById(lane.id);
    expect(after?.setup?.status).toBe("done");
    expect(after?.setup?.finishedAt).not.toBeNull();
    expect(after?.setup?.steps.map((s) => [s.status, s.output])).toEqual([
      ["ok", "ran tool first"],
      ["ok", "ran tool second arg"],
    ]);
    expect(calls.map((c) => c.argv)).toEqual([
      ["tool", "first"],
      ["tool", "second arg"],
    ]);
    expect(calls.every((c) => c.cwd === lane.worktreePath)).toBe(true);
    expect(calls[0]?.branch).toBe(lane.branch);
  });

  it("stops after a failed command and explains a time-out", async () => {
    writeSetup("run a\nrun b\nrun c\n");
    let n = 0;
    const runner: CommandRunner = async () => {
      n++;
      return n === 1
        ? { code: 2, output: "boom", timedOut: false }
        : { code: null, output: "", timedOut: true };
    };
    const { svc, db } = await makeService({ commandRunner: runner });
    const lane = await svc.create({ repoPath: repo, allowSetupCommands: true });
    await svc.waitForSetup(lane.id);
    const steps = db.getById(lane.id)?.setup?.steps ?? [];
    expect(db.getById(lane.id)?.setup?.status).toBe("failed");
    expect(steps.map((s) => s.status)).toEqual([
      "failed",
      "skipped",
      "skipped",
    ]);
    expect(steps[0]?.message).toBe("Exited with code 2.");
    expect(steps[1]?.message).toBe("An earlier command failed.");
    expect(n).toBe(1);

    // Run setup again: the second attempt times out.
    n = 1;
    await svc.rerunSetup(lane.id, true);
    await svc.waitForSetup(lane.id);
    const again = db.getById(lane.id)?.setup?.steps ?? [];
    expect(again[0]?.message).toContain("VIBE_AI_LANE_SETUP_TIMEOUT_SEC");
  });

  it("refuses to finish while setup commands run, and stops them on shutdown", async () => {
    writeSetup("run slow\nrun next\n");
    let release: () => void = () => undefined;
    const runner: CommandRunner = (_argv, _cwd, _env, _t, signal) =>
      new Promise((resolve) => {
        release = () => resolve({ code: 0, output: "", timedOut: false });
        signal?.addEventListener("abort", () =>
          resolve({ code: 143, output: "stopped", timedOut: false }),
        );
      });
    const { svc, db } = await makeService({ commandRunner: runner });
    const lane = await svc.create({ repoPath: repo, allowSetupCommands: true });
    await Bun.sleep(20);
    expect(db.getById(lane.id)?.setup?.steps[0]?.status).toBe("running");
    const busy = await expectLaneError(svc.finish(lane.id), "LANE_BUSY");
    expect(busy.message).toContain("setup");
    await expectLaneError(svc.rerunSetup(lane.id, true), "LANE_BUSY");
    await svc.stopSetups();
    const steps = db.getById(lane.id)?.setup?.steps ?? [];
    expect(steps.map((s) => s.status)).toEqual(["failed", "skipped"]);
    expect(steps[1]?.message).toBe(
      "The agent stopped before this command ran.",
    );
    release();
  });

  it("marks a setup cut short by an agent restart as stopped", async () => {
    writeSetup("run a\n");
    const { svc, db } = await makeService({
      commandRunner: () => new Promise(() => undefined),
    });
    const lane = await svc.create({ repoPath: repo, allowSetupCommands: true });
    // A new service over the same records = the agent after a restart.
    const restarted = new LaneService({
      db,
      dataDir,
      env: {},
      freeBytes: () => null,
      now: () => clock,
    });
    await restarted.recover();
    const setup = db.getById(lane.id)?.setup;
    expect(setup?.status).toBe("failed");
    expect(setup?.steps[0]?.message).toContain("agent restart");
  });

  it("re-runs setup only on an open lane of a repository with a setup file", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    await expectLaneError(svc.rerunSetup(lane.id, false), "LANE_NO_SETUP");
    await expectLaneError(svc.rerunSetup("nope", false), "LANE_NOT_FOUND");
    writeFileSync(path.join(repo, ".env"), "A=1");
    writeSetup("link .env\n");
    const again = await svc.rerunSetup(lane.id, false);
    expect(again.setup?.steps[0]?.status).toBe("ok");
    const third = await svc.rerunSetup(lane.id, false);
    expect(third.setup?.steps[0]).toMatchObject({
      status: "skipped",
      message: "Already in the lane.",
    });
  });

  it("records unusable lines as setup errors", async () => {
    writeSetup("link ../outside\n");
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    expect(lane.setup?.status).toBe("failed");
    expect(lane.setup?.errors[0]?.line).toBe(1);
  });
});

// ── Diff ──────────────────────────────────────────────────────────────

describe("LaneService.diff", () => {
  it("shows committed, unstaged and new files against the base", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    const wt = lane.worktreePath;
    writeFileSync(path.join(wt, "app.txt"), "one\ntwo\nthree\n");
    await git(["commit", "-q", "-am", "add three"], wt);
    writeFileSync(path.join(wt, "app.txt"), "ONE\ntwo\nthree\n");
    writeFileSync(path.join(wt, "new file.txt"), "hello\nworld\n");
    // The base moves on: the diff still starts where the lane left it.
    writeFileSync(path.join(repo, "other.txt"), "main moved\n");
    await git(["add", "other.txt"], repo);
    await git(["commit", "-q", "-m", "main moves"], repo);

    const diff = await svc.diff(lane.id);
    expect(diff.comparedTo).toBe("main");
    expect(diff.fromSha).toBe(lane.baseSha);
    expect(diff.truncated).toBe(false);
    expect(diff.files).toEqual([
      {
        path: "app.txt",
        additions: 2,
        deletions: 1,
        binary: false,
        untracked: false,
      },
      {
        path: "new file.txt",
        additions: 2,
        deletions: 0,
        binary: false,
        untracked: true,
      },
    ]);
    expect(diff.patch).toContain("+ONE");
    expect(diff.patch).toContain("+three");
    expect(diff.patch).toContain("+hello");
    expect(diff.patch).not.toContain("other.txt");
  });

  it("cuts a large diff at a whole line and says so", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    const big = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    writeFileSync(path.join(lane.worktreePath, "app.txt"), big);
    const diff = await svc.diff(lane.id, { maxBytes: 2048 });
    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.patch)).toBeLessThanOrEqual(2048);
    expect(diff.patch.endsWith("\n")).toBe(true);
  });

  it("marks binary files and lists new files past the cap without content", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    writeFileSync(
      path.join(lane.worktreePath, "logo.bin"),
      Buffer.from([0, 1, 2, 0, 255]),
    );
    for (let i = 0; i < 51; i++) {
      writeFileSync(
        path.join(lane.worktreePath, `n${String(i).padStart(2, "0")}.txt`),
        "x\n",
      );
    }
    const diff = await svc.diff(lane.id);
    const logo = diff.files.find((f) => f.path === "logo.bin");
    expect(logo).toMatchObject({
      binary: true,
      additions: null,
      untracked: true,
    });
    expect(diff.files.filter((f) => f.untracked)).toHaveLength(52);
    expect(
      diff.files.filter(
        (f) => f.untracked && f.additions === null && !f.binary,
      ),
    ).toHaveLength(2);
    expect(diff.truncated).toBe(true);
  });

  it("refuses finished lanes and lanes whose folder is gone", async () => {
    const { svc } = await makeService();
    await expectLaneError(svc.diff("missing"), "LANE_NOT_FOUND");
    const gone = await svc.create({ repoPath: repo });
    rmSync(gone.worktreePath, { recursive: true, force: true });
    const err = await expectLaneError(svc.diff(gone.id), "LANE_NOT_FOUND");
    expect(err.nextStep).toContain("Finish the lane");
    const lane = await svc.create({ repoPath: repo });
    await svc.finish(lane.id);
    await expectLaneError(svc.diff(lane.id), "LANE_NOT_FOUND");
  });
});

describe("parseNumstat and unquoteGitPath", () => {
  it("reads counts, binary files and quoted paths", () => {
    expect(
      parseNumstat(
        '3\t1\ta.txt\n-\t-\timg.png\n1\t0\t"sp\\303\\244ce\\tx.txt"\n\n',
      ),
    ).toEqual([
      {
        path: "a.txt",
        additions: 3,
        deletions: 1,
        binary: false,
        untracked: false,
      },
      {
        path: "img.png",
        additions: null,
        deletions: null,
        binary: true,
        untracked: false,
      },
      {
        path: "späce\tx.txt",
        additions: 1,
        deletions: 0,
        binary: false,
        untracked: false,
      },
    ]);
    expect(unquoteGitPath("plain.txt")).toBe("plain.txt");
    expect(unquoteGitPath('"a\\"b\\\\c\\n"')).toBe('a"b\\c\n');
  });
});

// ── Pruning ───────────────────────────────────────────────────────────

describe("LaneService.prune", () => {
  it("finishes idle clean lanes, keeps idle lanes with work and leaves active lanes", async () => {
    const later = new Date(Date.now() + 40 * DAY);
    const { svc, db } = await makeService({
      sessionActivity: (id) =>
        id === "recent" ? new Date(later.getTime() - DAY).toISOString() : null,
    });
    const clean = await svc.create({ repoPath: repo, name: "clean" });
    const dirty = await svc.create({ repoPath: repo, name: "dirty" });
    const committed = await svc.create({ repoPath: repo, name: "committed" });
    const fresh = await svc.create({
      repoPath: repo,
      name: "fresh",
      sessionId: "recent",
    });
    writeFileSync(path.join(dirty.worktreePath, "wip.txt"), "wip");
    writeFileSync(path.join(committed.worktreePath, "app.txt"), "changed\n");
    await git(["commit", "-q", "-am", "local only"], committed.worktreePath);

    // Nothing is idle yet.
    expect((await svc.prune()).finishedStale).toEqual([]);

    clock = later;
    const preview = await svc.prune({ dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.finishedStale).toEqual([clean.id]);
    expect(existsSync(clean.worktreePath)).toBe(true);
    expect(audit.some((e) => e.event === "ai.lane.pruned")).toBe(false);

    const res = await svc.prune();
    expect(res.finishedStale).toEqual([clean.id]);
    expect(res.kept.map((k) => [k.id, k.reason])).toEqual([
      [dirty.id, "1 uncommitted file."],
      [committed.id, "1 commit on no remote."],
    ]);
    expect(existsSync(clean.worktreePath)).toBe(false);
    expect(db.getById(clean.id)).toMatchObject({
      status: "finished",
      prunedReason: "stale",
    });
    // The branch stays.
    expect(await git(["branch", "--list", clean.branch], repo)).toContain(
      clean.branch,
    );
    expect(db.getById(dirty.id)?.status).toBe("active");
    expect(db.getById(committed.id)?.status).toBe("active");
    expect(db.getById(fresh.id)?.status).toBe("active");
    expect(
      audit.find((e) => e.event === "ai.lane.pruned")?.payload,
    ).toMatchObject({ finishedStale: [clean.id], kept: 2 });
  });

  it("keeps an idle lane whose session is working", async () => {
    const { svc } = await makeService({ sessionBusy: (id) => id === "busy" });
    const busy = await svc.create({ repoPath: repo, sessionId: "busy" });
    clock = new Date(Date.now() + 40 * DAY);
    const res = await svc.prune();
    expect(res.finishedStale).toEqual([]);
    expect(res.kept).toEqual([
      {
        id: busy.id,
        branch: busy.branch,
        reason: "Its AI session is working.",
      },
    ]);
  });

  it("removes setup links before the folder, never their targets", async () => {
    mkdirSync(path.join(repo, "node_modules"));
    writeFileSync(path.join(repo, "node_modules", "keep.js"), "keep");
    writeSetup("link node_modules\n");
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    clock = new Date(Date.now() + 40 * DAY);
    expect((await svc.prune()).finishedStale).toEqual([lane.id]);
    expect(existsSync(lane.worktreePath)).toBe(false);
    expect(
      readFileSync(path.join(repo, "node_modules", "keep.js"), "utf8"),
    ).toBe("keep");
  });

  it("closes lanes whose folder has been gone for a day and drops old records", async () => {
    const { svc, db } = await makeService({
      env: { VIBE_AI_LANE_STALE_DAYS: "0" },
    });
    expect(svc.staleDays).toBe(0);
    const gone = await svc.create({ repoPath: repo });
    const old = await svc.create({ repoPath: repo });
    await svc.finish(old.id);
    rmSync(gone.worktreePath, { recursive: true, force: true });
    await svc.recover();
    expect(db.getById(gone.id)?.status).toBe("missing");

    // Within a day: a removable disk may come back.
    expect((await svc.prune()).closedMissing).toEqual([]);

    clock = new Date(Date.now() + 2 * DAY);
    const later = await svc.prune();
    expect(later.closedMissing).toEqual([gone.id]);
    expect(db.getById(gone.id)).toMatchObject({
      status: "finished",
      prunedReason: "missing",
    });

    clock = new Date(clock.getTime() + 31 * DAY);
    const res = await svc.prune();
    expect(res.removedRecords).toBe(2);
    expect(db.getById(old.id)).toBeNull();
    expect(db.getById(gone.id)).toBeNull();
  });

  it("marks a lane whose folder vanished while the agent runs missing first, and closes it only a day later", async () => {
    const { svc, db } = await makeService({
      env: { VIBE_AI_LANE_STALE_DAYS: "0" },
    });
    const lane = await svc.create({ repoPath: repo });
    // Long after the lane's last change, its folder disappears (a removable
    // disk is unplugged) and only the periodic prune sees it: no restart.
    clock = new Date(Date.now() + 5 * DAY);
    rmSync(lane.worktreePath, { recursive: true, force: true });

    const preview = await svc.prune({ dryRun: true });
    expect(preview.markedMissing).toEqual([lane.id]);
    expect(preview.closedMissing).toEqual([]);
    expect(db.getById(lane.id)?.status).toBe("active");

    const first = await svc.prune();
    expect(first.markedMissing).toEqual([lane.id]);
    expect(first.closedMissing).toEqual([]);
    expect(db.getById(lane.id)).toMatchObject({
      status: "missing",
      missingSince: clock.toISOString(),
    });
    expect(audit.filter((e) => e.event === "ai.lane.missing")).toHaveLength(1);
    // Git still knows the worktree, so the lane works again if it returns.
    expect(await git(["worktree", "list", "--porcelain"], repo)).toContain(
      lane.branch,
    );

    // Twenty hours later it is still within the grace day.
    clock = new Date(clock.getTime() + 20 * 60 * 60 * 1000);
    const again = await svc.prune();
    expect(again.markedMissing).toEqual([]);
    expect(again.closedMissing).toEqual([]);
    expect(db.getById(lane.id)?.status).toBe("missing");

    // After a full day missing it is closed and Git forgets the worktree.
    clock = new Date(clock.getTime() + 5 * 60 * 60 * 1000);
    expect((await svc.prune()).closedMissing).toEqual([lane.id]);
    expect(db.getById(lane.id)).toMatchObject({
      status: "finished",
      prunedReason: "missing",
    });
    expect(await git(["worktree", "list", "--porcelain"], repo)).not.toContain(
      lane.branch,
    );
  });

  it("brings a missing lane back when its folder returns within the day", async () => {
    const { svc, db } = await makeService({
      env: { VIBE_AI_LANE_STALE_DAYS: "0" },
    });
    const lane = await svc.create({ repoPath: repo });
    const parked = `${lane.worktreePath}-unplugged`;
    renameSync(lane.worktreePath, parked);
    expect((await svc.prune()).markedMissing).toEqual([lane.id]);

    renameSync(parked, lane.worktreePath);
    clock = new Date(clock.getTime() + 2 * 60 * 60 * 1000);
    const res = await svc.prune();
    expect(res.closedMissing).toEqual([]);
    expect(db.getById(lane.id)).toMatchObject({
      status: "active",
      missingSince: null,
    });
    // Git still treats it as a worktree.
    expect(
      (
        await git(["rev-parse", "--abbrev-ref", "HEAD"], lane.worktreePath)
      ).trim(),
    ).toBe(lane.branch);
  });

  it("keeps finished records forever with VIBE_AI_LANE_HISTORY_DAYS=0", async () => {
    const { svc, db } = await makeService({
      env: { VIBE_AI_LANE_HISTORY_DAYS: "0" },
    });
    const lane = await svc.create({ repoPath: repo });
    await svc.finish(lane.id);
    clock = new Date(Date.now() + 400 * DAY);
    expect((await svc.prune()).removedRecords).toBe(0);
    expect(db.getById(lane.id)).not.toBeNull();
  });

  it("makes room from idle clean lanes before refusing the limit", async () => {
    const { svc, db } = await makeService({
      env: { VIBE_AI_MAX_LANES: "1", VIBE_AI_LANE_STALE_DAYS: "1" },
    });
    const first = await svc.create({ repoPath: repo });
    clock = new Date(Date.now() + 2 * DAY);
    const second = await svc.create({ repoPath: repo });
    expect(db.getById(first.id)?.prunedReason).toBe("stale");
    writeFileSync(path.join(second.worktreePath, "wip.txt"), "wip");
    clock = new Date(Date.now() + 5 * DAY);
    const refused = await expectLaneError(
      svc.create({ repoPath: repo }),
      "LANE_LIMIT_REACHED",
    );
    expect(refused.message).toContain("1 open lanes");
    expect(db.getById(second.id)?.status).toBe("active");
  });

  it("makes room from idle clean lanes when the disk is low", async () => {
    let free = 1024;
    const { svc, db } = await makeService({
      env: { VIBE_AI_LANE_STALE_DAYS: "1" },
      freeBytes: () => free,
    });
    free = 100 * 1024 * 1024 * 1024;
    const first = await svc.create({ repoPath: repo });
    free = 1024;
    clock = new Date(Date.now() + 2 * DAY);
    await expectLaneError(svc.create({ repoPath: repo }), "LANE_DISK_LOW");
    expect(db.getById(first.id)?.prunedReason).toBe("stale");
  });

  it("reads the stale and history settings from the environment", async () => {
    const { svc } = await makeService({
      env: {
        VIBE_AI_LANE_STALE_DAYS: "3",
        VIBE_AI_LANE_HISTORY_DAYS: "bad",
        VIBE_AI_LANE_SETUP_TIMEOUT_SEC: "5",
      },
    });
    expect(svc.staleDays).toBe(3);
    expect(svc.historyDays).toBe(30);
    expect(svc.setupTimeoutMs).toBe(5000);
  });
});
