/**
 * BOFF-23750: lanes, one Git worktree per AI session.
 *
 * The service tests run real `git` in temporary folders, so they prove the
 * behaviour users depend on: two lanes edit the same file independently,
 * finishing never drops work it did not name, and a restart finds lanes
 * again. The pure helpers are also checked against Windows and POSIX path
 * rules, whatever the host is.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { LaneDatabase } from "../../db/lanes.js";
import {
  LaneError,
  LaneService,
  type LaneErrorCode,
  isInside,
  isSafeRefInput,
  lossConfirmationCode,
  parseStatusV2,
  protectLaneConfig,
  repoSlug,
  runGit,
  slugify,
} from "../../services/lanes.js";
import { createMockStorage } from "../helpers/mock-storage.js";

// ── Pure helpers ──────────────────────────────────────────────────────

describe("slugify", () => {
  it("makes short ASCII dash slugs", () => {
    expect(slugify("Fix the Login bug!")).toBe("fix-the-login-bug");
    expect(slugify("  ---  ")).toBe("lane");
    expect(slugify("Ünïcode Ñame")).toBe("unicode-name");
    expect(slugify("a".repeat(80)).length).toBe(32);
    expect(slugify("abc-".repeat(20), 6)).toBe("abc-ab");
  });
});

describe("repoSlug", () => {
  it("adds a hash of the full path so equal folder names never collide", () => {
    const a = repoSlug("/home/me/work/app", path.posix);
    const b = repoSlug("/home/me/other/app", path.posix);
    expect(a.startsWith("app-")).toBe(true);
    expect(a).not.toBe(b);
    expect(repoSlug("/home/me/work/app/", path.posix)).toBe(a);
  });

  it("treats Windows paths case-insensitively and keeps spaces out", () => {
    const a = repoSlug("C:\\Users\\Me\\My Repo", path.win32);
    const b = repoSlug("c:\\users\\me\\my repo", path.win32);
    expect(a).toBe(b);
    expect(a.startsWith("my-repo-")).toBe(true);
  });
});

describe("isInside", () => {
  it("handles POSIX paths", () => {
    expect(isInside("/data/lanes", "/data/lanes/a/b", path.posix)).toBe(true);
    expect(isInside("/data/lanes", "/data/lanes", path.posix)).toBe(true);
    expect(isInside("/data/lanes", "/data/lanes2/x", path.posix)).toBe(false);
    expect(isInside("/data/lanes", "/data/x/../lanes/y", path.posix)).toBe(
      true,
    );
    expect(isInside("/data/lanes", "/etc", path.posix)).toBe(false);
  });

  it("handles Windows drive letters, backslashes and spaces", () => {
    const root = "C:\\Users\\Me\\App Data\\lanes";
    expect(
      isInside(root, "C:\\Users\\Me\\App Data\\lanes\\r\\l", path.win32),
    ).toBe(true);
    expect(isInside(root, "c:/users/me/app data/lanes/r", path.win32)).toBe(
      true,
    );
    expect(isInside(root, "D:\\Users\\Me\\App Data\\lanes", path.win32)).toBe(
      false,
    );
    expect(isInside(root, "C:\\Users\\Me\\App Data\\lanesX", path.win32)).toBe(
      false,
    );
  });
});

describe("isSafeRefInput", () => {
  it("refuses option-looking and control-character input", () => {
    expect(isSafeRefInput("main")).toBe(true);
    expect(isSafeRefInput("origin/feature/x")).toBe(true);
    expect(isSafeRefInput("-b")).toBe(false);
    expect(isSafeRefInput("--upload-pack=evil")).toBe(false);
    expect(isSafeRefInput("a\nb")).toBe(false);
    expect(isSafeRefInput("")).toBe(false);
    expect(isSafeRefInput("x".repeat(201))).toBe(false);
  });
});

describe("parseStatusV2", () => {
  it("reads branch, upstream, ahead/behind and every changed path", () => {
    const out = [
      "# branch.oid 1234",
      "# branch.head lane/x",
      "# branch.upstream origin/lane/x",
      "# branch.ab +3 -1",
      "1 .M N... 100644 100644 100644 aaa bbb src/with space.ts",
      "2 R. N... 100644 100644 100644 aaa bbb R100 new name.ts",
      "old name.ts",
      "u UU N... 100644 100644 100644 100644 a b c conflict.ts",
      "? untracked file.txt",
      "",
    ].join("\0");
    const parsed = parseStatusV2(out);
    expect(parsed.branch).toBe("lane/x");
    expect(parsed.upstream).toBe("origin/lane/x");
    expect(parsed.ahead).toBe(3);
    expect(parsed.behind).toBe(1);
    expect(parsed.changedFiles).toEqual([
      "src/with space.ts",
      "new name.ts",
      "conflict.ts",
      "untracked file.txt",
    ]);
  });

  it("reports a detached head as no branch", () => {
    expect(parseStatusV2("# branch.head (detached)\0").branch).toBeNull();
  });
});

describe("lossConfirmationCode", () => {
  it("is stable for the same work and changes when the work changes", () => {
    const a = lossConfirmationCode("l1", ["b", "a"], ["c1 msg"]);
    expect(lossConfirmationCode("l1", ["a", "b"], ["c1 msg"])).toBe(a);
    expect(lossConfirmationCode("l1", ["a", "b", "c"], ["c1 msg"])).not.toBe(a);
    expect(lossConfirmationCode("l2", ["a", "b"], ["c1 msg"])).not.toBe(a);
  });
});

describe("protectLaneConfig", () => {
  it("drops a client lane and keeps a lane session's folder", () => {
    expect(protectLaneConfig({ lane: { id: "x" }, model: "m" })).toEqual({
      model: "m",
    });
    const stored = {
      lane: { id: "l1" },
      workingDirectory: "/data/lanes/r/l1",
    };
    expect(
      protectLaneConfig(
        { workingDirectory: "/etc", lane: { id: "evil" }, model: "m" },
        stored,
      ),
    ).toEqual({
      workingDirectory: "/data/lanes/r/l1",
      lane: { id: "l1" },
      model: "m",
    });
  });
});

// ── Service against real git ──────────────────────────────────────────

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;
let dataDir: string;
let audit: Array<{ event: string; payload?: Record<string, unknown> }>;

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
    ...overrides,
  });
  return { svc, db };
}

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-lanes-")));
  repo = path.join(tmp, "my repo");
  dataDir = path.join(tmp, "data");
  mkdirSync(repo);
  mkdirSync(dataDir);
  audit = [];
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "lanes@test.invalid"], repo);
  await git(["config", "user.name", "Lanes Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(path.join(repo, "app.txt"), "base\n");
  await git(["add", "app.txt"], repo);
  await git(["commit", "-q", "-m", "initial"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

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

describe("LaneService.inspectRepo", () => {
  it("offers lanes for a Git repository with its branches", async () => {
    const { svc } = await makeService();
    await git(["branch", "feature/a"], repo);
    const info = await svc.inspectRepo(path.join(repo));
    expect(info.isGitRepo).toBe(true);
    expect(info.repoRoot).toBe(repo);
    expect(info.currentBranch).toBe("main");
    expect(info.defaultBase).toBe("main");
    expect(info.branches).toContain("feature/a");
  });

  it("does not offer lanes for a plain folder, a missing folder or a relative path", async () => {
    const { svc } = await makeService();
    const plain = path.join(tmp, "plain");
    mkdirSync(plain);
    expect((await svc.inspectRepo(plain)).isGitRepo).toBe(false);
    expect((await svc.inspectRepo(path.join(tmp, "nope"))).isGitRepo).toBe(
      false,
    );
    expect((await svc.inspectRepo("relative/path")).isGitRepo).toBe(false);
    await expectLaneError(svc.create({ repoPath: plain }), "LANES_NOT_GIT");
  });
});

describe("LaneService.create", () => {
  it("gives two lanes independent working copies of the same file", async () => {
    const { svc } = await makeService();
    const a = await svc.create({ repoPath: repo, name: "Fix login" });
    const b = await svc.create({ repoPath: repo, name: "Fix login" });
    expect(a.worktreePath).not.toBe(b.worktreePath);
    expect(isInside(path.join(dataDir, "lanes"), a.worktreePath)).toBe(true);
    expect(a.branch.startsWith("lane/fix-login-")).toBe(true);
    expect(a.baseRef).toBe("main");

    writeFileSync(path.join(a.worktreePath, "app.txt"), "from lane A\n");
    writeFileSync(path.join(b.worktreePath, "app.txt"), "from lane B\n");
    expect(readFileSync(path.join(a.worktreePath, "app.txt"), "utf8")).toBe(
      "from lane A\n",
    );
    expect(readFileSync(path.join(b.worktreePath, "app.txt"), "utf8")).toBe(
      "from lane B\n",
    );
    expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("base\n");
    expect(audit.filter((e) => e.event === "ai.lane.created")).toHaveLength(2);
  });

  it("starts from the chosen base branch and names the branch on request", async () => {
    const { svc } = await makeService();
    await git(["checkout", "-q", "-b", "develop"], repo);
    writeFileSync(path.join(repo, "dev.txt"), "dev\n");
    await git(["add", "dev.txt"], repo);
    await git(["commit", "-q", "-m", "dev"], repo);
    await git(["checkout", "-q", "main"], repo);
    const lane = await svc.create({
      repoPath: repo,
      baseRef: "develop",
      branch: "lane/my-work",
    });
    expect(lane.branch).toBe("lane/my-work");
    expect(existsSync(path.join(lane.worktreePath, "dev.txt"))).toBe(true);
  });

  it("refuses bad branches and bases with a next step", async () => {
    const { svc } = await makeService();
    await git(["branch", "taken"], repo);
    const exists = await expectLaneError(
      svc.create({ repoPath: repo, branch: "taken" }),
      "LANE_BRANCH_EXISTS",
    );
    expect(exists.status).toBe(409);
    expect(exists.nextStep.length).toBeGreaterThan(0);
    await expectLaneError(
      svc.create({ repoPath: repo, branch: "bad..name" }),
      "LANE_INVALID_BRANCH",
    );
    await expectLaneError(
      svc.create({ repoPath: repo, branch: "-D" }),
      "LANE_INVALID_BRANCH",
    );
    await expectLaneError(
      svc.create({ repoPath: repo, baseRef: "no-such-branch" }),
      "LANE_BASE_NOT_FOUND",
    );
    await expectLaneError(
      svc.create({ repoPath: repo, baseRef: "--all" }),
      "LANE_BASE_NOT_FOUND",
    );
  });

  it("enforces the per-agent limit and records the refusal", async () => {
    const { svc } = await makeService({ env: { VIBE_AI_MAX_LANES: "1" } });
    expect(svc.maxLanes).toBe(1);
    await svc.create({ repoPath: repo });
    const err = await expectLaneError(
      svc.create({ repoPath: repo }),
      "LANE_LIMIT_REACHED",
    );
    expect(err.toBody()).toMatchObject({ open: 1, max: 1 });
    expect(audit.some((e) => e.event === "ai.lane.refused")).toBe(true);
  });

  it("refuses when the disk is nearly full", async () => {
    const { svc } = await makeService({
      env: { VIBE_AI_LANES_MIN_FREE_MB: "100" },
      freeBytes: () => 10 * 1024 * 1024,
    });
    const err = await expectLaneError(
      svc.create({ repoPath: repo }),
      "LANE_DISK_LOW",
    );
    expect(err.status).toBe(507);
  });

  it("refuses to start a lane from inside another lane", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    await expectLaneError(
      svc.create({ repoPath: lane.worktreePath }),
      "LANES_NOT_GIT",
    );
  });

  it("undoes the worktree and branch when the record cannot be saved", async () => {
    const { svc, db } = await makeService();
    db.create = async () => {
      throw new Error("disk full");
    };
    await expect(
      svc.create({ repoPath: repo, branch: "lane/undo" }),
    ).rejects.toThrow("disk full");
    const branches = await git(["branch", "--list", "lane/undo"], repo);
    expect(branches).toBe("");
    const worktrees = await git(["worktree", "list", "--porcelain"], repo);
    expect(
      worktrees.split("\n").filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);
  });
});

describe("LaneService.liveStatus", () => {
  it("counts changed files and ahead/behind against the base", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    let live = await svc.liveStatus(lane);
    expect(live).toMatchObject({
      exists: true,
      branch: lane.branch,
      changedFiles: 0,
      ahead: 0,
      behind: 0,
      comparedTo: "main",
    });

    writeFileSync(path.join(lane.worktreePath, "app.txt"), "changed\n");
    writeFileSync(path.join(lane.worktreePath, "new.txt"), "new\n");
    live = await svc.liveStatus(lane);
    expect(live.changedFiles).toBe(2);
    expect(live.changedPaths.sort()).toEqual(["app.txt", "new.txt"]);

    await git(["add", "-A"], lane.worktreePath);
    await git(["commit", "-q", "-m", "lane work"], lane.worktreePath);
    writeFileSync(path.join(repo, "main.txt"), "main moved\n");
    await git(["add", "main.txt"], repo);
    await git(["commit", "-q", "-m", "main work"], repo);
    live = await svc.liveStatus(lane);
    expect(live.changedFiles).toBe(0);
    expect(live.ahead).toBe(1);
    expect(live.behind).toBe(1);
    expect(live.unpushedCommits).toHaveLength(1);
    expect(live.unpushedCommits[0]).toContain("lane work");
  });

  it("reports a removed folder as not existing", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    rmSync(lane.worktreePath, { recursive: true, force: true });
    expect((await svc.liveStatus(lane)).exists).toBe(false);
  });
});

describe("LaneService.finish", () => {
  it("removes a clean lane and keeps its branch", async () => {
    const { svc, db } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    const res = await svc.finish(lane.id);
    expect(res.keptBranch).toBe(lane.branch);
    expect(existsSync(lane.worktreePath)).toBe(false);
    expect(await git(["branch", "--list", lane.branch], repo)).toContain(
      lane.branch,
    );
    expect(db.getById(lane.id)?.status).toBe("finished");
    expect(audit.some((e) => e.event === "ai.lane.finished")).toBe(true);
    await expectLaneError(svc.finish(lane.id), "LANE_NOT_FOUND");
  });

  it("names uncommitted files and unpushed commits and needs their exact confirmation", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    writeFileSync(path.join(lane.worktreePath, "keep.txt"), "commit me\n");
    await git(["add", "keep.txt"], lane.worktreePath);
    await git(["commit", "-q", "-m", "local only"], lane.worktreePath);
    writeFileSync(path.join(lane.worktreePath, "draft.txt"), "draft\n");

    const err = await expectLaneError(
      svc.finish(lane.id),
      "LANE_HAS_UNSAVED_WORK",
    );
    const body = err.toBody();
    expect(body["uncommittedFiles"]).toEqual(["draft.txt"]);
    expect(body["unpushedCommits"]).toHaveLength(1);
    expect(String(body["error"])).toContain("draft.txt");
    expect(String(body["error"])).toContain(lane.branch);
    expect(existsSync(lane.worktreePath)).toBe(true);

    await expectLaneError(
      svc.finish(lane.id, { confirm: "wrong" }),
      "LANE_HAS_UNSAVED_WORK",
    );

    // The work changed after the warning: the old code no longer covers it.
    writeFileSync(path.join(lane.worktreePath, "more.txt"), "more\n");
    await expectLaneError(
      svc.finish(lane.id, { confirm: String(body["confirm"]) }),
      "LANE_HAS_UNSAVED_WORK",
    );
    expect(existsSync(lane.worktreePath)).toBe(true);

    const again = await expectLaneError(
      svc.finish(lane.id),
      "LANE_HAS_UNSAVED_WORK",
    );
    const res = await svc.finish(lane.id, {
      confirm: String(again.toBody()["confirm"]),
    });
    expect(res.discardedFiles.sort()).toEqual(["draft.txt", "more.txt"]);
    expect(res.unpushedCommitsKeptOnBranch).toHaveLength(1);
    expect(existsSync(lane.worktreePath)).toBe(false);
    // The committed work survives on the kept branch.
    expect(await git(["log", "--format=%s", "-1", lane.branch], repo)).toBe(
      "local only",
    );
  });

  it("does not finish while the session is working", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    await expectLaneError(
      svc.finish(lane.id, { sessionBusy: true }),
      "LANE_BUSY",
    );
  });

  it("finishes a lane whose folder is already gone", async () => {
    const { svc } = await makeService();
    const lane = await svc.create({ repoPath: repo });
    rmSync(lane.worktreePath, { recursive: true, force: true });
    const res = await svc.finish(lane.id);
    expect(res.lane.status).toBe("finished");
    const worktrees = await git(["worktree", "list", "--porcelain"], repo);
    expect(worktrees).not.toContain(lane.worktreePath);
  });
});

describe("LaneService.recover", () => {
  it("marks vanished lanes missing and re-registers orphaned worktrees", async () => {
    const { svc, db } = await makeService();
    const gone = await svc.create({ repoPath: repo, name: "gone" });
    const orphan = await svc.create({ repoPath: repo, name: "orphan" });
    rmSync(gone.worktreePath, { recursive: true, force: true });
    // Simulate a lost record (agent data reset) for the second lane.
    await db.remove(orphan.id);

    const scan = await svc.recover();
    expect(scan.missing).toEqual([gone.id]);
    expect(scan.recovered).toHaveLength(1);
    expect(db.getById(gone.id)?.status).toBe("missing");
    const adopted = db.getById(scan.recovered[0] ?? "");
    expect(adopted).toMatchObject({
      recovered: true,
      branch: orphan.branch,
      repoRoot: repo,
      status: "active",
    });
    expect(realpathSync(adopted?.worktreePath ?? "")).toBe(
      realpathSync(orphan.worktreePath),
    );
    expect(audit.map((e) => e.event)).toEqual(
      expect.arrayContaining(["ai.lane.missing", "ai.lane.recovered"]),
    );

    // A second scan changes nothing.
    expect(await svc.recover()).toEqual({ missing: [], recovered: [] });

    // A missing lane whose folder comes back is active again.
    mkdirSync(gone.worktreePath, { recursive: true });
    await svc.recover();
    expect(db.getById(gone.id)?.status).toBe("active");
  });

  it("ignores folders under the lanes root that are not worktrees", async () => {
    const { svc } = await makeService();
    mkdirSync(path.join(dataDir, "lanes", "junk", "notes"), {
      recursive: true,
    });
    expect(await svc.recover()).toEqual({ missing: [], recovered: [] });
  });
});

describe("LaneService.views", () => {
  it("returns a view per lane in order", async () => {
    const { svc, db } = await makeService();
    for (let i = 0; i < 5; i++) await svc.create({ repoPath: repo });
    const all = db.open();
    const views = await svc.views(all);
    expect(views.map((v) => v.id)).toEqual(all.map((l) => l.id));
    expect(views.every((v) => v.live.exists)).toBe(true);
  });
});

describe("LaneDatabase", () => {
  it("filters by repository and session and ignores unknown ids", async () => {
    const db = new LaneDatabase(createMockStorage());
    await db.hydrate();
    const base = {
      name: "n",
      worktreePath: "/w",
      branch: "lane/n",
      baseRef: "main",
      baseSha: "abc",
      vibeId: null,
      createdByUserId: null,
    };
    await db.create({ ...base, id: "a", repoRoot: "/r1", sessionId: "s1" });
    await db.create({ ...base, id: "b", repoRoot: "/r2", sessionId: null });
    expect(db.list({ repoRoot: "/r1" }).items.map((l) => l.id)).toEqual(["a"]);
    expect(db.list({ sessionId: "s1" }).total).toBe(1);
    expect(await db.update("zzz", { name: "x" })).toBeNull();
    expect(await db.remove("b")).toBe(true);
    expect(db.all()).toHaveLength(1);
    db.close();
  });
});
