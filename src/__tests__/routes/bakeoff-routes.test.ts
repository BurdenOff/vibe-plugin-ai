/**
 * BOFF-23751: bake-offs. One prompt on two or three harnesses, each in its
 * own lane from the same base commit; caps, limits, failures, winner and
 * restart. Runs on a real Git repository with fake harnesses.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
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
import { BakeoffDatabase } from "../../db/bakeoffs.js";
import { LaneDatabase } from "../../db/lanes.js";
import { LogDatabase } from "../../db/logs.js";
import { SessionDatabase } from "../../db/sessions.js";
import type { StorageProvider } from "../../db/storage-provider-types.js";
import { createBakeoffRoutes } from "../../routes/bakeoffs.js";
import { createLaneRoutes } from "../../routes/lanes.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import {
  BakeoffError,
  BakeoffService,
  type CliLookupHost,
  findCliBinary,
  type InternalCall,
  median,
  resolveEntrantMode,
  validateStartInput,
} from "../../services/bakeoff.js";
import { LaneService, runGit } from "../../services/lanes.js";
import { ReplyTurnStore } from "../../services/reply-turns.js";
import { createMockStorage } from "../helpers/mock-storage.js";

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A deferred whose rejection never counts as unhandled. */
function quiet<T>(d: ReturnType<typeof deferred<T>>) {
  d.promise.catch(() => undefined);
  return d;
}

let tmp: string;
let repo: string;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-bakeoff-")));
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "bakeoff@test.invalid"], repo);
  await git(["config", "user.name", "Bakeoff Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  await git(["add", "a.txt"], repo);
  await git(["commit", "-q", "-m", "init"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface FakeHarness {
  /** Resolves or rejects the running prompt of this harness. */
  done: ReturnType<typeof deferred<{ content: string }>>;
  cancelled: string[];
  failCreate: boolean;
  /** File the harness writes into its working folder. */
  writes: { file: string; text: string } | null;
  provider: Record<string, unknown>;
}

function fakeHarness(sessionDb: () => SessionDatabase): FakeHarness {
  const h: FakeHarness = {
    done: quiet(deferred<{ content: string }>()),
    cancelled: [],
    failCreate: false,
    writes: null,
    provider: {},
  };
  h.provider = {
    getMode: () => "cli" as const,
    getSupportedModes: () => ["cli" as const],
    getSupportedPermissionModes: () => ["plan", "acceptEdits"],
    createSession: async () => {
      if (h.failCreate) throw new Error("harness is signed out");
      return { id: "p" };
    },
    sendPrompt: async (sessionId: string) => {
      const s = sessionDb().getById(sessionId);
      const wd = s?.config["workingDirectory"];
      if (h.writes && typeof wd === "string") {
        writeFileSync(path.join(wd, h.writes.file), h.writes.text);
      }
      return h.done.promise;
    },
    cancelRequest: async (sessionId: string) => {
      h.cancelled.push(sessionId);
      h.done.reject(new Error("cancelled"));
    },
    listModels: async () => [
      { id: "m-priced", inputPricePerMToken: 1000, outputPricePerMToken: 1000 },
    ],
  };
  return h;
}

interface World {
  storage: StorageProvider;
  app: { handle(r: Request): Promise<Response> };
  service: BakeoffService;
  sessionDb: SessionDatabase;
  logDb: LogDatabase;
  laneDb: LaneDatabase;
  db: BakeoffDatabase;
  claude: FakeHarness;
  codex: FakeHarness;
  clock: { ms: number };
  audit: Array<{ event: string; payload?: Record<string, unknown> }>;
  proofRoutes: boolean;
  packReads: string[];
  /** Every call the service made to the plugin's own routes. */
  calls: Array<{
    method: string;
    path: string;
    body?: Record<string, unknown>;
  }>;
}

async function world(
  opts: {
    maxLanes?: string;
    storage?: StorageProvider;
    proof?: "passed" | "none" | "already_running";
  } = {},
): Promise<World> {
  const storage = opts.storage ?? createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  const laneDb = new LaneDatabase(storage);
  const db = new BakeoffDatabase(storage);
  await Promise.all([
    sessionDb.hydrate(),
    logDb.hydrate(),
    laneDb.hydrate(),
    db.hydrate(),
  ]);
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: opts.maxLanes ? { VIBE_AI_MAX_LANES: opts.maxLanes } : {},
    freeBytes: () => null,
  });
  const claude = fakeHarness(() => sessionDb);
  const codex = fakeHarness(() => sessionDb);
  const providers: Record<string, Record<string, unknown>> = {
    claude: claude.provider,
    codex: codex.provider,
  };
  const clock = { ms: Date.parse("2026-12-28T10:00:00Z") };
  const audit: World["audit"] = [];
  const replyTurns = new ReplyTurnStore();
  const service = new BakeoffService({
    db,
    laneDb,
    lanes,
    sessionDb,
    logDb,
    replyTurns,
    getAIProvider: (n) => providers[n],
    audit: () => ({ emit: (event, payload) => audit.push({ event, payload }) }),
    now: () => new Date(clock.ms),
  });
  let call: InternalCall | null = null;
  // Proof checks (BOFF-23754) answer only when the test asks for them.
  let packs = 0;
  const packReads: string[] = [];
  const proofRoutes = new Elysia()
    .post("/proof/runs", ({ set }) => {
      if (opts.proof === "already_running") {
        set.status = 409;
        return {
          error: "The checks of this lane are already running.",
          code: "PROOF_RUN_ACTIVE",
          nextStep: "Wait for them to end, or cancel the run.",
          packId: "pack-user",
        };
      }
      if (opts.proof !== "passed") {
        set.status = 404;
        return "NOT_FOUND";
      }
      set.status = 202;
      packs += 1;
      return { id: `pack-${packs}`, status: "running" };
    })
    .get("/proof/packs/:id", ({ params }) => {
      packReads.push(params.id);
      return { status: "passed", passed: true };
    });
  const app = new Elysia()
    .use(
      createSessionRoutes({
        sessionDb,
        logDb,
        getAIProvider: (n) => providers[n],
        listAIProviders: () => [],
        lanes,
        replyTurns,
      }),
    )
    .use(createLaneRoutes({ laneDb, lanes, sessionDb }))
    .use(createBakeoffRoutes({ bakeoffs: () => service, internal: () => call }))
    .use(proofRoutes);
  const calls: World["calls"] = [];
  call = async (method, p, body) => {
    calls.push({ method, path: p, ...(body ? { body } : {}) });
    const res = await app.handle(
      new Request(`http://localhost${p}`, {
        method,
        ...(body
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      }),
    );
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // Elysia answers an unknown route with plain text.
    }
    return { status: res.status, json };
  };
  service.setInternalCall(call);
  return {
    storage,
    app,
    service,
    sessionDb,
    logDb,
    laneDb,
    db,
    claude,
    codex,
    clock,
    audit,
    proofRoutes: opts.proof === "passed",
    calls,
    packReads,
  };
}

async function http(
  w: World,
  method: string,
  p: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await w.app.handle(
    new Request(`http://localhost${p}`, {
      method,
      ...(body !== undefined
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    }),
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

const startBody = (extra: Record<string, unknown> = {}) => ({
  name: "Fix login",
  prompt: "Add a b.txt file",
  repoPath: repo,
  costCapUsd: 2,
  timeLimitMinutes: 30,
  vibeId: "vibe-1",
  createdByUserId: "user-1",
  entrants: [
    { harness: "claude", model: "m-priced", permissionMode: "acceptEdits" },
    { harness: "codex", model: "m-priced" },
  ],
  ...extra,
});

/** Let background turns settle. */
const settle = () => new Promise((r) => setTimeout(r, 20));

type Entrant = {
  id: string;
  status: string;
  reason: string | null;
  laneId: string;
  branch: string;
  sessionId: string;
  laneFinished: boolean;
  metrics: {
    changedFiles: number;
    additions: number;
    hasTokens: boolean;
    costUsd: number | null;
  } | null;
  proof: { state: string };
};
const entrantsOf = (j: Record<string, unknown>) => j["entrants"] as Entrant[];

describe("bake-off input rules", () => {
  it("refuses more than three entrants, a missing cap and a missing time limit", () => {
    const base = {
      prompt: "x",
      repoPath: "/r",
      costCapUsd: 1,
      timeLimitMinutes: 10,
    };
    expect(() =>
      validateStartInput({
        ...base,
        entrants: [
          { harness: "a" },
          { harness: "b" },
          { harness: "c" },
          { harness: "d" },
        ],
      }),
    ).toThrow(/at most 3/);
    expect(() =>
      validateStartInput({ ...base, entrants: [{ harness: "a" }] }),
    ).toThrow(/at least 2/);
    expect(() =>
      validateStartInput({
        ...base,
        costCapUsd: 0,
        entrants: [{ harness: "a" }, { harness: "b" }],
      }),
    ).toThrow(/cost cap/);
    expect(() =>
      validateStartInput({
        ...base,
        timeLimitMinutes: 0,
        entrants: [{ harness: "a" }, { harness: "b" }],
      }),
    ).toThrow(/time limit/);
    expect(() =>
      validateStartInput({
        ...base,
        entrants: [
          { harness: "a", model: "m" },
          { harness: "a", model: "m" },
        ],
      }),
    ).toThrow(/twice/);
  });

  it("takes the median", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 10])).toBe(2.5);
  });
});

describe("entrant mode", () => {
  it("picks CLI when the harness has its command-line tool", () => {
    const provider = {
      getMode: () => "sdk" as const,
      getSupportedModes: () => ["sdk" as const, "cli" as const],
      getCliLaunchSpec: () => ({ binary: "claude" }),
    };
    expect(resolveEntrantMode("claude", provider, () => true)).toBe("cli");
  });

  it("refuses with the install step when the command-line tool is missing", () => {
    const provider = {
      getDisplayName: () => "OpenAI Codex",
      getSupportedModes: () => ["sdk" as const, "cli" as const],
      getCliLaunchSpec: () => ({ binary: "codex" }),
    };
    let err: unknown = null;
    try {
      resolveEntrantMode("codex", provider, () => false);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BakeoffError);
    const json = (err as BakeoffError).toBody();
    expect(json["code"]).toBe("BAKEOFF_HARNESS_CHAT_ONLY");
    expect(String(json["error"])).toContain("OpenAI Codex");
    expect(String(json["nextStep"])).toContain("codex");
  });

  it("refuses an SDK-only harness", () => {
    expect(() =>
      resolveEntrantMode("openai-compat", {
        getSupportedModes: () => ["sdk" as const],
      }),
    ).toThrow("can only chat");
  });

  it("treats a provider without mode methods as CLI", () => {
    expect(resolveEntrantMode("aider", {}, () => true)).toBe("cli");
  });
});

describe("harness CLI lookup", () => {
  function host(
    files: string[],
    over: Partial<CliLookupHost> = {},
  ): CliLookupHost {
    const set = new Set(files);
    return {
      platform: "linux",
      env: { PATH: "/usr/bin:/bin" },
      home: "/home/dev",
      exists: (p) => set.has(p),
      ...over,
    };
  }

  it("finds a CLI on the agent's PATH first", () => {
    expect(
      findCliBinary(
        "claude",
        host(["/usr/bin/claude", "/home/dev/.local/bin/claude"]),
      ),
    ).toBe("/usr/bin/claude");
  });

  it("finds Claude Code in ~/.local/bin when the agent's PATH is short (systemd, launchd)", () => {
    expect(findCliBinary("claude", host(["/home/dev/.local/bin/claude"]))).toBe(
      "/home/dev/.local/bin/claude",
    );
  });

  it("finds a CLI in Bun's global bin, honouring BUN_INSTALL", () => {
    expect(findCliBinary("codex", host(["/home/dev/.bun/bin/codex"]))).toBe(
      "/home/dev/.bun/bin/codex",
    );
    expect(
      findCliBinary(
        "codex",
        host(["/opt/bun/bin/codex"], {
          env: { PATH: "/usr/bin", BUN_INSTALL: "/opt/bun" },
        }),
      ),
    ).toBe("/opt/bun/bin/codex");
  });

  it("finds a CLI in npm's per-user prefix, /usr/local/bin and Homebrew", () => {
    expect(
      findCliBinary("gemini", host(["/home/dev/.npm-global/bin/gemini"])),
    ).toBe("/home/dev/.npm-global/bin/gemini");
    expect(findCliBinary("aider", host(["/usr/local/bin/aider"]))).toBe(
      "/usr/local/bin/aider",
    );
    expect(
      findCliBinary(
        "opencode",
        host(["/opt/homebrew/bin/opencode"], { platform: "darwin" }),
      ),
    ).toBe("/opt/homebrew/bin/opencode");
  });

  it("finds a CLI the plugins' installer put into the tool cache", () => {
    expect(
      findCliBinary(
        "opencode",
        host(["/home/dev/.boff/vibecontrols/tools/opencode/opencode"]),
      ),
    ).toBe("/home/dev/.boff/vibecontrols/tools/opencode/opencode");
  });

  it("uses Windows executable names and npm's AppData folder", () => {
    expect(
      findCliBinary(
        "claude",
        host(["/Users/dev/AppData/Roaming/npm/claude.cmd"], {
          platform: "win32",
          env: { Path: "C:/Windows", APPDATA: "/Users/dev/AppData/Roaming" },
          home: "/Users/dev",
        }),
      ),
    ).toBe("/Users/dev/AppData/Roaming/npm/claude.cmd");
  });

  it("returns null when the CLI is nowhere", () => {
    expect(findCliBinary("claude", host([]))).toBeNull();
    expect(findCliBinary("", host(["/usr/bin/"]))).toBeNull();
  });

  it("lets a bake-off use a CLI found outside PATH instead of refusing it", () => {
    const provider = {
      getMode: () => "sdk" as const,
      getSupportedModes: () => ["sdk" as const, "cli" as const],
      getCliLaunchSpec: () => ({ binary: "claude" }),
    };
    const h = host(["/home/dev/.local/bin/claude"]);
    expect(
      resolveEntrantMode(
        "claude",
        provider,
        (b) => findCliBinary(b, h) !== null,
      ),
    ).toBe("cli");
    expect(() =>
      resolveEntrantMode(
        "claude",
        provider,
        (b) => findCliBinary(b, host([])) !== null,
      ),
    ).toThrow("claude was not found");
  });
});

describe("bake-off routes (BOFF-23751)", () => {
  it("refuses over the agent's lane limit before anything starts", async () => {
    const w = await world({ maxLanes: "1" });
    const res = await http(w, "POST", "/bakeoffs", startBody());
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("BAKEOFF_LANE_LIMIT");
    expect(String(res.json["nextStep"])).toContain("VIBE_AI_MAX_LANES");
    expect(w.laneDb.all()).toHaveLength(0);
    expect(w.sessionDb.list().items).toHaveLength(0);
    expect(w.db.all()).toHaveLength(0);
  });

  it("runs every entrant in CLI mode, also when the harness defaults to its chat-only SDK mode", async () => {
    const w = await world();
    const setModes: string[] = [];
    Object.assign(w.claude.provider, {
      // An API key is set, so the provider itself would pick SDK mode.
      getMode: () => "sdk" as const,
      getSupportedModes: () => ["sdk" as const, "cli" as const],
      getCliLaunchSpec: () => ({ binary: "sh" }),
      setMode: (m: string) => setModes.push(m),
    });
    const res = await http(
      w,
      "POST",
      "/bakeoffs",
      startBody({
        entrants: [
          // An older app sends the provider's default mode.
          { harness: "claude", model: "m-priced", mode: "sdk" },
          { harness: "codex", model: "m-priced" },
        ],
      }),
    );
    expect(res.status).toBe(201);
    const modes = (res.json["entrants"] as Array<{ mode: string }>).map(
      (e) => e.mode,
    );
    expect(modes).toEqual(["cli", "cli"]);
    expect(setModes.length).toBeGreaterThan(0);
    expect(setModes.every((m) => m === "cli")).toBe(true);
    const sends = w.calls.filter((c) => c.path.endsWith("/send"));
    expect(sends).toHaveLength(2);
    for (const s of sends) expect(s.body?.["mode"]).toBe("cli");
  });

  it("refuses a harness that can only chat before anything starts", async () => {
    const w = await world();
    Object.assign(w.codex.provider, {
      getMode: () => "sdk" as const,
      getSupportedModes: () => ["sdk" as const],
    });
    const res = await http(w, "POST", "/bakeoffs", startBody());
    expect(res.status).toBe(409);
    expect(res.json["code"]).toBe("BAKEOFF_HARNESS_CHAT_ONLY");
    expect(String(res.json["error"])).toContain("cannot change files");
    expect(String(res.json["nextStep"])).toContain("command-line tool");
    expect(w.laneDb.all()).toHaveLength(0);
    expect(w.sessionDb.list().items).toHaveLength(0);
    expect(w.db.all()).toHaveLength(0);
  });

  it("refuses four entrants with a clear message", async () => {
    const w = await world();
    const res = await http(
      w,
      "POST",
      "/bakeoffs",
      startBody({
        entrants: [
          { harness: "claude" },
          { harness: "codex" },
          { harness: "claude", model: "x" },
          { harness: "codex", model: "y" },
        ],
      }),
    );
    expect(res.status).toBe(400);
    expect(res.json["code"]).toBe("BAKEOFF_TOO_MANY_ENTRANTS");
    expect(w.laneDb.all()).toHaveLength(0);
  });

  it("undoes everything when one entrant cannot start", async () => {
    const w = await world();
    w.codex.failCreate = true;
    const res = await http(w, "POST", "/bakeoffs", startBody());
    expect(res.status).toBe(502);
    expect(res.json["code"]).toBe("BAKEOFF_START_FAILED");
    expect(String(res.json["error"])).toContain("codex");
    expect(w.laneDb.all()).toHaveLength(0);
    expect(w.sessionDb.list().items).toHaveLength(0);
    expect(w.db.all()).toHaveLength(0);
    const branches = await git(["branch", "--list", "bakeoff/*"], repo);
    expect(branches).toBe("");
  });

  it("runs every entrant in its own lane from one base commit; a failed one does not block the other", async () => {
    const w = await world();
    w.claude.writes = { file: "b.txt", text: "one\ntwo\n" };
    const res = await http(
      w,
      "POST",
      "/bakeoffs",
      startBody({
        entrants: [
          { harness: "claude", model: "m-unpriced" },
          { harness: "codex", model: "m-priced" },
        ],
      }),
    );
    expect(res.status).toBe(201);
    const id = String(res.json["id"]);
    const baseSha = await git(["rev-parse", "HEAD"], repo);
    expect(res.json["baseSha"]).toBe(baseSha);
    const [e1, e2] = entrantsOf(res.json);
    expect(e1?.status).toBe("running");
    expect(e2?.status).toBe("running");
    expect(e1?.laneId).not.toBe(e2?.laneId);
    for (const e of [e1, e2]) {
      const lane = w.laneDb.getById(String(e?.laneId));
      expect(lane?.baseSha).toBe(baseSha);
      expect(lane?.branch.startsWith("bakeoff/")).toBe(true);
    }
    expect(w.audit.map((a) => a.event)).toContain("ai.bakeoff.started");

    // Codex's process dies; Claude finishes.
    w.codex.done.reject(new Error("codex exited with code 137"));
    w.claude.done.resolve({ content: "done" });
    await settle();
    await w.service.tick();
    await w.service.tick();

    const got = await http(w, "GET", `/bakeoffs/${id}`);
    const [c, x] = entrantsOf(got.json);
    expect(c?.status).toBe("completed");
    expect(c?.metrics?.changedFiles).toBe(1);
    expect(c?.metrics?.additions).toBe(2);
    // No list price for the model: cost is unknown, never zero.
    expect(c?.metrics?.costUsd).toBeNull();
    // No proof routes on this agent.
    expect(c?.proof.state).toBe("not_configured");
    expect(x?.status).toBe("failed");
    expect(String(x?.reason)).toContain("137");
    expect(got.json["status"]).toBe("finished");
  });

  it("stops an entrant at the time limit and another at the cost cap", async () => {
    const w = await world();
    const res = await http(w, "POST", "/bakeoffs", startBody());
    const id = String(res.json["id"]);
    const [e1, e2] = entrantsOf(res.json);
    // Codex reports 2000 output tokens at 1000 USD per million: 2 USD = cap.
    w.logDb.append({
      sessionId: String(e2?.sessionId),
      type: "output",
      content: "partial",
      tokenCount: 2000,
      model: "m-priced",
    });
    await w.service.tick();
    let got = await http(w, "GET", `/bakeoffs/${id}`);
    expect(entrantsOf(got.json)[1]?.status).toBe("stopped_at_cap");
    expect(entrantsOf(got.json)[0]?.status).toBe("running");
    expect(w.codex.cancelled).toEqual([String(e2?.sessionId)]);

    w.clock.ms += 31 * 60_000;
    await w.service.tick();
    got = await http(w, "GET", `/bakeoffs/${id}`);
    expect(entrantsOf(got.json)[0]?.status).toBe("timed_out");
    expect(w.claude.cancelled).toEqual([String(e1?.sessionId)]);
    expect(got.json["status"]).toBe("finished");
  });

  it("follows a run of the lane's checks that someone else already started", async () => {
    const w = await world({ proof: "already_running" });
    w.claude.writes = { file: "b.txt", text: "claude\n" };
    w.codex.writes = { file: "c.txt", text: "codex\n" };
    const res = await http(w, "POST", "/bakeoffs", startBody());
    const id = String(res.json["id"]);
    w.claude.done.resolve({ content: "ok" });
    w.codex.done.resolve({ content: "ok" });
    await settle();
    await w.service.tick();
    await w.service.tick();
    const got = await http(w, "GET", `/bakeoffs/${id}`);
    expect(entrantsOf(got.json)[0]?.proof.state).toBe("passed");
    expect(w.packReads).toContain("pack-user");
  });

  it("asks before discarding the other lanes' work, then keeps the winner and every branch", async () => {
    const w = await world({ proof: "passed" });
    w.claude.writes = { file: "b.txt", text: "claude\n" };
    w.codex.writes = { file: "c.txt", text: "codex\n" };
    const res = await http(w, "POST", "/bakeoffs", startBody());
    const id = String(res.json["id"]);
    w.claude.done.resolve({ content: "ok" });
    w.codex.done.resolve({ content: "ok" });
    await settle();
    await w.service.tick();
    await w.service.tick();
    let got = await http(w, "GET", `/bakeoffs/${id}`);
    expect(entrantsOf(got.json)[0]?.proof.state).toBe("passed");

    const first = await http(w, "POST", `/bakeoffs/${id}/winner`, {
      entrantId: "e1",
    });
    expect(first.status).toBe(409);
    expect(first.json["code"]).toBe("BAKEOFF_CONFIRM_NEEDED");
    const lanes = first.json["lanes"] as Array<{
      laneId: string;
      confirm: string;
      uncommittedFiles: string[];
    }>;
    expect(lanes).toHaveLength(1);
    expect(lanes[0]?.uncommittedFiles).toEqual(["c.txt"]);
    // Nothing was finished by the refusal.
    expect(w.laneDb.getById(String(lanes[0]?.laneId))?.status).toBe("active");

    const confirm = { [String(lanes[0]?.laneId)]: String(lanes[0]?.confirm) };
    const second = await http(w, "POST", `/bakeoffs/${id}/winner`, {
      entrantId: "e1",
      confirm,
      userId: "user-1",
    });
    expect(second.status).toBe(200);
    expect(second.json["status"]).toBe("decided");
    expect(second.json["winnerEntrantId"]).toBe("e1");
    got = await http(w, "GET", `/bakeoffs/${id}`);
    const [win, lose] = entrantsOf(got.json);
    expect(w.laneDb.getById(win!.laneId)?.status).toBe("active");
    expect(existsSync(w.laneDb.getById(win!.laneId)!.worktreePath)).toBe(true);
    expect(w.laneDb.getById(lose!.laneId)?.status).toBe("finished");
    expect(lose?.laneFinished).toBe(true);
    const branches = await git(["branch", "--list", "bakeoff/*"], repo);
    expect(branches).toContain(win!.branch);
    expect(branches).toContain(lose!.branch);
    expect(w.audit.map((a) => a.event)).toContain("ai.bakeoff.winner");
    // The losing lane went through the Finish-lane route, so its rules (and
    // the proof gate on agents that have it) apply, with checks skipped.
    expect(
      w.calls.find(
        (c) =>
          c.method === "POST" && c.path === `/lanes/${lose!.laneId}/finish`,
      )?.body,
    ).toEqual({ confirm: confirm[lose!.laneId], skipChecks: true });

    const again = await http(w, "POST", `/bakeoffs/${id}/winner`, {
      entrantId: "e2",
    });
    expect(again.json["code"]).toBe("BAKEOFF_DECIDED");
  });

  it("refuses a winner whose lane was finished outside the bake-off", async () => {
    const w = await world();
    const res = await http(w, "POST", "/bakeoffs", startBody());
    const id = String(res.json["id"]);
    w.claude.done.resolve({ content: "ok" });
    w.codex.done.resolve({ content: "ok" });
    await settle();
    await w.service.tick();
    let got = await http(w, "GET", `/bakeoffs/${id}`);
    const [first] = entrantsOf(got.json);
    // Idle clean-up or a manual Finish lane removed the first lane.
    const done = await http(w, "POST", `/lanes/${first!.laneId}/finish`, {});
    expect(done.status).toBe(200);

    const refused = await http(w, "POST", `/bakeoffs/${id}/winner`, {
      entrantId: "e1",
    });
    expect(refused.status).toBe(409);
    expect(refused.json["code"]).toBe("BAKEOFF_WINNER_NOT_READY");
    got = await http(w, "GET", `/bakeoffs/${id}`);
    expect(entrantsOf(got.json)[0]?.laneFinished).toBe(true);
    expect(got.json["status"]).not.toBe("decided");

    const other = await http(w, "POST", `/bakeoffs/${id}/winner`, {
      entrantId: "e2",
    });
    expect(other.status).toBe(200);
    expect(other.json["winnerEntrantId"]).toBe("e2");
  });

  it("does not let a running entrant win, and Cancel all stops every running one", async () => {
    const w = await world();
    const res = await http(w, "POST", "/bakeoffs", startBody());
    const id = String(res.json["id"]);
    const early = await http(w, "POST", `/bakeoffs/${id}/winner`, {
      entrantId: "e1",
    });
    expect(early.json["code"]).toBe("BAKEOFF_WINNER_NOT_READY");

    const busy = await http(w, "POST", "/bakeoffs", startBody());
    expect(busy.json["code"]).toBe("BAKEOFF_BUSY");

    const cancelled = await http(w, "POST", `/bakeoffs/${id}/cancel`, {});
    expect(cancelled.json["status"]).toBe("cancelled");
    for (const e of entrantsOf(cancelled.json)) {
      expect(e.status).toBe("cancelled");
    }
    expect(w.claude.cancelled).toHaveLength(1);
    expect(w.codex.cancelled).toHaveLength(1);
    // Lanes are kept for a later look.
    expect(w.laneDb.open()).toHaveLength(2);
  });

  it("survives an agent restart: running entrants become interrupted", async () => {
    const storage = createMockStorage();
    const w = await world({ storage });
    const res = await http(w, "POST", "/bakeoffs", startBody());
    const id = String(res.json["id"]);
    w.service.stop();

    const after = await world({ storage });
    const scan = await after.service.recover();
    expect(scan.interrupted).toBe(2);
    after.service.stop();
    const got = await http(after, "GET", `/bakeoffs/${id}`);
    expect(got.status).toBe(200);
    expect(got.json["status"]).toBe("finished");
    for (const e of entrantsOf(got.json)) {
      expect(e.status).toBe("interrupted");
      expect(String(e.reason)).toContain("restarted");
    }
  });

  it("estimates from recent sessions and says when there is no estimate", async () => {
    const w = await world();
    for (const tokens of [1000, 3000, 2000]) {
      const s = await w.sessionDb.create({
        name: "old",
        agentType: "claude",
        config: { model: "m-priced" },
      });
      w.logDb.append({
        sessionId: s.id,
        type: "output",
        content: "x",
        tokenCount: tokens,
        model: "m-priced",
      });
    }
    const res = await http(w, "POST", "/bakeoffs/estimate", {
      entrants: [
        { harness: "claude", model: "m-priced" },
        { harness: "codex", model: "m-priced" },
      ],
    });
    const rows = res.json["entrants"] as Array<{
      estimateUsd: number | null;
      samples: number;
    }>;
    expect(rows[0]?.estimateUsd).toBeCloseTo(2, 6);
    expect(rows[0]?.samples).toBe(3);
    expect(rows[1]?.estimateUsd).toBeNull();
    expect(res.json["totalUsd"]).toBeNull();
    expect(res.json["unknownCount"]).toBe(1);

    const limits = await http(w, "GET", "/bakeoffs/limits");
    expect(limits.json["maxEntrants"]).toBe(3);
  });

  it("answers 503 with a next step when the agent has no bake-off service", async () => {
    const app = new Elysia().use(
      createBakeoffRoutes({ bakeoffs: () => null, internal: () => null }),
    );
    const res = await app.handle(new Request("http://localhost/bakeoffs"));
    expect(res.status).toBe(503);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json["code"]).toBe("BAKEOFF_UNAVAILABLE");
  });
});
