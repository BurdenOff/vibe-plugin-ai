/**
 * BOFF-23753: applying a cloud coding job's patch to a new lane, against real
 * Git repositories in a temporary folder.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Elysia } from "elysia";
import { LaneDatabase } from "../../db/lanes.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createLaneRoutes } from "../../routes/lanes.js";
import {
  CloudApplyService,
  conflictFilesFrom,
  normaliseRemote,
  parseRemotes,
  submodulePathsIn,
} from "../../services/cloud-apply.js";
import { LaneError, LaneService, runGit } from "../../services/lanes.js";
import { createMockStorage } from "../helpers/mock-storage.js";

const REMOTE_URL = "https://github.com/acme/app.git";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

async function configure(dir: string): Promise<void> {
  await git(["config", "user.email", "lanes@test.invalid"], dir);
  await git(["config", "user.name", "Lanes Test"], dir);
  await git(["config", "commit.gpgsign", "false"], dir);
}

let tmp: string;
let upstream: string;
let repo: string;
let baseSha: string;
/** A patch that changes a.txt from "a" to "b" and adds new.txt. */
let patch: string;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-cloud-apply-")));
  upstream = path.join(tmp, "upstream.git");
  await git(["init", "-q", "--bare", "-b", "main", upstream], tmp);
  const seed = path.join(tmp, "seed");
  await git(["clone", "-q", upstream, seed], tmp);
  await configure(seed);
  writeFileSync(path.join(seed, "a.txt"), "a\n");
  await git(["add", "a.txt"], seed);
  await git(["commit", "-q", "-m", "init"], seed);
  await git(["push", "-q", "origin", "HEAD:main"], seed);
  baseSha = await git(["rev-parse", "HEAD"], seed);
  writeFileSync(path.join(seed, "a.txt"), "b\n");
  writeFileSync(path.join(seed, "new.txt"), "new\n");
  await git(["add", "-A"], seed);
  patch = `${await git(["diff", "--cached", "--binary"], seed)}\n`;
  await git(["reset", "-q", "--hard"], seed);

  // The user's checkout: its remote is the public URL; a mirror rewrite
  // sends fetches to the local upstream.
  repo = path.join(tmp, "repo");
  await git(["clone", "-q", upstream, repo], tmp);
  await configure(repo);
  await git(["remote", "set-url", "origin", REMOTE_URL], repo);
  await git(["config", `url.${upstream}.insteadOf`, REMOTE_URL], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function make() {
  const storage = createMockStorage();
  const laneDb = new LaneDatabase(storage);
  const sessionDb = new SessionDatabase(storage);
  await Promise.all([laneDb.hydrate(), sessionDb.hydrate()]);
  const events: Array<{ event: string; payload?: Record<string, unknown> }> =
    [];
  const audit = {
    emit: (event: string, payload?: Record<string, unknown>) =>
      events.push({ event, payload }),
  };
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
  });
  const service = new CloudApplyService({ lanes, audit: () => audit });
  return { laneDb, sessionDb, lanes, service, events };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    jobId: "123e4567-e89b-12d3-a456-426614174000",
    repoPath: repo,
    repoUrl: REMOTE_URL,
    baseCommit: baseSha,
    diff: patch,
    vibeId: "vibe-1",
    createdByUserId: "user-1",
    ...overrides,
  };
}

async function refusal(promise: Promise<unknown>): Promise<LaneError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof LaneError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("cloud-apply helpers", () => {
  it("normalises remote URLs", () => {
    expect(normaliseRemote("https://user:tok@GitHub.com/Acme/App.git/")).toBe(
      "github.com/acme/app",
    );
    expect(normaliseRemote("git@github.com:acme/app.git")).toBe(
      "github.com/acme/app",
    );
    expect(normaliseRemote("ssh://git@github.com:22/acme/app")).toBe(
      "github.com/acme/app",
    );
    expect(normaliseRemote("/srv/repo.git")).toBeNull();
    expect(normaliseRemote("  ")).toBeNull();
  });

  it("parses configured remotes, including names with dots", () => {
    expect(
      parseRemotes(
        "remote.origin.url https://github.com/a/b.git\nremote.my.fork.url git@github.com:me/b.git\nnoise\n",
      ),
    ).toEqual([
      { name: "origin", url: "https://github.com/a/b.git" },
      { name: "my.fork", url: "git@github.com:me/b.git" },
    ]);
  });

  it("names the files git apply refuses", () => {
    expect(
      conflictFilesFrom(
        [
          "error: patch failed: src/a.ts:12",
          "error: src/a.ts: patch does not apply",
          "error: gone.ts: does not exist in index",
          "error: new.ts: already exists in working directory",
          "warning: something else",
        ].join("\n"),
      ),
    ).toEqual(["src/a.ts", "gone.ts", "new.ts"]);
  });
});

describe("submodule pointers", () => {
  it("names the paths whose gitlink the patch changes", () => {
    const diff = [
      "diff --git a/vendor/lib b/vendor/lib",
      "index 1111111..2222222 160000",
      "--- a/vendor/lib",
      "+++ b/vendor/lib",
      "@@ -1 +1 @@",
      "-Subproject commit 1111111",
      "+Subproject commit 2222222",
      "diff --git a/deps/new b/deps/new",
      "new file mode 160000",
      "index 0000000..3333333",
      "diff --git a/a.txt b/a.txt",
      "index 1111111..2222222 100644",
    ].join("\n");
    expect(submodulePathsIn(diff)).toEqual(["vendor/lib", "deps/new"]);
    expect(submodulePathsIn("diff --git a/a b/a\nindex 1..2 100644\n")).toEqual(
      [],
    );
  });
});

describe("CloudApplyService", () => {
  it("keeps an added file that the checkout's ignore rules match", async () => {
    writeFileSync(path.join(repo, ".git", "info", "exclude"), "*.log\n");
    const seed = path.join(tmp, "seed");
    writeFileSync(path.join(seed, "build.log"), "kept\n");
    await git(["add", "-f", "build.log"], seed);
    const ignoredPatch = `${await git(["diff", "--cached", "--binary"], seed)}\n`;
    await git(["reset", "-q", "--hard"], seed);
    const { service } = await make();
    const result = await service.apply(input({ diff: ignoredPatch }));
    expect(result.appliedFiles).toEqual(["build.log"]);
    expect(
      await git(["status", "--porcelain"], result.lane.worktreePath),
    ).toContain("build.log");
  });

  it("refuses a patch that changes a submodule pointer and makes no lane", async () => {
    const { service, laneDb } = await make();
    const diff = [
      "diff --git a/vendor/lib b/vendor/lib",
      "index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 160000",
      "--- a/vendor/lib",
      "+++ b/vendor/lib",
      "@@ -1 +1 @@",
      "-Subproject commit 1111111111111111111111111111111111111111",
      "+Subproject commit 2222222222222222222222222222222222222222",
      "",
    ].join("\n");
    const err = await service.apply(input({ diff })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LaneError);
    expect((err as LaneError).code).toBe("LANE_PATCH_INVALID");
    expect((err as LaneError).details["files"]).toEqual(["vendor/lib"]);
    expect(laneDb.open()).toHaveLength(0);
  });

  it("applies the patch uncommitted in a new lane at the base commit", async () => {
    const { service, events, laneDb } = await make();
    const result = await service.apply(input());
    expect(result.lane.baseSha).toBe(baseSha);
    expect(result.lane.vibeId).toBe("vibe-1");
    expect(result.appliedFiles.sort()).toEqual(["a.txt", "new.txt"]);
    const wt = result.lane.worktreePath;
    expect(readFileSync(path.join(wt, "a.txt"), "utf8")).toBe("b\n");
    expect(await git(["rev-parse", "HEAD"], wt)).toBe(baseSha);
    expect(await git(["status", "--porcelain"], repo)).toBe("");
    expect(laneDb.open()).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      event: "ai.lane.cloud_applied",
      payload: { laneId: result.lane.id, files: 2, baseCommit: baseSha },
    });
  });

  it("fetches a base commit the checkout does not have yet", async () => {
    const other = path.join(tmp, "other");
    await git(["clone", "-q", upstream, other], tmp);
    await configure(other);
    writeFileSync(path.join(other, "c.txt"), "c\n");
    await git(["add", "c.txt"], other);
    await git(["commit", "-q", "-m", "later"], other);
    await git(["push", "-q", "origin", "HEAD:main"], other);
    const later = await git(["rev-parse", "HEAD"], other);
    const { service } = await make();
    const result = await service.apply(input({ baseCommit: later }));
    expect(result.lane.baseSha).toBe(later);
    expect(
      readFileSync(path.join(result.lane.worktreePath, "c.txt"), "utf8"),
    ).toBe("c\n");
  });

  it("refuses a conflicting patch, names the files and leaves nothing behind", async () => {
    const other = path.join(tmp, "other");
    await git(["clone", "-q", upstream, other], tmp);
    await configure(other);
    writeFileSync(path.join(other, "a.txt"), "moved on\n");
    await git(["commit", "-q", "-am", "moved"], other);
    await git(["push", "-q", "origin", "HEAD:main"], other);
    const moved = await git(["rev-parse", "HEAD"], other);
    const { service, laneDb, events } = await make();
    const err = await refusal(service.apply(input({ baseCommit: moved })));
    expect(err.code).toBe("LANE_PATCH_CONFLICT");
    expect(err.status).toBe(409);
    expect(err.details["files"]).toContain("a.txt");
    expect(laneDb.open()).toHaveLength(0);
    expect(await git(["branch", "--list", "lane/*"], repo)).toBe("");
    expect(events.at(-1)).toMatchObject({
      event: "ai.lane.cloud_refused",
      payload: { code: "LANE_PATCH_CONFLICT" },
    });
  });

  it("refuses an unknown base, a truncated patch, a foreign checkout and bad input", async () => {
    const { service, laneDb } = await make();
    expect(
      (await refusal(service.apply(input({ baseCommit: "f".repeat(40) }))))
        .code,
    ).toBe("LANE_BASE_NOT_FOUND");
    expect(
      (await refusal(service.apply(input({ diffTruncated: true })))).code,
    ).toBe("LANE_PATCH_TRUNCATED");
    expect(
      (
        await refusal(
          service.apply(
            input({ repoUrl: "https://github.com/acme/other.git" }),
          ),
        )
      ).code,
    ).toBe("LANE_REMOTE_MISMATCH");
    expect(
      (await refusal(service.apply(input({ baseCommit: "HEAD~1" })))).code,
    ).toBe("LANE_BASE_NOT_FOUND");
    expect((await refusal(service.apply(input({ diff: "  " })))).code).toBe(
      "LANE_PATCH_INVALID",
    );
    const plain = path.join(tmp, "plain");
    mkdirSync(plain);
    expect(
      (await refusal(service.apply(input({ repoPath: plain })))).code,
    ).toBe("LANES_NOT_GIT");
    expect(laneDb.open()).toHaveLength(0);
  });

  it("refuses at the lane limit", async () => {
    const storage = createMockStorage();
    const laneDb = new LaneDatabase(storage);
    await laneDb.hydrate();
    const lanes = new LaneService({
      db: laneDb,
      dataDir: path.join(tmp, "data"),
      env: { VIBE_AI_MAX_LANES: "1" },
      freeBytes: () => null,
    });
    const service = new CloudApplyService({ lanes });
    await service.apply(input());
    expect((await refusal(service.apply(input()))).code).toBe(
      "LANE_LIMIT_REACHED",
    );
  });
});

describe("POST /lanes/cloud-apply", () => {
  interface Handler {
    handle(request: Request): Promise<Response>;
  }

  async function call(app: Handler, body: unknown) {
    const res = await app.handle(
      new Request("http://local/lanes/cloud-apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: res.status,
      json: (await res.json()) as Record<string, unknown>,
    };
  }

  it("applies, refuses with the reason, and answers 404 without the service", async () => {
    const { laneDb, sessionDb, lanes, service } = await make();
    const app = new Elysia().use(
      createLaneRoutes({ laneDb, lanes, sessionDb, cloudApply: service }),
    );
    const ok = await call(app, input());
    expect(ok.status).toBe(201);
    expect(ok.json["appliedFiles"]).toBeDefined();
    const bad = await call(app, input({ diffTruncated: true }));
    expect(bad.status).toBe(422);
    expect(bad.json).toMatchObject({ code: "LANE_PATCH_TRUNCATED" });
    expect(typeof bad.json["nextStep"]).toBe("string");

    const old = new Elysia().use(
      createLaneRoutes({ laneDb, lanes, sessionDb }),
    );
    expect((await call(old, input())).status).toBe(404);
  });
});
