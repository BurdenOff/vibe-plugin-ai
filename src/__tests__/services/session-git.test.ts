/**
 * BOFF-23756: the agent records which repository and branches a session
 * worked on, from its working folder, without trusting the client.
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

import {
  MAX_SESSION_BRANCHES,
  SessionGitDatabase,
} from "../../db/session-git.js";
import { SessionDatabase } from "../../db/sessions.js";
import { runGit } from "../../services/lanes.js";
import {
  readSessionGit,
  SessionGitTracker,
  stripRemoteCredentials,
} from "../../services/session-git.js";
import { createMockStorage } from "../helpers/mock-storage.js";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-session-git-")));
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "git@test.invalid"], repo);
  await git(["config", "user.name", "Git Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  await git(["add", "a.txt"], repo);
  await git(["commit", "-q", "-m", "init"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("stripRemoteCredentials", () => {
  it("removes user, password and query from https addresses", () => {
    expect(
      stripRemoteCredentials("https://user:ghp_secret@github.com/o/r.git?x=1"),
    ).toBe("https://github.com/o/r.git");
    expect(stripRemoteCredentials("git@github.com:o/r.git")).toBe(
      "git@github.com:o/r.git",
    );
    expect(stripRemoteCredentials("ssh://git:pw@host/o/r")).toBe(
      "ssh://git@host/o/r",
    );
    expect(stripRemoteCredentials("   ")).toBeNull();
    expect(stripRemoteCredentials("https://[bad")).toBeNull();
  });
});

describe("readSessionGit", () => {
  it("reads root, branch, commit and a credential-free remote", async () => {
    await git(
      ["remote", "add", "origin", "https://tok:x-secret@github.com/o/r.git"],
      repo,
    );
    await git(["checkout", "-q", "-b", "feature/x"], repo);
    const sub = path.join(repo, "sub");
    mkdirSync(sub);
    const obs = await readSessionGit(sub);
    expect(obs?.repoRoot).toBe(repo);
    expect(obs?.branch).toBe("feature/x");
    expect(obs?.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(obs?.remote).toBe("https://github.com/o/r.git");
  });

  it("falls back to the first remote and handles a detached HEAD", async () => {
    await git(["remote", "add", "upstream", "git@gitlab.com:g/p.git"], repo);
    const sha = await git(["rev-parse", "HEAD"], repo);
    await git(["checkout", "-q", sha], repo);
    const obs = await readSessionGit(repo);
    expect(obs?.branch).toBeNull();
    expect(obs?.remote).toBe("git@gitlab.com:g/p.git");
  });

  it("returns null for relative, missing, non-folder and non-git paths", async () => {
    expect(await readSessionGit("relative/path")).toBeNull();
    expect(await readSessionGit(path.join(tmp, "missing"))).toBeNull();
    expect(await readSessionGit(path.join(repo, "a.txt"))).toBeNull();
    const plain = path.join(tmp, "plain");
    mkdirSync(plain);
    expect(await readSessionGit(plain)).toBeNull();
  });
});

describe("SessionGitDatabase.record", () => {
  it("keeps branches in order, moves a repeat to the end and caps the list", () => {
    const db = new SessionGitDatabase(createMockStorage());
    const base = {
      repoRoot: "/r",
      remote: "git@github.com:o/r.git",
      headSha: "1",
    };
    db.record("s", { ...base, branch: "a" });
    db.record("s", { ...base, branch: "b" });
    const again = db.record("s", {
      ...base,
      branch: "a",
      remote: null,
      headSha: null,
    });
    expect(again.branches).toEqual(["b", "a"]);
    expect(again.remote).toBe("git@github.com:o/r.git");
    expect(again.headSha).toBe("1");
    for (let i = 0; i < MAX_SESSION_BRANCHES + 5; i++) {
      db.record("s", { ...base, branch: `x${i}` });
    }
    expect(db.get("s")?.branches.length).toBe(MAX_SESSION_BRANCHES);
    const moved = db.record("s", {
      repoRoot: "/other",
      remote: null,
      branch: "z",
      headSha: null,
    });
    expect(moved.branches).toEqual(["z"]);
    expect(moved.remote).toBeNull();
    expect(db.remove("s")).toBe(true);
    expect(db.get("s")).toBeNull();
  });
});

describe("SessionGitTracker", () => {
  it("records every branch a session works on, throttled per session", async () => {
    const sessionDb = new SessionDatabase(createMockStorage());
    const gitDb = new SessionGitDatabase(createMockStorage());
    const session = await sessionDb.create({
      name: "s",
      agentType: "claude",
      config: { workingDirectory: repo },
    });
    let clock = 1_000_000;
    const tracker = new SessionGitTracker({
      sessionDb,
      gitDb,
      now: () => clock,
      throttleMs: 60_000,
    });
    await tracker.refresh(session.id);
    expect(gitDb.get(session.id)?.branches).toEqual(["main"]);

    await git(["checkout", "-q", "-b", "lane/work"], repo);
    tracker.observe(session.id); // throttled: read less than a minute ago
    await Bun.sleep(50);
    expect(gitDb.get(session.id)?.branches).toEqual(["main"]);

    clock += 61_000;
    await tracker.refresh(session.id);
    expect(gitDb.get(session.id)?.branches).toEqual(["main", "lane/work"]);

    tracker.forget(session.id);
    expect(gitDb.get(session.id)).toBeNull();
  });

  it("uses the lane branch when HEAD is detached and ignores folderless sessions", async () => {
    const sessionDb = new SessionDatabase(createMockStorage());
    const gitDb = new SessionGitDatabase(createMockStorage());
    const sha = await git(["rev-parse", "HEAD"], repo);
    await git(["checkout", "-q", sha], repo);
    const lane = await sessionDb.create({
      name: "lane",
      agentType: "claude",
      config: { workingDirectory: repo, lane: { branch: "lane/l1" } },
    });
    const none = await sessionDb.create({ name: "n", agentType: "claude" });
    const tracker = new SessionGitTracker({ sessionDb, gitDb });
    expect((await tracker.refresh(lane.id))?.branches).toEqual(["lane/l1"]);
    expect(await tracker.refresh(none.id)).toBeNull();
    expect(await tracker.refresh("missing")).toBeNull();
  });

  it("records the lane branch with the lane's repository when HEAD moved", async () => {
    await git(["remote", "add", "origin", "https://github.com/o/r.git"], repo);
    const worktree = path.join(tmp, "wt");
    await git(["worktree", "add", "-q", "-b", "lane/l2", worktree], repo);
    await git(["checkout", "-q", "-b", "elsewhere"], worktree);
    const sessionDb = new SessionDatabase(createMockStorage());
    const gitDb = new SessionGitDatabase(createMockStorage());
    const lane = await sessionDb.create({
      name: "lane",
      agentType: "claude",
      config: {
        workingDirectory: worktree,
        lane: { id: "l2", branch: "lane/l2", repoRoot: repo },
      },
    });
    const tracker = new SessionGitTracker({ sessionDb, gitDb });
    const rec = await tracker.refresh(lane.id);
    expect(rec?.repoRoot).toBe(repo);
    expect(rec?.remote).toBe("https://github.com/o/r.git");
    expect(rec?.branches).toEqual(["lane/l2", "elsewhere"]);
    expect(rec?.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("records the lane branch when the lane's worktree was removed", async () => {
    await git(["remote", "add", "origin", "git@gitlab.com:g/p.git"], repo);
    const sessionDb = new SessionDatabase(createMockStorage());
    const gitDb = new SessionGitDatabase(createMockStorage());
    const lane = await sessionDb.create({
      name: "lane",
      agentType: "claude",
      config: {
        workingDirectory: path.join(tmp, "finished-lane"),
        lane: { id: "l3", branch: "lane/l3", repoRoot: repo },
      },
    });
    const tracker = new SessionGitTracker({ sessionDb, gitDb });
    const rec = await tracker.refresh(lane.id);
    expect(rec?.repoRoot).toBe(repo);
    expect(rec?.remote).toBe("git@gitlab.com:g/p.git");
    expect(rec?.branches).toEqual(["lane/l3"]);
    // The main tree's own branch and commit are not the lane's.
    expect(rec?.headSha).toBeNull();
  });

  it("keeps the lane branch when the branch list is capped", () => {
    const db = new SessionGitDatabase(createMockStorage());
    const base = { repoRoot: "/r", remote: null, headSha: null };
    for (let i = 0; i < MAX_SESSION_BRANCHES + 3; i++) {
      db.record("s", { ...base, branch: `x${i}`, knownBranch: "lane/k" });
    }
    const rec = db.get("s");
    expect(rec?.branches.length).toBe(MAX_SESSION_BRANCHES);
    expect(rec?.branches[0]).toBe("lane/k");
    expect(rec?.branches.at(-1)).toBe(`x${MAX_SESSION_BRANCHES + 2}`);
  });

  it("backfills only a lane's branch and remembers sessions it cannot link", async () => {
    await git(["checkout", "-q", "-b", "feature/now"], repo);
    const sessionDb = new SessionDatabase(createMockStorage());
    const gitDb = new SessionGitDatabase(createMockStorage());
    const plain = await sessionDb.create({
      name: "plain",
      agentType: "claude",
      config: { workingDirectory: repo },
    });
    const lane = await sessionDb.create({
      name: "lane",
      agentType: "claude",
      config: {
        workingDirectory: path.join(tmp, "gone"),
        lane: { id: "l4", branch: "lane/old", repoRoot: repo },
      },
    });
    const noRoot = await sessionDb.create({
      name: "lane-without-root",
      agentType: "claude",
      config: { lane: { branch: "lane/x" } },
    });
    let calls = 0;
    const tracker = new SessionGitTracker({
      sessionDb,
      gitDb,
      run: async (args, cwd) => {
        calls += 1;
        return runGit(args, cwd);
      },
    });
    expect(await tracker.backfill(plain.id)).toBeNull();
    expect(calls).toBe(0);
    expect(tracker.isUnlinked(plain.id)).toBe(true);
    expect(await tracker.backfill(noRoot.id)).toBeNull();
    expect(await tracker.backfill("missing")).toBeNull();

    const rec = await tracker.backfill(lane.id);
    expect(rec?.branches).toEqual(["lane/old"]);
    expect(rec?.headSha).toBeNull();
    const after = calls;
    expect(await tracker.backfill(lane.id)).toEqual(rec);
    expect(calls).toBe(after);

    // A session seen live later is linked after all.
    expect((await tracker.refresh(plain.id))?.branches).toEqual([
      "feature/now",
    ]);
    expect(tracker.isUnlinked(plain.id)).toBe(false);
    tracker.forget(plain.id);
    expect(gitDb.get(plain.id)).toBeNull();
  });

  it("shares one read between concurrent refreshes", async () => {
    const sessionDb = new SessionDatabase(createMockStorage());
    const gitDb = new SessionGitDatabase(createMockStorage());
    const session = await sessionDb.create({
      name: "s",
      agentType: "claude",
      config: { workingDirectory: repo },
    });
    let calls = 0;
    const tracker = new SessionGitTracker({
      sessionDb,
      gitDb,
      run: async (args, cwd) => {
        calls += 1;
        return runGit(args, cwd);
      },
    });
    const [a, b] = await Promise.all([
      tracker.refresh(session.id),
      tracker.refresh(session.id),
    ]);
    expect(a).toEqual(b);
    // rev-parse --show-toplevel, symbolic-ref, rev-parse HEAD, remote get-url, remote
    expect(calls).toBeLessThanOrEqual(5);
  });
});
