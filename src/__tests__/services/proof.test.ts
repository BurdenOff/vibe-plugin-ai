/**
 * BOFF-23754: proof packs. The agent runs a vibe's checks on a lane itself,
 * records commit, command, exit code, duration and redacted output, never
 * shows a failed or skipped check as passed, and says when the code changed
 * after the checks ran.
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
import {
  ProofPackDatabase,
  ProofSettingsDatabase,
  type ProofPack,
} from "../../db/proof.js";
import { LaneService, runGit } from "../../services/lanes.js";
import {
  ProofError,
  ProofService,
  type CheckProcessRunner,
  packPassed,
  resolveProgram,
  runCheckProcess,
  validateProofSettings,
  workingCopyState,
} from "../../services/proof.js";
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
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-proof-")));
  repo = path.join(tmp, "repo");
  await git(["init", "-q", "-b", "main", repo], tmp);
  await git(["config", "user.email", "proof@test.invalid"], repo);
  await git(["config", "user.name", "Proof Test"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  writeFileSync(path.join(repo, ".gitignore"), "dist/\n");
  await git(["add", "."], repo);
  await git(["commit", "-q", "-m", "init"], repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Setup {
  proof: ProofService;
  lanes: LaneService;
  laneDb: LaneDatabase;
  packDb: ProofPackDatabase;
  laneId: string;
  worktree: string;
}

async function setup(
  opts: {
    runCheck?: CheckProcessRunner;
    env?: Record<string, string>;
    vibeId?: string | null;
  } = {},
): Promise<Setup> {
  const storage = createMockStorage();
  const laneDb = new LaneDatabase(storage);
  const settingsDb = new ProofSettingsDatabase(storage);
  const packDb = new ProofPackDatabase(storage);
  await Promise.all([laneDb.hydrate(), settingsDb.hydrate(), packDb.hydrate()]);
  const lanes = new LaneService({
    db: laneDb,
    dataDir: path.join(tmp, "data"),
    env: {},
    freeBytes: () => null,
  });
  const lane = await lanes.create({
    repoPath: repo,
    name: "proof",
    vibeId: opts.vibeId === undefined ? "vibe-1" : opts.vibeId,
    createdByUserId: null,
  });
  const proof = new ProofService({
    settingsDb,
    packDb,
    laneDb,
    ...(opts.runCheck ? { runCheck: opts.runCheck } : {}),
    env: () => ({ PATH: process.env["PATH"], ...(opts.env ?? {}) }),
  });
  return {
    proof,
    lanes,
    laneDb,
    packDb,
    laneId: lane.id,
    worktree: lane.worktreePath,
  };
}

async function runToEnd(s: Setup): Promise<ProofPack> {
  const started = await s.proof.startRun(s.laneId);
  await s.proof.waitFor(started.id);
  const pack = s.packDb.get(started.id);
  if (!pack) throw new Error("pack missing");
  return pack;
}

describe("validateProofSettings", () => {
  it("normalises checks and fills defaults", () => {
    const s = validateProofSettings({
      vibeId: " v1 ",
      checks: [{ name: " Build ", command: "bun run build" }],
    });
    expect(s.vibeId).toBe("v1");
    expect(s.retentionDays).toBe(30);
    expect(s.requireBeforeFinish).toBe(true);
    expect(s.checks[0]).toMatchObject({
      name: "Build",
      command: "bun run build",
      argv: ["bun", "run", "build"],
      timeoutSec: 600,
    });
    expect(s.checks[0]?.id.length).toBeGreaterThan(0);
  });

  it("keeps a valid id and replaces a duplicate one", () => {
    const s = validateProofSettings({
      vibeId: "v",
      checks: [
        { id: "build", name: "A", command: "a" },
        { id: "build", name: "B", command: "b" },
      ],
    });
    expect(s.checks[0]?.id).toBe("build");
    expect(s.checks[1]?.id).not.toBe("build");
  });

  it("refuses bad input and points at the check", () => {
    const bad = (
      input: Parameters<typeof validateProofSettings>[0],
      text: string,
    ) => {
      let caught: unknown;
      try {
        validateProofSettings(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProofError);
      expect((caught as ProofError).code).toBe("PROOF_INVALID_SETTINGS");
      expect((caught as ProofError).message).toContain(text);
      expect((caught as ProofError).status).toBe(400);
    };
    bad({ vibeId: " ", checks: [] }, "vibe id");
    bad(
      {
        vibeId: "v",
        checks: Array.from({ length: 11 }, (_, i) => ({
          name: `c${i}`,
          command: "x",
        })),
      },
      "at most 10",
    );
    bad({ vibeId: "v", checks: [{ name: "", command: "x" }] }, "needs a name");
    bad(
      {
        vibeId: "v",
        checks: [
          { name: "Test", command: "a" },
          { name: "test", command: "b" },
        ],
      },
      "Two checks",
    );
    bad(
      { vibeId: "v", checks: [{ name: "T", command: "a && b" }] },
      "without a shell",
    );
    bad(
      { vibeId: "v", checks: [{ name: "T", command: "a", timeoutSec: 5 }] },
      "time limit",
    );
    bad(
      { vibeId: "v", checks: [{ name: "T", command: "a", timeoutSec: 1801 }] },
      "time limit",
    );
    bad({ vibeId: "v", checks: [], retentionDays: 0 }, "1 to 365");
    bad({ vibeId: "v", checks: [], retentionDays: 366 }, "1 to 365");
  });

  it("reports which check is wrong", () => {
    try {
      validateProofSettings({
        vibeId: "v",
        checks: [
          { name: "A", command: "a" },
          { name: "B", command: "b | c" },
        ],
      });
    } catch (err) {
      expect((err as ProofError).toBody()).toMatchObject({
        code: "PROOF_INVALID_SETTINGS",
        checkIndex: 1,
      });
    }
  });
});

describe("runCheckProcess", () => {
  it("records exit code and output", async () => {
    const r = await runCheckProcess(
      [
        process.execPath,
        "-e",
        "console.log('out'); console.error('err'); process.exit(3)",
      ],
      { cwd: tmp, env: { PATH: process.env["PATH"] }, timeoutMs: 20_000 },
    );
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain("out");
    expect(r.output).toContain("err");
    expect(r.startError).toBeNull();
    expect(r.timedOut).toBe(false);
  });

  it("stops a check at its time limit", async () => {
    const started = Date.now();
    const r = await runCheckProcess(
      [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
      { cwd: tmp, env: { PATH: process.env["PATH"] }, timeoutMs: 300 },
    );
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("stops a check when cancelled", async () => {
    const holder: { stop: (() => void) | null } = { stop: null };
    const pending = runCheckProcess(
      [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
      {
        cwd: tmp,
        env: { PATH: process.env["PATH"] },
        timeoutMs: 60_000,
        onStart: (s) => {
          holder.stop = s;
        },
      },
    );
    await Bun.sleep(200);
    expect(holder.stop).not.toBeNull();
    holder.stop?.();
    const r = await pending;
    expect(r.cancelled).toBe(true);
    expect(r.timedOut).toBe(false);
  });

  it("says what to do when a command is not installed", async () => {
    const r = await runCheckProcess(["no-such-command-boff-23754"], {
      cwd: tmp,
      env: { PATH: process.env["PATH"] },
      timeoutMs: 1000,
    });
    expect(r.exitCode).toBeNull();
    expect(r.startError).toContain(
      "Command not found: no-such-command-boff-23754",
    );
  });

  it("resolves relative paths against the working folder and flags them", () => {
    expect(resolveProgram("./a.txt", repo, {})).toEqual({
      path: path.join(repo, "a.txt"),
      insideCwd: true,
    });
    expect(resolveProgram("./missing", repo, {})).toBeNull();
  });

  it("never looks a bare name up in the lane's node_modules/.bin or a relative PATH entry", () => {
    const bin = path.join(repo, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    const fake = path.join(bin, "boff-23754-fake-tool");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(path.join(repo, "boff-23754-fake-tool"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    const env = { PATH: [".", "node_modules/.bin", ""].join(path.delimiter) };
    expect(resolveProgram("boff-23754-fake-tool", repo, env)).toBeNull();
    expect(resolveProgram("boff-23754-fake-tool", repo, {})).toBeNull();
    // Named explicitly, the lane's copy runs and is flagged.
    expect(
      resolveProgram("./node_modules/.bin/boff-23754-fake-tool", repo, env),
    ).toEqual({ path: fake, insideCwd: true });
  });

  it("prefers the agent's PATH and records the program it started", async () => {
    const agentBin = path.join(tmp, "agent-bin");
    mkdirSync(agentBin);
    const real = path.join(agentBin, "boff-23754-tool");
    writeFileSync(real, "#!/bin/sh\necho agent-copy\nexit 4\n", {
      mode: 0o755,
    });
    const laneBin = path.join(repo, "node_modules", ".bin");
    mkdirSync(laneBin, { recursive: true });
    writeFileSync(
      path.join(laneBin, "boff-23754-tool"),
      "#!/bin/sh\nexit 0\n",
      {
        mode: 0o755,
      },
    );
    expect(resolveProgram("boff-23754-tool", repo, { PATH: agentBin })).toEqual(
      { path: real, insideCwd: false },
    );
    if (process.platform === "win32") return; // sh scripts below
    const r = await runCheckProcess(["boff-23754-tool"], {
      cwd: repo,
      env: { PATH: `${agentBin}${path.delimiter}${process.env["PATH"] ?? ""}` },
      timeoutMs: 10_000,
    });
    expect(r.exitCode).toBe(4);
    expect(r.output).toContain("agent-copy");
    expect(r.program).toBe(real);
    expect(r.programInWorktree).toBe(false);
  });

  it("explains a tool found only in the lane's node_modules/.bin", async () => {
    const laneBin = path.join(repo, "node_modules", ".bin");
    mkdirSync(laneBin, { recursive: true });
    writeFileSync(path.join(laneBin, "boff-23754-only-here"), "x", {
      mode: 0o755,
    });
    const r = await runCheckProcess(["boff-23754-only-here"], {
      cwd: repo,
      env: { PATH: process.env["PATH"] },
      timeoutMs: 1000,
    });
    expect(r.program).toBeNull();
    expect(r.startError).toContain(
      "It exists only in this lane's node_modules/.bin",
    );
    expect(r.startError).toContain("./node_modules/.bin/boff-23754-only-here");
  });
});

describe("ProofService runs", () => {
  it("runs the checks on the lane and records a passed pack", async () => {
    const s = await setup({ env: { NPM_TOKEN: "npm-secret-value-1" } });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [
        {
          name: "Where",
          command: `${BUN} -e "console.log(process.cwd()); console.log(process.env.NPM_TOKEN); console.log(process.env.CI)"`,
        },
        { name: "Ok", command: `${BUN} -e "process.exit(0)"` },
      ],
    });
    const head = await git(["rev-parse", "HEAD"], s.worktree);
    const pack = await runToEnd(s);
    expect(pack.status).toBe("passed");
    expect(packPassed(pack)).toBe(true);
    expect(pack.headSha).toBe(head);
    expect(pack.dirty).toBe(false);
    expect(pack.sessionId).toBeNull();
    expect(pack.diff).toMatchObject({ filesChanged: 0, base: "main" });
    const first = pack.checks[0];
    expect(first?.status).toBe("passed");
    expect(first?.exitCode).toBe(0);
    expect(first?.durationMs).toBeGreaterThanOrEqual(0);
    expect(first?.output).toContain(s.worktree);
    expect(first?.output).toContain("true");
    // The token in the environment never reaches the pack.
    expect(first?.output).not.toContain("npm-secret-value-1");
    expect(first?.output).toContain("[redacted]");

    const view = await s.proof.get(pack.id);
    expect(view.freshness).toBe("current");
    expect(view.counts.passed).toBe(2);
    expect(view.checks[0]?.program).toBe(realpathSync(process.execPath));
    expect(view.checks[0]?.programInWorktree).toBe(false);
    expect(view.checksFromWorktree).toBe(0);
  });

  it("flags a check that ran a program from the lane's own folder", async () => {
    if (process.platform === "win32") return; // a sh script in the lane
    const s = await setup();
    writeFileSync(path.join(s.worktree, "check.sh"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Lane script", command: "./check.sh" }],
    });
    const pack = await runToEnd(s);
    expect(pack.status).toBe("passed");
    const view = await s.proof.get(pack.id);
    expect(view.checks[0]?.program).toBe(
      path.join(realpathSync(s.worktree), "check.sh"),
    );
    expect(view.checks[0]?.programInWorktree).toBe(true);
    expect(view.checksFromWorktree).toBe(1);
  });

  it("never shows a failed, missing or timed-out check as passed", async () => {
    const results: Record<string, Awaited<ReturnType<CheckProcessRunner>>> = {
      fail: {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        output: "1 fail",
        outputBytes: 6,
        startError: null,
        program: "/usr/bin/fail",
        programInWorktree: false,
      },
      slow: {
        exitCode: null,
        timedOut: true,
        cancelled: false,
        output: "",
        outputBytes: 0,
        startError: null,
        program: "/usr/bin/slow",
        programInWorktree: false,
      },
      missing: {
        exitCode: null,
        timedOut: false,
        cancelled: false,
        output: "",
        outputBytes: 0,
        startError: "Command not found: missing.",
        program: null,
        programInWorktree: false,
      },
    };
    const s = await setup({
      runCheck: async (argv) => {
        const r = results[argv[0] ?? ""];
        if (!r) throw new Error("unexpected");
        return r;
      },
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [
        { name: "Fail", command: "fail" },
        { name: "Slow", command: "slow", timeoutSec: 10 },
        { name: "Missing", command: "missing" },
      ],
    });
    const pack = await runToEnd(s);
    expect(pack.status).toBe("failed");
    expect(packPassed(pack)).toBe(false);
    expect(pack.checks.map((c) => c.status)).toEqual([
      "failed",
      "timed_out",
      "error",
    ]);
    expect(pack.checks[0]?.message).toContain("code 1");
    expect(pack.checks[1]?.message).toContain("10 seconds");
    expect(pack.checks[2]?.message).toContain("Command not found");
  });

  it("flags code that changed after the checks", async () => {
    const s = await setup();
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "0"` }],
    });
    const pack = await runToEnd(s);
    expect((await s.proof.get(pack.id)).freshness).toBe("current");

    writeFileSync(path.join(s.worktree, "a.txt"), "changed\n");
    const changed = await s.proof.get(pack.id);
    expect(changed.freshness).toBe("changed");
    expect(changed.freshnessDetail).toContain("Files were changed");

    await git(["commit", "-q", "-am", "more"], s.worktree);
    const committed = await s.proof.get(pack.id);
    expect(committed.freshness).toBe("changed");
    expect(committed.freshnessDetail).toContain("New commits");
  });

  it("records when the checks themselves changed files", async () => {
    const s = await setup();
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [
        {
          name: "Writes",
          command: `${BUN} -e "require('fs').writeFileSync('new.txt', 'x')"`,
        },
      ],
    });
    const pack = await runToEnd(s);
    expect(pack.changedByChecks).toBe(true);
    // Compared with the state after the checks, so not stale by itself.
    expect((await s.proof.get(pack.id)).freshness).toBe("current");
  });

  it("refuses a run without checks, a second run and an unknown lane", async () => {
    const s = await setup();
    await expect(s.proof.startRun(s.laneId)).rejects.toMatchObject({
      code: "PROOF_NO_CHECKS",
    });
    await expect(s.proof.startRun("nope")).rejects.toMatchObject({
      code: "PROOF_LANE_NOT_FOUND",
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [
        { name: "Wait", command: `${BUN} -e "setTimeout(() => {}, 30000)"` },
      ],
    });
    const first = await s.proof.startRun(s.laneId);
    expect(first.freshness).toBe("running");
    await expect(s.proof.startRun(s.laneId)).rejects.toMatchObject({
      code: "PROOF_RUN_ACTIVE",
    });
    const cancelled = await s.proof.cancel(first.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.passed).toBe(false);
    expect(cancelled.checks[0]?.status).toBe("cancelled");
    await expect(s.proof.cancel(first.id)).rejects.toMatchObject({
      code: "PROOF_NOT_RUNNING",
    });
  });

  it("skips the remaining checks after a cancel", async () => {
    let calls = 0;
    const s = await setup({
      runCheck: async (_argv, opts) => {
        calls += 1;
        let resolveRun: () => void = () => undefined;
        const done = new Promise<void>((r) => {
          resolveRun = r;
        });
        opts.onStart?.(() => resolveRun());
        await done;
        return {
          exitCode: null,
          timedOut: false,
          cancelled: true,
          output: "",
          outputBytes: 0,
          startError: null,
          program: "/usr/bin/one",
          programInWorktree: false,
        };
      },
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [
        { name: "One", command: "one" },
        { name: "Two", command: "two" },
      ],
    });
    const started = await s.proof.startRun(s.laneId);
    await Bun.sleep(50);
    const pack = await s.proof.cancel(started.id);
    expect(calls).toBe(1);
    expect(pack.checks.map((c) => c.status)).toEqual(["cancelled", "skipped"]);
    expect(pack.counts.skipped).toBe(1);
  });

  it("lets only one of two runs started together on a lane go ahead", async () => {
    let calls = 0;
    const s = await setup({
      runCheck: async (_argv, opts) => {
        calls += 1;
        let resolveRun: () => void = () => undefined;
        const done = new Promise<void>((r) => {
          resolveRun = r;
        });
        opts.onStart?.(() => resolveRun());
        await done;
        return {
          exitCode: null,
          timedOut: false,
          cancelled: true,
          output: "",
          outputBytes: 0,
          startError: null,
          program: "/usr/bin/one",
          programInWorktree: false,
        };
      },
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "One", command: "one" }],
    });
    // Neither call is awaited before the other starts, as when the Proof
    // dialog and the Finish lane dialog ask at the same moment.
    const results = await Promise.allSettled([
      s.proof.startRun(s.laneId),
      s.proof.startRun(s.laneId),
    ]);
    const started = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    expect(started).toHaveLength(1);
    expect(refused).toHaveLength(1);
    const first = started[0];
    if (first?.status !== "fulfilled") throw new Error("no run started");
    expect(
      refused[0]?.status === "rejected" && refused[0].reason,
    ).toMatchObject({
      code: "PROOF_RUN_ACTIVE",
      details: { packId: first.value.id },
    });
    await Bun.sleep(50);
    expect(calls).toBe(1);
    expect(s.packDb.all().filter((p) => p.laneId === s.laneId)).toHaveLength(1);
    await s.proof.cancel(first.value.id);
  });

  it("keeps the agent's limit when runs on several lanes start together", async () => {
    const stops: Array<() => void> = [];
    const s = await setup({
      runCheck: async (_argv, opts) => {
        let resolveRun: () => void = () => undefined;
        const done = new Promise<void>((r) => {
          resolveRun = r;
        });
        opts.onStart?.(() => resolveRun());
        stops.push(() => resolveRun());
        await done;
        return {
          exitCode: null,
          timedOut: false,
          cancelled: true,
          output: "",
          outputBytes: 0,
          startError: null,
          program: "/usr/bin/one",
          programInWorktree: false,
        };
      },
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "One", command: "one" }],
    });
    const more = await Promise.all(
      ["proof-b", "proof-c"].map((name) =>
        s.lanes.create({
          repoPath: repo,
          name,
          vibeId: "vibe-1",
          createdByUserId: null,
        }),
      ),
    );
    const laneIds = [s.laneId, ...more.map((l) => l.id)];
    const results = await Promise.allSettled(
      laneIds.map((id) => s.proof.startRun(id)),
    );
    const started = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    expect(started).toHaveLength(2);
    expect(refused).toHaveLength(1);
    expect(
      refused[0]?.status === "rejected" && refused[0].reason,
    ).toMatchObject({ code: "PROOF_BUSY" });
    await s.proof.stopAll();
  });

  it("frees the lane again when setting up a run fails", async () => {
    const s = await setup();
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "process.exit(0)"` }],
    });
    const original = s.packDb.putDurable.bind(s.packDb);
    let failNext = true;
    s.packDb.putDurable = async (pack: ProofPack) => {
      if (failNext) {
        failNext = false;
        throw new Error("disk full");
      }
      return original(pack);
    };
    await expect(s.proof.startRun(s.laneId)).rejects.toThrow("disk full");
    const pack = await runToEnd(s);
    expect(pack.status).toBe("passed");
  });

  it("shows a run that another caller follows before its pack is written", async () => {
    const s = await setup({
      runCheck: async (_argv, opts) => {
        let resolveRun: () => void = () => undefined;
        const done = new Promise<void>((r) => {
          resolveRun = r;
        });
        opts.onStart?.(() => resolveRun());
        await done;
        return {
          exitCode: null,
          timedOut: false,
          cancelled: true,
          output: "",
          outputBytes: 0,
          startError: null,
          program: "/usr/bin/one",
          programInWorktree: false,
        };
      },
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "One", command: "one" }],
    });
    // Hold the first write of the pack, so the run's slot is reserved but
    // its pack is not stored yet (the window a bake-off tick can hit).
    const original = s.packDb.putDurable.bind(s.packDb);
    let releaseWrite: () => void = () => undefined;
    const writeHeld = new Promise<void>((r) => {
      releaseWrite = r;
    });
    let held = false;
    s.packDb.putDurable = async (pack: ProofPack) => {
      if (!held) {
        held = true;
        await writeHeld;
      }
      return original(pack);
    };
    const first = s.proof.startRun(s.laneId);
    const refusal: unknown = await s.proof
      .startRun(s.laneId)
      .then(() => null)
      .catch((err: unknown) => err);
    expect(refusal).toMatchObject({ code: "PROOF_RUN_ACTIVE" });
    const packId =
      refusal instanceof ProofError ? String(refusal.details["packId"]) : "";
    expect(s.packDb.get(packId)).toBeNull();
    const read = s.proof.get(packId);
    releaseWrite();
    const view = await read;
    expect(view.id).toBe(packId);
    expect(view.status).toBe("running");
    expect((await first).id).toBe(packId);
    const cancelled = await s.proof.cancel(packId);
    expect(cancelled.status).toBe("cancelled");
  });

  it("answers not found once a followed run's setup failed", async () => {
    const s = await setup();
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "process.exit(0)"` }],
    });
    let failWrite: (err: Error) => void = () => undefined;
    const writeFails = new Promise<ProofPack>((_resolve, reject) => {
      failWrite = reject;
    });
    // The run may not have reached the write yet when it fails.
    writeFails.catch(() => undefined);
    s.packDb.putDurable = () => writeFails;
    const first = s.proof.startRun(s.laneId).catch((err: unknown) => err);
    const refusal: unknown = await s.proof
      .startRun(s.laneId)
      .then(() => null)
      .catch((err: unknown) => err);
    const packId =
      refusal instanceof ProofError ? String(refusal.details["packId"]) : "";
    const read = s.proof.get(packId).catch((err: unknown) => err);
    failWrite(new Error("disk full"));
    expect(await first).toBeInstanceOf(Error);
    expect(await read).toMatchObject({ code: "PROOF_PACK_NOT_FOUND" });
  });

  it("refuses a lane that belongs to no vibe", async () => {
    const s = await setup({ vibeId: null });
    await expect(s.proof.startRun(s.laneId)).rejects.toMatchObject({
      code: "PROOF_NO_CHECKS",
    });
  });
});

describe("finishing a lane", () => {
  it("needs a current pack, or records skipped checks", async () => {
    const s = await setup();
    // No checks: nothing to ask for.
    expect(await s.proof.beforeFinish(s.laneId)).toBeNull();

    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "0"` }],
    });
    await expect(s.proof.beforeFinish(s.laneId)).rejects.toMatchObject({
      code: "LANE_CHECKS_NOT_RUN",
      status: 409,
    });

    const skipped = await s.proof.beforeFinish(s.laneId, { skipChecks: true });
    expect(skipped?.status).toBe("skipped");
    expect(skipped?.passed).toBe(false);
    expect(skipped?.checks[0]?.status).toBe("skipped");
    // Repeating the finish reuses the same skipped pack.
    const again = await s.proof.beforeFinish(s.laneId, { skipChecks: true });
    expect(again?.id).toBe(skipped?.id);
    // A skipped pack does not count as having run the checks.
    await expect(s.proof.beforeFinish(s.laneId)).rejects.toMatchObject({
      code: "LANE_CHECKS_NOT_RUN",
    });

    const pack = await runToEnd(s);
    expect((await s.proof.beforeFinish(s.laneId))?.id).toBe(pack.id);

    writeFileSync(path.join(s.worktree, "a.txt"), "later\n");
    await expect(s.proof.beforeFinish(s.laneId)).rejects.toMatchObject({
      code: "LANE_CHECKS_NOT_RUN",
      details: { latestPackId: pack.id },
    });
  });

  it("does not ask when the vibe turned the requirement off", async () => {
    const s = await setup();
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: "ok" }],
      requireBeforeFinish: false,
    });
    expect(await s.proof.beforeFinish(s.laneId)).toBeNull();
  });

  it("compares the branch tip once the lane is finished", async () => {
    const s = await setup();
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: `${BUN} -e "0"` }],
    });
    const pack = await runToEnd(s);
    await s.lanes.finish(s.laneId);
    const after = await s.proof.get(pack.id);
    expect(after.freshness).toBe("current");
    expect(after.freshnessDetail).toContain("branch is where it was");
    await expect(s.proof.startRun(s.laneId)).rejects.toMatchObject({
      code: "PROOF_LANE_NOT_OPEN",
    });

    await git(["checkout", "-q", pack.branch], repo);
    writeFileSync(path.join(repo, "b.txt"), "b\n");
    await git(["add", "b.txt"], repo);
    await git(["commit", "-q", "-m", "b"], repo);
    const moved = await s.proof.get(pack.id);
    expect(moved.freshness).toBe("changed");
  });
});

describe("retention and restart", () => {
  it("marks runs cut short by a restart as interrupted and removes expired packs", async () => {
    let now = new Date("2026-12-01T00:00:00Z");
    const storage = createMockStorage();
    const laneDb = new LaneDatabase(storage);
    const packDb = new ProofPackDatabase(storage);
    const settingsDb = new ProofSettingsDatabase(storage);
    await Promise.all([
      laneDb.hydrate(),
      packDb.hydrate(),
      settingsDb.hydrate(),
    ]);
    const base: ProofPack = {
      id: "p1",
      vibeId: "v",
      laneId: "l",
      sessionId: null,
      repoRoot: repo,
      worktreePath: repo,
      branch: "main",
      headSha: null,
      dirty: false,
      startFingerprint: null,
      endFingerprint: null,
      changedByChecks: false,
      diff: null,
      status: "running",
      trigger: "manual",
      checks: [
        {
          checkId: "a",
          name: "A",
          argv: ["a"],
          timeoutSec: 10,
          status: "running",
          exitCode: null,
          durationMs: null,
          output: "",
          outputTruncated: false,
          outputBytes: 0,
          message: null,
          startedAt: null,
          finishedAt: null,
        },
        {
          checkId: "b",
          name: "B",
          argv: ["b"],
          timeoutSec: 10,
          status: "pending",
          exitCode: null,
          durationMs: null,
          output: "",
          outputTruncated: false,
          outputBytes: 0,
          message: null,
          startedAt: null,
          finishedAt: null,
        },
      ],
      createdAt: now.toISOString(),
      startedAt: now.toISOString(),
      finishedAt: null,
      expiresAt: "2026-12-31T00:00:00.000Z",
    };
    await packDb.putDurable(base);
    await packDb.putDurable({
      ...base,
      id: "old",
      status: "passed",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const proof = new ProofService({
      settingsDb,
      packDb,
      laneDb,
      now: () => now,
    });
    const scan = await proof.recover();
    expect(scan).toEqual({ interrupted: 1, expired: 1 });
    const p1 = packDb.get("p1");
    expect(p1?.status).toBe("interrupted");
    expect(p1?.checks.map((c) => c.status)).toEqual(["cancelled", "skipped"]);
    expect(packDb.get("old")).toBeNull();

    now = new Date("2027-01-01T00:00:00Z");
    expect((await proof.list({})).total).toBe(0);
  });

  it("keeps settings per vibe with defaults", async () => {
    const s = await setup();
    expect(s.proof.getSettings("other")).toMatchObject({
      vibeId: "other",
      checks: [],
      retentionDays: 30,
      requireBeforeFinish: true,
    });
    await s.proof.saveSettings({
      vibeId: "vibe-1",
      checks: [{ name: "Ok", command: "ok" }],
      retentionDays: 7,
    });
    const pack = await s.proof.beforeFinish(s.laneId, { skipChecks: true });
    const days =
      (Date.parse(pack?.expiresAt ?? "") - Date.parse(pack?.createdAt ?? "")) /
      86_400_000;
    expect(days).toBe(7);
  });
});

describe("workingCopyState", () => {
  it("counts new files but not ignored ones", async () => {
    const clean = await workingCopyState(repo);
    expect(clean?.dirty).toBe(false);
    writeFileSync(path.join(repo, ".gitignore"), "dist/\n");
    mkdirSync(path.join(repo, "dist"));
    writeFileSync(path.join(repo, "dist", "out.js"), "x");
    expect((await workingCopyState(repo))?.fingerprint).toBe(
      clean?.fingerprint,
    );
    writeFileSync(path.join(repo, "new.txt"), "x");
    const dirty = await workingCopyState(repo);
    expect(dirty?.dirty).toBe(true);
    expect(dirty?.fingerprint).not.toBe(clean?.fingerprint);
    writeFileSync(path.join(repo, "new.txt"), "y");
    expect((await workingCopyState(repo))?.fingerprint).not.toBe(
      dirty?.fingerprint,
    );
  });
});
