/**
 * BOFF-23750: lane routes and starting an AI session in a lane.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Elysia } from "elysia";
import { LaneDatabase } from "../../db/lanes.js";
import { LogDatabase } from "../../db/logs.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createLaneRoutes, laneErrorResponse } from "../../routes/lanes.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { LaneService, runGit } from "../../services/lanes.js";
import { createMockStorage } from "../helpers/mock-storage.js";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-lane-routes-")));
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "lanes@test.invalid"], repo);
  await git(["config", "user.name", "Lanes Test"], repo);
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

interface Harness {
  app: Handler;
  sessionDb: SessionDatabase;
  laneDb: LaneDatabase;
  created: Array<Record<string, unknown>>;
  failCreate: { value: boolean };
}

async function harness(withLanes = true): Promise<Harness> {
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  const laneDb = new LaneDatabase(storage);
  await Promise.all([sessionDb.hydrate(), logDb.hydrate(), laneDb.hydrate()]);
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
  });
  const created: Array<Record<string, unknown>> = [];
  const failCreate = { value: false };
  const provider = {
    getMode: () => "cli" as const,
    getSupportedModes: () => ["cli" as const],
    createSession: async (config: Record<string, unknown>) => {
      if (failCreate.value) throw new Error("provider down");
      created.push(config);
      return { id: "p" };
    },
  };
  const app = new Elysia()
    .use(
      createSessionRoutes({
        sessionDb,
        logDb,
        getAIProvider: (t) => (t === "claude" ? provider : undefined),
        listAIProviders: () => [],
        ...(withLanes ? { lanes } : {}),
      }),
    )
    .use(createLaneRoutes({ laneDb, lanes, sessionDb }));
  return { app, sessionDb, laneDb, created, failCreate };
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

describe("lane routes", () => {
  it("GET /lanes/repo says whether lanes are offered", async () => {
    const { app } = await harness();
    const yes = await call(
      app,
      "GET",
      `/lanes/repo?path=${encodeURIComponent(repo)}`,
    );
    expect(yes.status).toBe(200);
    expect(yes.json).toMatchObject({
      isGitRepo: true,
      defaultBase: "main",
      limits: { max: 8, open: 0 },
    });
    const plain = path.join(tmp, "plain");
    mkdirSync(plain);
    const no = await call(
      app,
      "GET",
      `/lanes/repo?path=${encodeURIComponent(plain)}`,
    );
    expect(no.json["isGitRepo"]).toBe(false);
    expect(String(no.json["reason"])).toContain("not inside a Git repository");
  });

  it("creates, lists, reads and finishes a lane", async () => {
    const { app } = await harness();
    const created = await call(app, "POST", "/lanes", {
      repoPath: repo,
      name: "Docs",
      vibeId: "v1",
    });
    expect(created.status).toBe(201);
    const id = String(created.json["id"]);
    expect(created.json["live"]).toMatchObject({
      exists: true,
      changedFiles: 0,
    });

    const list = await call(app, "GET", "/lanes?vibeId=v1");
    expect(list.json["total"]).toBe(1);
    expect((await call(app, "GET", "/lanes?vibeId=other")).json["total"]).toBe(
      0,
    );

    const one = await call(app, "GET", `/lanes/${id}`);
    expect(one.json["branch"]).toBe(created.json["branch"]);
    expect((await call(app, "GET", "/lanes/nope")).status).toBe(404);

    writeFileSync(
      path.join(String(created.json["worktreePath"]), "x.txt"),
      "x\n",
    );
    const refused = await call(app, "POST", `/lanes/${id}/finish`, {});
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({
      code: "LANE_HAS_UNSAVED_WORK",
      uncommittedFiles: ["x.txt"],
    });
    const done = await call(app, "POST", `/lanes/${id}/finish`, {
      confirm: refused.json["confirm"],
    });
    expect(done.status).toBe(200);
    expect(done.json["discardedFiles"]).toEqual(["x.txt"]);

    const withFinished = await call(app, "GET", "/lanes?includeFinished=1");
    expect(withFinished.json["total"]).toBe(1);
    expect((await call(app, "GET", "/lanes")).json["total"]).toBe(0);
  });

  it("POST /lanes refuses a plain folder with a next step", async () => {
    const { app } = await harness();
    const plain = path.join(tmp, "plain");
    mkdirSync(plain);
    const res = await call(app, "POST", "/lanes", { repoPath: plain });
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("LANES_NOT_GIT");
    expect(String(res.json["nextStep"])).toContain("git init");
  });

  it("POST /lanes/recover runs the restart scan", async () => {
    const { app } = await harness();
    const res = await call(app, "POST", "/lanes/recover");
    expect(res.json).toEqual({ missing: [], recovered: [] });
  });

  it("refuses to finish while the lane's session is processing", async () => {
    const { app, sessionDb } = await harness();
    const res = await call(app, "POST", "/sessions", {
      name: "Busy",
      agentType: "claude",
      lane: { repoPath: repo },
    });
    const laneId = String(
      (res.json["config"] as Record<string, Record<string, unknown>>)["lane"]?.[
        "id"
      ],
    );
    sessionDb.update(String(res.json["id"]), { status: "processing" });
    const busy = await call(app, "POST", `/lanes/${laneId}/finish`, {});
    expect(busy.status).toBe(409);
    expect(busy.json["code"]).toBe("LANE_BUSY");
  });

  it("laneErrorResponse rethrows errors that are not lane errors", () => {
    expect(() => laneErrorResponse(new Error("boom"), {})).toThrow("boom");
  });
});

describe("POST /sessions with a lane", () => {
  it("starts the session in its own worktree and links the lane", async () => {
    const { app, laneDb, created } = await harness();
    const res = await call(app, "POST", "/sessions", {
      name: "Refactor",
      agentType: "claude",
      vibeId: "v1",
      config: {
        workingDirectory: "/somewhere/else",
        lane: { id: "forged" },
      },
      lane: { repoPath: repo, baseRef: "main" },
    });
    expect(res.status).toBe(201);
    const config = res.json["config"] as Record<string, unknown>;
    const lane = config["lane"] as Record<string, unknown>;
    expect(lane["id"]).not.toBe("forged");
    expect(lane["baseRef"]).toBe("main");
    const record = laneDb.getById(String(lane["id"]));
    expect(record?.sessionId).toBe(String(res.json["id"]));
    expect(record?.vibeId).toBe("v1");
    expect(config["workingDirectory"]).toBe(record?.worktreePath);
    expect(created[0]?.["workingDirectory"]).toBe(record?.worktreePath);

    // A client cannot move the session out of its lane later.
    const put = await call(
      app,
      "PUT",
      `/sessions/${String(res.json["id"])}/config`,
      {
        config: { workingDirectory: "/etc", lane: { id: "x" }, model: "m" },
      },
    );
    const putConfig = put.json["config"] as Record<string, unknown>;
    expect(putConfig["workingDirectory"]).toBe(record?.worktreePath);
    expect((putConfig["lane"] as Record<string, unknown>)["id"]).toBe(
      lane["id"],
    );
    expect(putConfig["model"]).toBe("m");
  });

  it("drops a forged lane when no lane is requested", async () => {
    const { app } = await harness();
    const res = await call(app, "POST", "/sessions", {
      name: "Plain",
      agentType: "claude",
      config: { lane: { id: "forged" } },
    });
    expect(res.status).toBe(201);
    expect(
      (res.json["config"] as Record<string, unknown>)["lane"],
    ).toBeUndefined();
  });

  it("returns the lane refusal for a folder that is not a repository", async () => {
    const { app, sessionDb } = await harness();
    const plain = path.join(tmp, "plain");
    mkdirSync(plain);
    const res = await call(app, "POST", "/sessions", {
      name: "X",
      agentType: "claude",
      lane: { repoPath: plain },
    });
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("LANES_NOT_GIT");
    expect(sessionDb.list().total).toBe(0);
  });

  it("removes the new lane again when the provider fails to start", async () => {
    const { app, laneDb, failCreate } = await harness();
    failCreate.value = true;
    const res = await call(app, "POST", "/sessions", {
      name: "Fails",
      agentType: "claude",
      lane: { repoPath: repo },
    });
    expect(res.status).toBe(500);
    const all = laneDb.all();
    expect(all).toHaveLength(1);
    expect(all[0]?.status).toBe("finished");
    expect(existsSync(all[0]?.worktreePath ?? "")).toBe(false);
  });

  it("says how to update an agent whose plugin has no lanes", async () => {
    const { app } = await harness(false);
    const res = await call(app, "POST", "/sessions", {
      name: "Old",
      agentType: "claude",
      lane: { repoPath: repo },
    });
    expect(res.status).toBe(501);
    expect(res.json["code"]).toBe("LANES_UNAVAILABLE");
  });
});
