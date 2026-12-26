/**
 * BOFF-23750: the `.vibe-worktree-setup` file of a lane.
 *
 * Parsing is checked as pure functions; the file steps run against real
 * folders, so the containment rules (nothing read outside the main checkout,
 * nothing written outside the lane) are proven on the host file system.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFileStep,
  normaliseSetupPath,
  outputTail,
  parseLaneSetup,
  planSpawn,
  previewLaneSetup,
  readLaneSetup,
  removeSetupLinks,
  runSetupCommand,
  setupLinkTargets,
  splitCommand,
  type LaneSetupState,
} from "../../services/lane-setup.js";

describe("normaliseSetupPath", () => {
  it("keeps repository-relative paths with either separator", () => {
    expect(normaliseSetupPath(".env")).toBe(".env");
    expect(normaliseSetupPath("./config/local.json")).toBe("config/local.json");
    expect(normaliseSetupPath("apps\\web\\.env")).toBe("apps/web/.env");
    expect(normaliseSetupPath("node_modules/")).toBe("node_modules");
  });

  it("refuses absolute paths, drive letters, .. and .git", () => {
    expect(normaliseSetupPath("/etc/passwd")).toBeNull();
    expect(normaliseSetupPath("C:\\Users\\me\\.ssh")).toBeNull();
    expect(normaliseSetupPath("c:secrets")).toBeNull();
    expect(normaliseSetupPath("../other/.env")).toBeNull();
    expect(normaliseSetupPath("a/../../b")).toBeNull();
    expect(normaliseSetupPath(".git/config")).toBeNull();
    expect(normaliseSetupPath(".GIT")).toBeNull();
    expect(normaliseSetupPath("   ")).toBeNull();
    expect(normaliseSetupPath("./")).toBeNull();
    expect(normaliseSetupPath("bad\u0001name")).toBeNull();
  });
});

describe("splitCommand", () => {
  it("splits like a shell without running one", () => {
    expect(splitCommand("bun install")).toEqual(["bun", "install"]);
    expect(splitCommand("  npm   ci  ")).toEqual(["npm", "ci"]);
    expect(splitCommand(`node "scripts/set up.js" --flag='a b'`)).toEqual([
      "node",
      "scripts/set up.js",
      "--flag=a b",
    ]);
    expect(splitCommand(`echo "say \\"hi\\"" '\\n'`)).toEqual([
      "echo",
      'say "hi"',
      "\\n",
    ]);
    expect(splitCommand(`x ""`)).toEqual(["x", ""]);
  });

  it("refuses open quotes and empty commands", () => {
    expect(splitCommand(`bun "install`)).toBeNull();
    expect(splitCommand("   ")).toBeNull();
  });
});

describe("parseLaneSetup", () => {
  it("reads link, copy and run steps and skips comments", () => {
    const parsed = parseLaneSetup(
      [
        "# lane setup",
        "",
        "link .env",
        "COPY config\\local.json",
        "run bun install --frozen-lockfile",
      ].join("\r\n"),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.steps).toEqual([
      { line: 3, kind: "link", target: ".env" },
      { line: 4, kind: "copy", target: "config/local.json" },
      {
        line: 5,
        kind: "run",
        target: "bun install --frozen-lockfile",
        argv: ["bun", "install", "--frozen-lockfile"],
      },
    ]);
  });

  it("names each line it cannot use and what to do", () => {
    const parsed = parseLaneSetup(
      [
        "symlink .env",
        "link",
        "link ../secrets",
        'run bun "install',
        "run bun install && bun run build",
        "run cat a | grep b",
        "run",
      ].join("\n"),
    );
    expect(parsed.steps).toEqual([]);
    expect(parsed.errors.map((e) => e.line)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(parsed.errors[0]?.message).toContain("Use link, copy or run");
    expect(parsed.errors[1]?.message).toContain("needs a path");
    expect(parsed.errors[2]?.message).toContain("inside the repository");
    expect(parsed.errors[3]?.message).toContain("open quote");
    expect(parsed.errors[4]?.message).toContain("without a shell");
    expect(parsed.errors[6]?.message).toContain("needs a command");
  });

  it("uses at most 50 steps", () => {
    const text = Array.from({ length: 55 }, (_, i) => `link f${i}`).join("\n");
    const parsed = parseLaneSetup(text);
    expect(parsed.steps).toHaveLength(50);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]?.message).toContain("first 50 steps");
  });
});

let tmp: string;
let repo: string;
let lane: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-lane-setup-")));
  repo = path.join(tmp, "my repo");
  lane = path.join(tmp, "lane");
  mkdirSync(repo);
  mkdirSync(lane);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("readLaneSetup and previewLaneSetup", () => {
  it("returns null without a setup file", () => {
    expect(readLaneSetup(repo)).toBeNull();
    expect(previewLaneSetup(repo)).toBeNull();
  });

  it("summarises the file for the New Session dialog", () => {
    writeFileSync(
      path.join(repo, ".vibe-worktree-setup"),
      "link .env\nlink node_modules\ncopy .env.local\nrun bun install\nbogus x\n",
    );
    expect(previewLaneSetup(repo)).toEqual({
      file: ".vibe-worktree-setup",
      links: 2,
      copies: 1,
      commands: 1,
      errors: [
        { line: 5, message: 'Unknown step "bogus". Use link, copy or run.' },
      ],
    });
  });

  it("ignores a setup file that is too large and says so", () => {
    writeFileSync(
      path.join(repo, ".vibe-worktree-setup"),
      `# ${"x".repeat(17 * 1024)}\n`,
    );
    const parsed = readLaneSetup(repo);
    expect(parsed?.steps).toEqual([]);
    expect(parsed?.errors[0]?.message).toContain("larger than 16 KB");
  });

  it("ignores a folder with the setup file's name", () => {
    mkdirSync(path.join(repo, ".vibe-worktree-setup"));
    expect(readLaneSetup(repo)).toBeNull();
  });
});

describe("applyFileStep", () => {
  it("links a file and a folder from the main checkout", () => {
    writeFileSync(path.join(repo, ".env"), "KEY=1\n");
    mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
    const file = applyFileStep(
      { line: 1, kind: "link", target: ".env" },
      repo,
      lane,
    );
    const dir = applyFileStep(
      { line: 2, kind: "link", target: "node_modules" },
      repo,
      lane,
    );
    expect(file).toMatchObject({ status: "ok", linked: true });
    expect(dir).toMatchObject({ status: "ok", linked: true });
    expect(lstatSync(path.join(lane, ".env")).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(lane, ".env"), "utf8")).toBe("KEY=1\n");
    expect(readlinkSync(path.join(lane, "node_modules"))).toBe(
      path.join(repo, "node_modules"),
    );
  });

  it("copies a file into a folder the lane does not have yet", () => {
    mkdirSync(path.join(repo, "config"));
    writeFileSync(path.join(repo, "config", "local.json"), "{}");
    const res = applyFileStep(
      { line: 1, kind: "copy", target: "config/local.json" },
      repo,
      lane,
    );
    expect(res.status).toBe("ok");
    expect(res.linked).toBeUndefined();
    const copied = path.join(lane, "config", "local.json");
    expect(lstatSync(copied).isSymbolicLink()).toBe(false);
    writeFileSync(copied, '{"lane":true}');
    expect(readFileSync(path.join(repo, "config", "local.json"), "utf8")).toBe(
      "{}",
    );
  });

  it("skips a missing source and a target the lane already has", () => {
    writeFileSync(path.join(repo, "a.txt"), "main");
    writeFileSync(path.join(lane, "a.txt"), "tracked");
    expect(
      applyFileStep({ line: 1, kind: "link", target: "gone" }, repo, lane),
    ).toMatchObject({
      status: "skipped",
      message: "Not found in the main checkout.",
    });
    expect(
      applyFileStep({ line: 2, kind: "copy", target: "a.txt" }, repo, lane),
    ).toMatchObject({ status: "skipped", message: "Already in the lane." });
    expect(readFileSync(path.join(lane, "a.txt"), "utf8")).toBe("tracked");
  });

  it("never reads through a link that leaves the repository", () => {
    const outside = path.join(tmp, "secret.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, path.join(repo, "escape"));
    const res = applyFileStep(
      { line: 1, kind: "copy", target: "escape" },
      repo,
      lane,
    );
    expect(res.status).toBe("failed");
    expect(res.message).toContain("outside the repository");
  });

  it("never writes through a lane folder that links outside the lane", () => {
    writeFileSync(path.join(repo, "x.env"), "x");
    mkdirSync(path.join(repo, "conf"));
    writeFileSync(path.join(repo, "conf", "x.env"), "x");
    const elsewhere = path.join(tmp, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(lane, "conf"));
    const res = applyFileStep(
      { line: 1, kind: "copy", target: "conf/x.env" },
      repo,
      lane,
    );
    expect(res.status).toBe("failed");
    expect(res.message).toContain("outside the lane");
  });

  it("fails clearly when a folder is gone", () => {
    const res = applyFileStep(
      { line: 1, kind: "link", target: ".env" },
      repo,
      path.join(tmp, "nope"),
    );
    expect(res).toMatchObject({ status: "failed" });
  });

  it("copies a file on Windows when a file link is not allowed", () => {
    writeFileSync(path.join(repo, ".env"), "KEY=2\n");
    const calls: Array<string | undefined> = [];
    const res = applyFileStep(
      { line: 1, kind: "link", target: ".env" },
      repo,
      lane,
      {
        platform: "win32",
        symlink: ((_src: string, _dst: string, type?: string) => {
          calls.push(type);
          throw Object.assign(new Error("not allowed"), { code: "EPERM" });
        }) as typeof symlinkSync,
      },
    );
    expect(calls).toEqual(["file"]);
    expect(res.status).toBe("ok");
    expect(res.linked).toBeUndefined();
    expect(res.message).toContain("Developer Mode");
    expect(readFileSync(path.join(lane, ".env"), "utf8")).toBe("KEY=2\n");
  });

  it("asks Windows for a junction for a folder and reports a refusal", () => {
    mkdirSync(path.join(repo, "node_modules"));
    const calls: Array<string | undefined> = [];
    const res = applyFileStep(
      { line: 1, kind: "link", target: "node_modules" },
      repo,
      lane,
      {
        platform: "win32",
        symlink: ((_src: string, _dst: string, type?: string) => {
          calls.push(type);
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }) as typeof symlinkSync,
      },
    );
    expect(calls).toEqual(["junction"]);
    expect(res).toMatchObject({
      status: "failed",
      message: "Could not link: EACCES",
    });
  });
});

describe("removeSetupLinks and setupLinkTargets", () => {
  it("removes only the links the setup made, never what they point to", () => {
    mkdirSync(path.join(repo, "node_modules"));
    writeFileSync(path.join(repo, "node_modules", "keep.js"), "keep");
    writeFileSync(path.join(repo, ".env"), "KEY=1");
    const steps = [
      applyFileStep(
        { line: 1, kind: "link", target: "node_modules" },
        repo,
        lane,
      ),
      applyFileStep({ line: 2, kind: "link", target: ".env" }, repo, lane),
    ];
    // The user replaced the .env link with a real file: it is not touched.
    rmSync(path.join(lane, ".env"));
    writeFileSync(path.join(lane, ".env"), "edited");
    const state: LaneSetupState = {
      file: ".vibe-worktree-setup",
      status: "done",
      steps: [
        ...steps,
        { line: 3, kind: "link", target: "gone", status: "ok", linked: true },
      ],
      commandsAllowed: false,
      errors: [],
      startedAt: "",
      finishedAt: "",
    };
    expect([...setupLinkTargets(state)]).toEqual([
      "node_modules",
      ".env",
      "gone",
    ]);
    expect(removeSetupLinks(lane, state)).toEqual(["node_modules"]);
    expect(
      readFileSync(path.join(repo, "node_modules", "keep.js"), "utf8"),
    ).toBe("keep");
    expect(readFileSync(path.join(lane, ".env"), "utf8")).toBe("edited");
    expect(setupLinkTargets(null).size).toBe(0);
    expect(removeSetupLinks(lane, undefined)).toEqual([]);
  });
});

describe("runSetupCommand", () => {
  it("runs a program without a shell and returns its output", async () => {
    const res = await runSetupCommand(
      ["git", "--version"],
      tmp,
      { ...process.env },
      30_000,
    );
    expect(res.code).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.output).toContain("git version");
  });

  it("does not read shell syntax in arguments", async () => {
    const res = await runSetupCommand(
      ["git", "--version;", "touch", "pwned"],
      tmp,
      { ...process.env },
      30_000,
    );
    expect(res.code).not.toBe(0);
    expect(() => lstatSync(path.join(tmp, "pwned"))).toThrow();
  });

  it("says what to do when the program is not installed", async () => {
    const res = await runSetupCommand(
      ["no-such-program-vibe-23750"],
      tmp,
      { ...process.env },
      30_000,
    );
    expect(res.code).toBeNull();
    expect(res.output).toContain("was not found on the agent's PATH");
    expect((await runSetupCommand([], tmp, {}, 1000)).output).toBe(
      "Empty command.",
    );
  });

  it("stops a command at the time limit and on abort", async () => {
    const slow = ["bun", "-e", "setTimeout(() => {}, 20000)"];
    const timed = await runSetupCommand(slow, tmp, { ...process.env }, 200);
    expect(timed.timedOut).toBe(true);
    expect(timed.code).toBeNull();
    const abort = new AbortController();
    const p = runSetupCommand(
      slow,
      tmp,
      { ...process.env },
      20_000,
      abort.signal,
    );
    setTimeout(() => abort.abort(), 100);
    const aborted = await p;
    expect(aborted.code).not.toBe(0);
  });
});

describe("planSpawn", () => {
  it("starts a normal program directly", () => {
    expect(
      planSpawn("git", "/usr/bin/git", ["status", "--short"], {}, "linux"),
    ).toEqual({
      ok: true,
      cmd: ["/usr/bin/git", "status", "--short"],
      windowsVerbatimArguments: false,
    });
    expect(
      planSpawn("git", "C:\\Git\\cmd\\git.exe", ["status"], {}, "win32"),
    ).toEqual({
      ok: true,
      cmd: ["C:\\Git\\cmd\\git.exe", "status"],
      windowsVerbatimArguments: false,
    });
  });

  it("starts a Windows batch file through cmd.exe with a verbatim command line", () => {
    const plan = planSpawn(
      "npm",
      "C:\\Program Files\\nodejs\\npm.cmd",
      ["install", "--prefer-offline", ""],
      { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
      "win32",
    );
    // cmd.exe /s strips the outer quotes and runs the quoted path with its
    // arguments; Bun must pass the line unchanged (no second quoting).
    expect(plan).toEqual({
      ok: true,
      cmd: [
        "C:\\Windows\\system32\\cmd.exe",
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files\\nodejs\\npm.cmd" install --prefer-offline """',
      ],
      windowsVerbatimArguments: true,
    });
    const bat = planSpawn("build", "C:\\r\\build.BAT", ["all"], {}, "win32");
    expect(bat).toEqual({
      ok: true,
      cmd: ["cmd.exe", "/d", "/s", "/c", '"C:\\r\\build.BAT all"'],
      windowsVerbatimArguments: true,
    });
  });

  it("refuses batch-file arguments cmd.exe would run as commands", () => {
    for (const arg of [
      "a&b",
      "x|y",
      "<in",
      "%PATH%",
      "!v!",
      'q"',
      "^",
      "a\nb",
    ]) {
      const plan = planSpawn(
        "npm",
        "C:\\n\\npm.cmd",
        ["run", arg],
        {},
        "win32",
      );
      expect(plan.ok).toBe(false);
      if (!plan.ok) expect(plan.output).toContain("Call a script instead.");
    }
    // The same arguments are fine where no shell reads them.
    expect(
      planSpawn("npm", "/usr/bin/npm", ["run", "a&b"], {}, "linux").ok,
    ).toBe(true);
  });
});

describe("outputTail", () => {
  it("keeps short output and cuts long output at a line", () => {
    expect(outputTail("ok\n\n")).toBe("ok");
    const long = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    const tail = outputTail(long);
    expect(tail.startsWith("...\nline ")).toBe(true);
    expect(tail.endsWith("line 1999")).toBe(true);
    expect(tail.length).toBeLessThan(4100);
  });
});
