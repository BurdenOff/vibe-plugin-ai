/**
 * BOFF-23750: lane diff, setup and prune routes, and who may run the
 * commands of a `.vibe-worktree-setup` file.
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
import { Elysia } from "elysia";
import { LaneDatabase } from "../../db/lanes.js";
import { LogDatabase } from "../../db/logs.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createLaneRoutes } from "../../routes/lanes.js";
import {
  LANE_SETUP_COMMANDS_ENV,
  laneSetupCommandsAllowed,
  type RemoteGateHostServices,
} from "../../routes/permission-guard.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import type { CommandRunner } from "../../services/lane-setup.js";
import { LaneService, runGit } from "../../services/lanes.js";
import { createMockStorage } from "../helpers/mock-storage.js";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let tmp: string;
let repo: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  LANE_SETUP_COMMANDS_ENV,
  "VIBE_ALLOW_REMOTE_FULL_AUTO",
  "VIBECONTROLS_ALLOW_REMOTE_AI_FULL_AUTO",
];

beforeEach(async () => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-lane-life-r-")));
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
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

interface Handler {
  handle(request: Request): Promise<Response>;
}

async function harness(hostServices?: RemoteGateHostServices) {
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  const laneDb = new LaneDatabase(storage);
  await Promise.all([sessionDb.hydrate(), logDb.hydrate(), laneDb.hydrate()]);
  const ran: string[][] = [];
  const runner: CommandRunner = async (argv) => {
    ran.push(argv);
    return { code: 0, output: "ok", timedOut: false };
  };
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
    commandRunner: runner,
  });
  const provider = {
    getMode: () => "cli" as const,
    getSupportedModes: () => ["cli" as const],
    createSession: async () => ({ id: "p" }),
  };
  const app: Handler = new Elysia()
    .use(
      createSessionRoutes({
        sessionDb,
        logDb,
        getAIProvider: (t) => (t === "claude" ? provider : undefined),
        listAIProviders: () => [],
        lanes,
        hostServices,
      }),
    )
    .use(createLaneRoutes({ laneDb, lanes, sessionDb, hostServices }));
  return { app, lanes, laneDb, ran };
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

describe("laneSetupCommandsAllowed", () => {
  it("is closed by default", async () => {
    expect(await laneSetupCommandsAllowed(null)).toBe(false);
    expect(
      await laneSetupCommandsAllowed({
        denyNonLocalMutation: async () => "remote",
        getConfig: async () => undefined,
      }),
    ).toBe(false);
  });

  it("opens for a local caller, the env opt-in, the stored opt-in or remote Full Auto", async () => {
    expect(
      await laneSetupCommandsAllowed({
        denyNonLocalMutation: async () => null,
      }),
    ).toBe(true);
    expect(
      await laneSetupCommandsAllowed({
        getConfig: async (key) =>
          key === "security:vibe_allow_lane_setup_commands"
            ? "true"
            : undefined,
      }),
    ).toBe(true);
    process.env[LANE_SETUP_COMMANDS_ENV] = "1";
    expect(await laneSetupCommandsAllowed(null)).toBe(true);
    delete process.env[LANE_SETUP_COMMANDS_ENV];
    process.env["VIBE_ALLOW_REMOTE_FULL_AUTO"] = "true";
    expect(await laneSetupCommandsAllowed(null)).toBe(true);
  });

  it("fails closed when the host checks throw", async () => {
    expect(
      await laneSetupCommandsAllowed({
        denyNonLocalMutation: async () => {
          throw new Error("x");
        },
        getConfig: async () => {
          throw new Error("y");
        },
      }),
    ).toBe(false);
  });
});

describe("lane setup through the routes", () => {
  it("POST /lanes runs setup commands only when the gate allows them", async () => {
    writeFileSync(path.join(repo, ".vibe-worktree-setup"), "run tool x\n");
    const closed = await harness({ denyNonLocalMutation: async () => "no" });
    const a = await call(closed.app, "POST", "/lanes", { repoPath: repo });
    expect(a.status).toBe(201);
    expect(a.json["setup"]).toMatchObject({
      status: "done",
      commandsAllowed: false,
    });
    expect(closed.ran).toEqual([]);

    const open = await harness({ denyNonLocalMutation: async () => null });
    const b = await call(open.app, "POST", "/lanes", { repoPath: repo });
    await open.lanes.waitForSetup(String(b.json["id"]));
    expect(open.ran).toEqual([["tool", "x"]]);
  });

  it("POST /sessions with a lane applies the setup too", async () => {
    writeFileSync(path.join(repo, ".env"), "K=1");
    writeFileSync(path.join(repo, ".vibe-worktree-setup"), "link .env\n");
    const { app, laneDb } = await harness();
    const res = await call(app, "POST", "/sessions", {
      name: "with setup",
      agentType: "claude",
      lane: { repoPath: repo },
    });
    expect(res.status).toBe(201);
    const lane = laneDb.all()[0];
    expect(lane?.setup?.steps[0]).toMatchObject({ status: "ok", linked: true });
  });

  it("GET /lanes/repo shows the setup summary", async () => {
    writeFileSync(path.join(repo, ".vibe-worktree-setup"), "copy .env\n");
    const { app } = await harness();
    const res = await call(
      app,
      "GET",
      `/lanes/repo?path=${encodeURIComponent(repo)}`,
    );
    expect(res.json["setup"]).toMatchObject({ copies: 1, links: 0 });
  });

  it("POST /lanes/:id/setup runs it again and names a missing file", async () => {
    const { app } = await harness();
    const created = await call(app, "POST", "/lanes", { repoPath: repo });
    const id = String(created.json["id"]);
    const none = await call(app, "POST", `/lanes/${id}/setup`);
    expect(none.status).toBe(404);
    expect(none.json["code"]).toBe("LANE_NO_SETUP");
    writeFileSync(path.join(repo, "b.env"), "B");
    writeFileSync(path.join(repo, ".vibe-worktree-setup"), "copy b.env\n");
    const again = await call(app, "POST", `/lanes/${id}/setup`);
    expect(again.status).toBe(202);
    expect(again.json["setup"]).toMatchObject({ status: "done" });
  });
});

describe("GET /lanes/:id/diff", () => {
  it("returns the lane's diff and refuses an unknown lane", async () => {
    const { app } = await harness();
    const created = await call(app, "POST", "/lanes", { repoPath: repo });
    const id = String(created.json["id"]);
    const wt = String(created.json["worktreePath"]);
    writeFileSync(path.join(wt, "a.txt"), "a\nb\n");
    const res = await call(app, "GET", `/lanes/${id}/diff?maxBytes=4096`);
    expect(res.status).toBe(200);
    expect(res.json["files"]).toEqual([
      {
        path: "a.txt",
        additions: 1,
        deletions: 0,
        binary: false,
        untracked: false,
      },
    ]);
    expect(String(res.json["patch"])).toContain("+b");
    const bad = await call(app, "GET", "/lanes/nope/diff?maxBytes=abc");
    expect(bad.status).toBe(404);
    expect(bad.json["code"]).toBe("LANE_NOT_FOUND");
  });
});

describe("POST /lanes/prune", () => {
  it("previews with dryRun and prunes without it", async () => {
    const { app } = await harness();
    const dry = await call(app, "POST", "/lanes/prune", { dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.json).toMatchObject({
      dryRun: true,
      finishedStale: [],
      staleDays: 14,
      historyDays: 30,
    });
    const real = await call(app, "POST", "/lanes/prune");
    expect(real.json["dryRun"]).toBe(false);
  });
});
