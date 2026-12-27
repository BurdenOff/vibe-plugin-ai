/**
 * BOFF-23752: the pure helpers of the overlap check.
 */
import { describe, expect, it } from "bun:test";
import {
  DEFAULT_OVERLAP_IGNORE,
  OVERLAP_LIMITS,
  type OverlapReportLane,
  compileIgnore,
  computeOverlaps,
  fitReport,
  normaliseRemoteUrl,
  parseIgnoreFile,
  pathSetFingerprint,
  prepareOverlapPaths,
  repoKeyFor,
} from "../../services/lane-overlaps.js";

describe("normaliseRemoteUrl", () => {
  it("gives every clone form of one repository the same name", () => {
    const forms = [
      "git@github.com:Org/Repo.git",
      "https://github.com/org/repo",
      "https://github.com/Org/Repo.git/",
      "https://user:secret-token@GitHub.com/Org/Repo.git",
      "ssh://git@github.com/org/repo.git",
      "ssh://git@github.com:22/org/repo",
      "git://github.com/org/repo.git",
    ];
    for (const f of forms)
      expect(normaliseRemoteUrl(f)).toBe("github.com/org/repo");
  });

  it("keeps nested groups and drops ports and credentials", () => {
    expect(normaliseRemoteUrl("ssh://git@gitlab.example:2222/a/b/c.git")).toBe(
      "gitlab.example/a/b/c",
    );
    expect(normaliseRemoteUrl("https://x:y@dev.azure.com/o/p/_git/r")).toBe(
      "dev.azure.com/o/p/_git/r",
    );
    expect(normaliseRemoteUrl("https://x:y@host/a")).not.toContain("y@");
  });

  it("returns null for local paths and junk", () => {
    expect(normaliseRemoteUrl(null)).toBeNull();
    expect(normaliseRemoteUrl("")).toBeNull();
    expect(normaliseRemoteUrl("   ")).toBeNull();
    expect(normaliseRemoteUrl("/srv/git/repo.git")).toBeNull();
    expect(normaliseRemoteUrl("../other")).toBeNull();
    expect(normaliseRemoteUrl("C:\\repos\\app")).toBeNull();
    expect(normaliseRemoteUrl("C:/repos/app")).toBeNull();
    expect(normaliseRemoteUrl("file:///srv/repo")).toBeNull();
    expect(normaliseRemoteUrl("https://")).toBeNull();
    expect(normaliseRemoteUrl("https://host/")).toBeNull();
  });
});

describe("repoKeyFor", () => {
  it("is stable, hex, and differs per workspace salt", () => {
    const a = repoKeyFor("workspace-1", "github.com/org/repo");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(repoKeyFor("workspace-1", "github.com/org/repo")).toBe(a);
    expect(repoKeyFor("workspace-2", "github.com/org/repo")).not.toBe(a);
    expect(repoKeyFor("workspace-1", "github.com/org/other")).not.toBe(a);
  });
});

describe("compileIgnore", () => {
  const ignore = compileIgnore(DEFAULT_OVERLAP_IGNORE);

  it("ignores lock files at any depth", () => {
    expect(ignore("bun.lock")).toBe(true);
    expect(ignore("packages/web/package-lock.json")).toBe(true);
    expect(ignore("go.sum")).toBe(true);
    expect(ignore("README.md")).toBe(false);
    expect(ignore("src/lock.ts")).toBe(false);
  });

  it("ignores generated folders and their contents", () => {
    expect(ignore("dist/index.js")).toBe(true);
    expect(ignore("apps/web/node_modules/x/y.js")).toBe(true);
    expect(ignore("src/__generated__/types.ts")).toBe(true);
    expect(ignore("src/distance.ts")).toBe(false);
    expect(ignore("app.min.js")).toBe(true);
    expect(ignore("api.generated.ts")).toBe(true);
  });

  it("supports anchored paths, ** and re-includes", () => {
    const m = compileIgnore([
      "/docs/api/",
      "**/*.snap",
      "secret?.txt",
      "logs",
      "!logs/keep.log",
    ]);
    expect(m("docs/api/x.md")).toBe(true);
    expect(m("sub/docs/api/x.md")).toBe(false);
    expect(m("a/b/c.snap")).toBe(true);
    expect(m("x.snap")).toBe(true);
    expect(m("secret1.txt")).toBe(true);
    expect(m("secret12.txt")).toBe(false);
    expect(m("logs/a.log")).toBe(true);
    expect(m("logs/keep.log")).toBe(false);
    expect(m(".\\logs\\a.log")).toBe(true);
  });

  it("skips comments, blanks and bare markers", () => {
    const m = compileIgnore(["# c", "", "  ", "!", "/"]);
    expect(m("anything")).toBe(false);
  });
});

describe("parseIgnoreFile", () => {
  it("reads one pattern per line and caps the list", () => {
    expect(parseIgnoreFile("# x\r\nfoo/\n\n  bar.txt  \n")).toEqual([
      "foo/",
      "bar.txt",
    ]);
    const many = Array.from({ length: 500 }, (_, i) => `p${i}`).join("\n");
    expect(parseIgnoreFile(many)).toHaveLength(200);
  });
});

describe("prepareOverlapPaths", () => {
  it("normalises, dedupes, drops ignored and over-long paths, sorts", () => {
    const r = prepareOverlapPaths(
      [
        "b.ts",
        "a\\x.ts",
        "a/x.ts",
        "bun.lock",
        "",
        `${"x".repeat(2000)}`,
        "dir/",
      ],
      compileIgnore(DEFAULT_OVERLAP_IGNORE),
    );
    expect(r).toEqual({ paths: ["a/x.ts", "b.ts", "dir"], partial: false });
  });

  it("cuts at the path limit and marks the lane partial", () => {
    const paths = Array.from(
      { length: OVERLAP_LIMITS.maxPaths + 7 },
      (_, i) => `f${i}.ts`,
    );
    const r = prepareOverlapPaths(paths, () => false);
    expect(r.paths).toHaveLength(OVERLAP_LIMITS.maxPaths);
    expect(r.partial).toBe(true);
  });

  it("leaves out paths with control characters and keeps the rest", () => {
    const r = prepareOverlapPaths(
      ["README.md", "notes\tdraft.md", "line\nbreak.md", "del\u007f.md"],
      () => false,
    );
    expect(r).toEqual({ paths: ["README.md"], partial: false });
  });
});

describe("computeOverlaps", () => {
  it("pairs lanes of one repository that share paths, both ways", () => {
    const r = computeOverlaps([
      { laneId: "a", groupKey: "r1", paths: ["README.md", "src/x.ts"] },
      { laneId: "b", groupKey: "r1", paths: ["README.md", "src/y.ts"] },
      { laneId: "c", groupKey: "r1", paths: ["src/z.ts"] },
      { laneId: "d", groupKey: "r2", paths: ["README.md"] },
    ]);
    expect(r.get("a")).toEqual([{ laneId: "b", paths: ["README.md"] }]);
    expect(r.get("b")).toEqual([{ laneId: "a", paths: ["README.md"] }]);
    expect(r.has("c")).toBe(false);
    expect(r.has("d")).toBe(false);
  });

  it("lists every overlapping lane with sorted shared paths", () => {
    const r = computeOverlaps([
      { laneId: "a", groupKey: "g", paths: ["z", "y", "x"] },
      { laneId: "b", groupKey: "g", paths: ["y", "z"] },
      { laneId: "c", groupKey: "g", paths: ["x"] },
    ]);
    expect(r.get("a")).toEqual([
      { laneId: "b", paths: ["y", "z"] },
      { laneId: "c", paths: ["x"] },
    ]);
  });
});

describe("pathSetFingerprint", () => {
  it("changes with the paths, base and repository", () => {
    const a = pathSetFingerprint("k", "s", ["a"]);
    expect(pathSetFingerprint("k", "s", ["a"])).toBe(a);
    expect(pathSetFingerprint("k", "s", ["a", "b"])).not.toBe(a);
    expect(pathSetFingerprint("k", null, ["a"])).not.toBe(a);
    expect(pathSetFingerprint("k2", "s", ["a"])).not.toBe(a);
  });
});

describe("fitReport", () => {
  const lane = (id: string, n: number, len = 10): OverlapReportLane => ({
    laneId: id,
    name: id,
    branch: `b/${id}`,
    sessionId: null,
    vibeId: "v",
    repoKey: "k".repeat(64),
    baseSha: "0".repeat(40),
    paths: Array.from({ length: n }, (_, i) => `${"p".repeat(len)}/${i}`),
    partial: false,
  });

  it("leaves a small report as it is", () => {
    const r = fitReport([lane("a", 3)], ["gone"]);
    expect(r.cut).toBe(false);
    expect(r.lanes[0]?.paths).toHaveLength(3);
    expect(r.ended).toEqual(["gone"]);
  });

  it("caps lanes per agent", () => {
    const lanes = Array.from({ length: 25 }, (_, i) => lane(`l${i}`, 1));
    const r = fitReport(lanes, []);
    expect(r.lanes).toHaveLength(OVERLAP_LIMITS.maxLanesPerAgent);
    expect(r.cut).toBe(true);
  });

  it("drops paths from the largest lanes until it fits 64 KB", () => {
    const r = fitReport([lane("a", 500, 200), lane("b", 10)], []);
    expect(
      Buffer.byteLength(JSON.stringify({ lanes: r.lanes, ended: r.ended })),
    ).toBeLessThanOrEqual(OVERLAP_LIMITS.maxReportBytes);
    expect(r.cut).toBe(true);
    expect(r.lanes[0]?.partial).toBe(true);
    expect(r.lanes[1]?.paths).toHaveLength(10);
    expect(r.lanes[1]?.partial).toBe(false);
  });
});
