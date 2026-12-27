/**
 * Overlap check between lanes (BOFF-23752).
 *
 * Separate worktrees stop two AI sessions from overwriting each other's
 * files, but the clash only moves to merge time. This module finds lanes of
 * the same repository that change the same paths while they are still in
 * progress.
 *
 * Step 1 (always on, nothing leaves the machine): the agent compares its own
 * active lanes. Step 2 (opt-in per vibe): the agent reports each lane's
 * changed paths to the workspace service, which compares lanes across
 * machines (see lane-tracking.ts). Both steps share the helpers here:
 *
 *  - the ignore list (lock files, generated folders, `.vibe-overlap-ignore`
 *    and the vibe's own list), so a dependency bump in every lane is not
 *    reported as a clash;
 *  - the normalised remote URL and the salted repository key, so every agent
 *    of a workspace names the same repository the same way without the raw
 *    remote ever leaving the machine;
 *  - the overlap computation and the report limits.
 */
import { createHash } from "node:crypto";

/** Limits of one agent's reports; the same on every plan. */
export const OVERLAP_LIMITS = {
  /** Changed paths kept per lane; more are cut and the lane marked partial. */
  maxPaths: 500,
  /**
   * Bytes of one report as JSON: 60 KB, so the bridge frame with its
   * envelope stays under the agent's 64 KB request cap.
   */
  maxReportBytes: 60 * 1024,
  /** Lanes one agent reports. */
  maxLanesPerAgent: 20,
  /** Least time between two reports of one agent. */
  minIntervalMs: 5_000,
  /** A lane whose paths did not change is reported again after this. */
  heartbeatMs: 60_000,
  /** Longest path accepted, in characters. */
  maxPathLength: 1024,
} as const;

/**
 * Paths that change in every lane without being anyone's work: lock files
 * and generated or vendored folders. Patterns use the `.gitignore` subset
 * described at {@link compileIgnore}.
 */
export const DEFAULT_OVERLAP_IGNORE: readonly string[] = [
  // Lock files of the common package managers.
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
  "flake.lock",
  "*.lockb",
  // Generated, built or vendored folders.
  "node_modules/",
  "dist/",
  "build/",
  "out/",
  "coverage/",
  "target/",
  ".next/",
  ".nuxt/",
  ".svelte-kit/",
  ".turbo/",
  ".vite/",
  ".cache/",
  "__generated__/",
  "generated/",
  "vendor/",
  "__pycache__/",
  ".venv/",
  // Generated files many repositories commit.
  "*.generated.*",
  "*.min.js",
  "*.min.css",
  "*.map",
];

/** The repository file that adds patterns to the ignore list. */
export const OVERLAP_IGNORE_FILE = ".vibe-overlap-ignore";

/** Most patterns taken from one ignore list. */
const MAX_IGNORE_PATTERNS = 200;

export type PathMatcher = (repoRelativePath: string) => boolean;

/**
 * Parse an ignore file: one pattern per line, `#` comments and blank lines
 * skipped, at most {@link MAX_IGNORE_PATTERNS} patterns.
 */
export function parseIgnoreFile(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .slice(0, MAX_IGNORE_PATTERNS);
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** One glob segment sequence to a regex body (`**`, `*`, `?`). */
function globToRegexBody(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? "";
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches any number of folders, `**` anything.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += escapeRegex(c);
    }
  }
  return out;
}

/**
 * Compile ignore patterns into one matcher. The supported `.gitignore`
 * subset:
 *
 *  - `name` (no slash) matches a file or folder of that name at any depth;
 *  - `name/` matches a folder of that name at any depth and all under it;
 *  - `a/b` or `/a/b` (with a slash) matches from the repository root;
 *  - `*`, `?` and `**` work as in `.gitignore`;
 *  - `!pattern` re-includes what an earlier pattern ignored.
 *
 * Paths are compared with forward slashes, case-sensitively.
 */
export function compileIgnore(patterns: readonly string[]): PathMatcher {
  const rules: Array<{ re: RegExp; negate: boolean }> = [];
  for (const raw of patterns.slice(0, MAX_IGNORE_PATTERNS * 2)) {
    let p = raw.trim();
    if (!p || p.startsWith("#")) continue;
    const negate = p.startsWith("!");
    if (negate) p = p.slice(1);
    const dirOnly = p.endsWith("/");
    if (dirOnly) p = p.replace(/\/+$/, "");
    if (!p) continue;
    const anchored = p.includes("/");
    p = p.replace(/^\/+/, "");
    const body = globToRegexBody(p);
    const prefix = anchored ? "^" : "^(?:.*/)?";
    // A folder pattern matches everything below it; a plain name matches
    // the file itself or, when it is a folder, everything below it.
    const suffix = dirOnly ? "/.*$" : "(?:/.*)?$";
    rules.push({ re: new RegExp(prefix + body + suffix), negate });
  }
  return (repoRelativePath: string) => {
    const p = repoRelativePath.replace(/\\/g, "/").replace(/^\.\//, "");
    let ignored = false;
    for (const rule of rules) {
      if (rule.re.test(p)) ignored = !rule.negate;
    }
    return ignored;
  };
}

/**
 * Normalise a Git remote URL so every agent names a repository the same way,
 * whatever form its clone used:
 *
 *   git@github.com:Org/Repo.git        -> github.com/org/repo
 *   https://user:token@GitHub.com/Org/Repo/ -> github.com/org/repo
 *   ssh://git@host.example:2222/a/b.git -> host.example/a/b
 *
 * Credentials, ports, the `.git` suffix and trailing slashes are dropped and
 * the result is lower-cased. Returns null for a local path or anything that
 * is not a recognisable remote.
 */
export function normaliseRemoteUrl(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  let url = raw.trim();
  if (!url) return null;
  let host: string;
  let repoPath: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(url);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol === "file:") return null;
    host = parsed.hostname;
    repoPath = decodeURIComponent(parsed.pathname);
  } else if (scp && !/^[a-z]:$/i.test(`${scp[1]}:`)) {
    host = scp[1] ?? "";
    repoPath = scp[2] ?? "";
  } else {
    return null;
  }
  url = repoPath
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/");
  host = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || !url) return null;
  return `${host}/${url}`.toLowerCase();
}

/**
 * The repository key a report carries: SHA-256 of the normalised remote,
 * salted with the workspace the service names. Two agents of one workspace
 * get the same key for the same repository; the remote itself never leaves
 * the machine, and keys of different workspaces never match.
 */
export function repoKeyFor(salt: string, normalisedRemote: string): string {
  return createHash("sha256")
    .update(`vibecontrols-repo-key\n${salt}\n${normalisedRemote}`)
    .digest("hex");
}

/** A lane and the paths it changed, as the overlap computation sees it. */
export interface OverlapInput {
  laneId: string;
  /** Lanes with the same key are the same repository. */
  groupKey: string;
  paths: readonly string[];
}

export interface LaneOverlap {
  laneId: string;
  paths: string[];
}

/**
 * For every lane, the other lanes of the same repository that changed at
 * least one of the same paths, with the shared paths (sorted). Lanes without
 * overlaps are absent from the result.
 */
export function computeOverlaps(
  lanes: readonly OverlapInput[],
): Map<string, LaneOverlap[]> {
  const byGroup = new Map<string, OverlapInput[]>();
  for (const lane of lanes) {
    const list = byGroup.get(lane.groupKey) ?? [];
    list.push(lane);
    byGroup.set(lane.groupKey, list);
  }
  const result = new Map<string, LaneOverlap[]>();
  for (const group of byGroup.values()) {
    if (group.length < 2) continue;
    const sets = group.map((l) => new Set(l.paths));
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        const setA = sets[i];
        const setB = sets[j];
        if (!a || !b || !setA || !setB) continue;
        const [small, large] =
          setA.size <= setB.size ? [setA, setB] : [setB, setA];
        const shared: string[] = [];
        for (const p of small) if (large.has(p)) shared.push(p);
        if (shared.length === 0) continue;
        shared.sort();
        const forA = result.get(a.laneId) ?? [];
        forA.push({ laneId: b.laneId, paths: shared });
        result.set(a.laneId, forA);
        const forB = result.get(b.laneId) ?? [];
        forB.push({ laneId: a.laneId, paths: [...shared] });
        result.set(b.laneId, forB);
      }
    }
  }
  return result;
}

/**
 * Clean a lane's changed paths for comparison: forward slashes, no empty or
 * over-long entries, no duplicates, ignored paths removed, sorted, cut to
 * {@link OVERLAP_LIMITS.maxPaths}.
 */
/** True when the path holds a C0 control character or DEL. */
function hasControlChar(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function prepareOverlapPaths(
  paths: readonly string[],
  ignore: PathMatcher,
): { paths: string[]; partial: boolean } {
  const seen = new Set<string>();
  for (const raw of paths) {
    const p = raw.replace(/\\/g, "/").replace(/\/$/, "");
    if (!p || p.length > OVERLAP_LIMITS.maxPathLength) continue;
    // The service refuses a report whose paths hold control characters
    // (tab, newline and the like), so one oddly named file would leave the
    // remote overlap check unavailable for every lane of this agent. Such a
    // path is left out instead; the other paths are still compared.
    if (hasControlChar(p)) continue;
    if (ignore(p)) continue;
    seen.add(p);
  }
  const sorted = [...seen].sort();
  const partial = sorted.length > OVERLAP_LIMITS.maxPaths;
  return {
    paths: partial ? sorted.slice(0, OVERLAP_LIMITS.maxPaths) : sorted,
    partial,
  };
}

/** A stable fingerprint of a path set, to send only when it changes. */
export function pathSetFingerprint(
  repoKey: string,
  baseSha: string | null,
  paths: readonly string[],
): string {
  return createHash("sha256")
    .update(`${repoKey}\n${baseSha ?? ""}\n${paths.join("\n")}`)
    .digest("hex");
}

/** One lane in an overlap report to the service. */
export interface OverlapReportLane {
  laneId: string;
  /** Display name: the lane's session name, never a path. */
  name: string;
  branch: string;
  sessionId: string | null;
  vibeId: string;
  repoKey: string;
  baseSha: string | null;
  paths: string[];
  partial: boolean;
}

/**
 * Fit a report into {@link OVERLAP_LIMITS}: at most `maxLanesPerAgent`
 * lanes, and paths dropped from the largest lanes (which are then marked
 * partial) until the JSON is under `maxReportBytes`.
 */
export function fitReport(
  lanes: readonly OverlapReportLane[],
  ended: readonly string[],
): { lanes: OverlapReportLane[]; ended: string[]; cut: boolean } {
  let cut = lanes.length > OVERLAP_LIMITS.maxLanesPerAgent;
  const out = lanes
    .slice(0, OVERLAP_LIMITS.maxLanesPerAgent)
    .map((l) => ({ ...l, paths: [...l.paths] }));
  const endedOut = ended.slice(0, 100);
  const size = () =>
    Buffer.byteLength(JSON.stringify({ lanes: out, ended: endedOut }), "utf8");
  let guard = 0;
  while (size() > OVERLAP_LIMITS.maxReportBytes && guard++ < 10_000) {
    let largest: OverlapReportLane | undefined;
    for (const l of out) {
      if (!largest || l.paths.length > largest.paths.length) largest = l;
    }
    if (!largest || largest.paths.length === 0) break;
    const drop = Math.max(1, Math.ceil(largest.paths.length / 10));
    largest.paths.splice(largest.paths.length - drop, drop);
    largest.partial = true;
    cut = true;
  }
  return { lanes: out, ended: endedOut, cut };
}
