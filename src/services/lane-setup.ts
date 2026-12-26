/**
 * Lane setup: the optional `.vibe-worktree-setup` file (BOFF-23750).
 *
 * A new lane is a clean checkout, so files Git does not track (`.env`,
 * `node_modules`, local certificates) are missing there. A repository can
 * list what a lane needs in `.vibe-worktree-setup` at its root, one step per
 * line, run in order when a lane is created:
 *
 *   # comments and blank lines are ignored
 *   link .env            link the main checkout's file or folder into the lane
 *   copy .env.local      copy it instead (the lane gets its own copy)
 *   run bun install      run a command in the lane folder
 *
 * Rules
 * - Paths are relative to the repository root, use `/` or `\`, and must stay
 *   inside the repository (no absolute paths, no `..`, nothing under `.git`).
 *   The source must resolve inside the main checkout and the target inside
 *   the lane, after following links, so a step can never read or write
 *   outside those two folders.
 * - A target that already exists in the lane (for example a tracked file) is
 *   left alone and the step is reported as skipped.
 * - `link` makes a symbolic link (a junction for folders on Windows). Where
 *   Windows refuses a file link (no Developer Mode), the file is copied and
 *   the step says so.
 * - `run` starts the program directly, without a shell: no pipes, `&&`,
 *   redirects or variables. Quote arguments with spaces ("..." or '...').
 *   Commands run only where the agent operator allows commands from a remote
 *   caller (the same rule as Full Auto), or where
 *   `VIBE_ALLOW_LANE_SETUP_COMMANDS=1` is set on the agent. Each command has
 *   a time limit (`VIBE_AI_LANE_SETUP_TIMEOUT_SEC`, default 600).
 * - The file may hold at most 50 steps and 16 KB.
 */

import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
// Function declarations only, so the cycle with lanes.ts is safe.
import { isInside } from "./lanes.js";

export const LANE_SETUP_FILE = ".vibe-worktree-setup";
const MAX_STEPS = 50;
const MAX_FILE_BYTES = 16 * 1024;
const OUTPUT_TAIL_CHARS = 4000;

export type LaneSetupStepKind = "link" | "copy" | "run";

export interface LaneSetupStep {
  /** 1-based line in the setup file, for error messages. */
  line: number;
  kind: LaneSetupStepKind;
  /** Repository-relative path (`/` separated) or the command as written. */
  target: string;
  /** Program and arguments of a `run` step. */
  argv?: string[];
}

export interface LaneSetupParseError {
  line: number;
  message: string;
}

export interface ParsedLaneSetup {
  steps: LaneSetupStep[];
  errors: LaneSetupParseError[];
}

export type LaneSetupStepStatus =
  "pending" | "running" | "ok" | "skipped" | "failed";

export interface LaneSetupStepResult {
  line: number;
  kind: LaneSetupStepKind;
  target: string;
  status: LaneSetupStepStatus;
  message?: string;
  /** Last lines of a command's output. */
  output?: string;
  durationMs?: number;
  /** A `link` step that made a link the lane must remove before Git does. */
  linked?: boolean;
}

export type LaneSetupStatus = "running" | "done" | "failed";

export interface LaneSetupState {
  file: string;
  status: LaneSetupStatus;
  steps: LaneSetupStepResult[];
  /** Whether `run` steps were allowed when the setup started. */
  commandsAllowed: boolean;
  /** Lines of the setup file that could not be used. */
  errors: LaneSetupParseError[];
  startedAt: string;
  finishedAt: string | null;
}

/** What the New Session dialog shows before a lane is created. */
export interface LaneSetupPreview {
  file: string;
  links: number;
  copies: number;
  commands: number;
  errors: LaneSetupParseError[];
}

// ── Parsing ──────────────────────────────────────────────────────────

/**
 * Normalises a setup path to a `/` separated repository-relative path, or
 * returns null when it is absolute, leaves the repository or names `.git`.
 */
export function normaliseSetupPath(raw: string): string | null {
  const value = raw.trim().replace(/\\/g, "/");
  if (!value || value.startsWith("/") || /^[a-zA-Z]:/.test(value)) {
    return null;
  }
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    if ([...part].some((ch) => ch.charCodeAt(0) < 0x20)) return null;
    parts.push(part);
  }
  if (parts.length === 0) return null;
  if (parts[0]?.toLowerCase() === ".git") return null;
  return parts.join("/");
}

/**
 * Splits a command line into program and arguments the way a user expects
 * from a shell, without running one: spaces separate, "..." and '...' group,
 * a backslash escapes the next character inside double quotes. Returns null
 * for unbalanced quotes or an empty command.
 */
export function splitCommand(text: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        cur += text[i + 1];
        i++;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === " " || ch === "\t") {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) return null;
  if (has) out.push(cur);
  return out.length > 0 ? out : null;
}

/** Shell operators a `run` step cannot use, because no shell runs it. */
const SHELL_ONLY = /(^|\s)(\||\|\||&&|;|>|>>|<|2>&1)(\s|$)/;

export function parseLaneSetup(text: string): ParsedLaneSetup {
  const steps: LaneSetupStep[] = [];
  const errors: LaneSetupParseError[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = (lines[i] ?? "").trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    const keyword = (m?.[1] ?? line).toLowerCase();
    const rest = (m?.[2] ?? "").trim();
    if (keyword !== "link" && keyword !== "copy" && keyword !== "run") {
      errors.push({
        line: lineNo,
        message: `Unknown step "${keyword}". Use link, copy or run.`,
      });
      continue;
    }
    if (!rest) {
      errors.push({
        line: lineNo,
        message: `"${keyword}" needs ${keyword === "run" ? "a command" : "a path"}.`,
      });
      continue;
    }
    if (steps.length >= MAX_STEPS) {
      errors.push({
        line: lineNo,
        message: `Only the first ${MAX_STEPS} steps are used.`,
      });
      break;
    }
    if (keyword === "run") {
      const argv = splitCommand(rest);
      if (!argv) {
        errors.push({
          line: lineNo,
          message: "The command has an open quote.",
        });
      } else if (SHELL_ONLY.test(rest)) {
        errors.push({
          line: lineNo,
          message:
            "Commands run without a shell, so |, &&, ;, < and > do not work. Put one command per run line, or call a script.",
        });
      } else {
        steps.push({ line: lineNo, kind: "run", target: rest, argv });
      }
      continue;
    }
    const rel = normaliseSetupPath(rest);
    if (!rel) {
      errors.push({
        line: lineNo,
        message: `"${rest}" must be a path inside the repository (no absolute path, no "..", nothing under .git).`,
      });
      continue;
    }
    steps.push({ line: lineNo, kind: keyword, target: rel });
  }
  return { steps, errors };
}

/** Reads and parses the repository's setup file; null when there is none. */
export function readLaneSetup(
  repoRoot: string,
): (ParsedLaneSetup & { file: string }) | null {
  const file = path.join(repoRoot, LANE_SETUP_FILE);
  let size: number;
  try {
    const st = statSync(file);
    if (!st.isFile()) return null;
    size = st.size;
  } catch {
    return null;
  }
  if (size > MAX_FILE_BYTES) {
    return {
      file: LANE_SETUP_FILE,
      steps: [],
      errors: [
        {
          line: 0,
          message: `${LANE_SETUP_FILE} is larger than ${MAX_FILE_BYTES / 1024} KB and was not used.`,
        },
      ],
    };
  }
  return {
    file: LANE_SETUP_FILE,
    ...parseLaneSetup(readFileSync(file, "utf8")),
  };
}

export function previewLaneSetup(repoRoot: string): LaneSetupPreview | null {
  const parsed = readLaneSetup(repoRoot);
  if (!parsed) return null;
  const count = (kind: LaneSetupStepKind) =>
    parsed.steps.filter((s) => s.kind === kind).length;
  return {
    file: parsed.file,
    links: count("link"),
    copies: count("copy"),
    commands: count("run"),
    errors: parsed.errors,
  };
}

// ── File steps ───────────────────────────────────────────────────────

function realOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** The real path of the deepest folder of `p` that exists. */
function realExistingAncestor(p: string): string | null {
  let cur = path.dirname(p);
  for (;;) {
    const real = realOrNull(cur);
    if (real) return real;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

function existsNoFollow(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export interface FileStepOptions {
  platform?: NodeJS.Platform;
  /** Replaceable for tests: makes the link. */
  symlink?: typeof symlinkSync;
}

/** Applies one `link` or `copy` step; never throws. */
export function applyFileStep(
  step: LaneSetupStep,
  repoRoot: string,
  laneRoot: string,
  opts: FileStepOptions = {},
): LaneSetupStepResult {
  const started = Date.now();
  const result = (
    status: LaneSetupStepStatus,
    message?: string,
    linked?: boolean,
  ): LaneSetupStepResult => ({
    line: step.line,
    kind: step.kind,
    target: step.target,
    status,
    ...(message ? { message } : {}),
    ...(linked ? { linked } : {}),
    durationMs: Date.now() - started,
  });
  const platform = opts.platform ?? process.platform;
  const makeLink = opts.symlink ?? symlinkSync;
  const realRepo = realOrNull(repoRoot);
  const realLane = realOrNull(laneRoot);
  if (!realRepo || !realLane) {
    return result("failed", "The repository or the lane folder is missing.");
  }
  const source = path.join(repoRoot, ...step.target.split("/"));
  const realSource = realOrNull(source);
  if (!realSource) {
    return result("skipped", "Not found in the main checkout.");
  }
  if (!isInside(realRepo, realSource)) {
    return result(
      "failed",
      "The source points outside the repository, so it was not used.",
    );
  }
  const target = path.join(laneRoot, ...step.target.split("/"));
  if (existsNoFollow(target)) {
    return result("skipped", "Already in the lane.");
  }
  const parent = realExistingAncestor(target);
  if (!parent || !isInside(realLane, parent)) {
    return result(
      "failed",
      "The target points outside the lane, so it was not used.",
    );
  }
  const isDir = statSync(realSource).isDirectory();
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    if (step.kind === "copy") {
      cpSync(realSource, target, {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
      return result("ok");
    }
    try {
      makeLink(
        realSource,
        target,
        platform === "win32" ? (isDir ? "junction" : "file") : undefined,
      );
      return result("ok", undefined, true);
    } catch (err) {
      // Windows needs Developer Mode or admin rights for a file link.
      if (platform === "win32" && !isDir) {
        cpSync(realSource, target, { errorOnExist: true, force: false });
        return result(
          "ok",
          `Copied, because Windows did not allow a link (${errorCode(err)}). Turn on Developer Mode to get links.`,
        );
      }
      throw err;
    }
  } catch (err) {
    return result("failed", `Could not ${step.kind}: ${errorCode(err)}`);
  }
}

/** Whether `p` is a symbolic link or junction (false when it is gone). */
export function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return String((err as { code: unknown }).code);
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Removes the links a setup made, so removing the worktree can never follow
 * one into the main checkout. Only entries that are still links are touched.
 */
export function removeSetupLinks(
  laneRoot: string,
  setup: LaneSetupState | null | undefined,
): string[] {
  const removed: string[] = [];
  for (const step of setup?.steps ?? []) {
    if (step.kind !== "link" || !step.linked) continue;
    const target = path.join(laneRoot, ...step.target.split("/"));
    if (!isSymlink(target)) continue;
    try {
      unlinkSync(target);
      removed.push(step.target);
    } catch {
      try {
        // A Windows junction is removed as an empty folder.
        rmdirSync(target);
        removed.push(step.target);
      } catch {
        /* left for git worktree remove, which does not follow links */
      }
    }
  }
  return removed;
}

/** Repository-relative paths of links a setup made (for the finish guard). */
export function setupLinkTargets(
  setup: LaneSetupState | null | undefined,
): Set<string> {
  return new Set(
    (setup?.steps ?? [])
      .filter((s) => s.kind === "link" && s.linked)
      .map((s) => s.target),
  );
}

// ── Commands ─────────────────────────────────────────────────────────

export interface CommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

export type CommandRunner = (
  argv: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<CommandResult>;

/** Characters cmd.exe would read as syntax when it starts a .cmd file. */
const CMD_META = /[&|<>^%!"\r\n]/;

/** How a resolved program is started, or why it is refused. */
export type SpawnPlan =
  | { ok: true; cmd: string[]; windowsVerbatimArguments: boolean }
  | { ok: false; output: string };

/**
 * Builds the command line for a resolved program. On Windows a `.cmd`/`.bat`
 * program (npm, pnpm, yarn, npx) can only be started through cmd.exe, as
 * `cmd.exe /d /s /c ""C:\path\npm.cmd" install"`. That last argument is
 * already quoted the way cmd.exe's `/s` rule expects, so it must reach
 * cmd.exe verbatim: Bun would otherwise quote it again and cmd.exe would
 * answer "is not recognized as an internal or external command". Arguments
 * cmd.exe would read as syntax are refused instead of escaped.
 */
export function planSpawn(
  program: string,
  resolved: string,
  args: string[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): SpawnPlan {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(resolved)) {
    return {
      ok: true,
      cmd: [resolved, ...args],
      windowsVerbatimArguments: false,
    };
  }
  if (args.some((a) => CMD_META.test(a))) {
    return {
      ok: false,
      output: `"${program}" is a Windows batch file, and its arguments hold characters cmd.exe would run as commands (& | < > ^ % ! "). Call a script instead.`,
    };
  }
  const line = [resolved, ...args]
    .map((a) => (a === "" || /\s/.test(a) ? `"${a}"` : a))
    .join(" ");
  return {
    ok: true,
    cmd: [env["ComSpec"] ?? "cmd.exe", "/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * Starts a program without a shell (a Windows batch file goes through
 * cmd.exe, see `planSpawn`).
 */
export const runSetupCommand: CommandRunner = async (
  argv,
  cwd,
  env,
  timeoutMs,
  signal,
) => {
  const [program, ...args] = argv;
  if (!program)
    return { code: null, output: "Empty command.", timedOut: false };
  const resolved =
    Bun.which(program, { PATH: env["PATH"] ?? env["Path"] ?? "", cwd }) ?? null;
  if (!resolved) {
    return {
      code: null,
      output: `"${program}" was not found on the agent's PATH. Install it there or use its full path.`,
      timedOut: false,
    };
  }
  const plan = planSpawn(program, resolved, args, env);
  if (!plan.ok) return { code: null, output: plan.output, timedOut: false };
  const cmd = plan.cmd;
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  const onAbort = () => proc.kill();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: timedOut ? null : code, output: stdout + stderr, timedOut };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
};

/** The last `OUTPUT_TAIL_CHARS` characters, starting at a line break. */
export function outputTail(output: string): string {
  const text = output.trimEnd();
  if (text.length <= OUTPUT_TAIL_CHARS) return text;
  const tail = text.slice(-OUTPUT_TAIL_CHARS);
  const nl = tail.indexOf("\n");
  return `...\n${nl >= 0 ? tail.slice(nl + 1) : tail}`;
}
