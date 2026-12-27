/**
 * AI tool posture collector (BOFF-23757).
 *
 * Reads the user and project configuration of Claude Code, Codex CLI, Gemini
 * CLI and GitHub Copilot CLI and builds the report the workspace receives.
 * The locations are relative to the home folder, so the same table holds on
 * Linux, Windows and macOS; the documented environment overrides
 * (CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME for Copilot) are honoured.
 *
 * Only allow-listed fields are ever put into the report (see
 * {@link AiPostureReport}); every string is then scrubbed for values that look
 * like credentials, and the report is capped at 200 servers and 64 KB.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import {
  type Autonomy,
  type Harness,
  type ParsedConfig,
  type Transport,
  parseClaudeProjectMcp,
  parseClaudeSettings,
  parseClaudeUserState,
  parseCodexConfig,
  parseCopilotConfig,
  parseCopilotMcp,
  parseGeminiSettings,
  PostureParseError,
} from "./parse.js";

export const COLLECTOR_VERSION = 1;
export const MAX_SERVERS = 200;
export const MAX_REPORT_BYTES = 64 * 1024;
/** Larger configuration files are not read (and the harness is reported PARSE_ERROR). */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export type CheckStatus =
  "CHECKED" | "NOT_INSTALLED" | "NOT_CHECKED" | "PARSE_ERROR";
export type Source = "USER_FILE" | "REPOSITORY_FILE";

/** The only fields that leave the machine. */
export interface AiPostureReport {
  collectorVersion: number;
  collectedAt: string;
  harnesses: Array<{
    harness: Harness;
    version: string | null;
    status: CheckStatus;
    defaultAutonomy: Autonomy;
  }>;
  servers: Array<{
    harness: Harness;
    name: string;
    transport: Transport;
    packageName: string | null;
    pinned: boolean | null;
    source: Source;
    repoPath: string | null;
    vibeId: string | null;
  }>;
}

export interface ScanTarget {
  vibeId: string;
  path: string;
}

export interface CollectOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  targets?: ScanTarget[];
  /** Returns the installed version of a harness CLI, or null when it is not installed. */
  versionOf?: (harness: Harness) => Promise<string | null>;
  now?: () => Date;
}

interface FileSpec {
  /** Absolute path for user files; repository-relative for repository files. */
  path: string;
  parse: (text: string) => ParsedConfig;
}

interface HarnessSpec {
  harness: Harness;
  userFiles: (
    home: string,
    env: Record<string, string | undefined>,
  ) => FileSpec[];
  repoFiles: FileSpec[];
}

export const HARNESS_SPECS: readonly HarnessSpec[] = [
  {
    harness: "CLAUDE_CODE",
    userFiles: (home, env) => {
      const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
      return [
        { path: join(home, ".claude.json"), parse: parseClaudeUserState },
        { path: join(dir, "settings.json"), parse: parseClaudeSettings },
      ];
    },
    repoFiles: [
      { path: ".mcp.json", parse: parseClaudeProjectMcp },
      { path: ".claude/settings.json", parse: parseClaudeSettings },
    ],
  },
  {
    harness: "CODEX_CLI",
    userFiles: (home, env) => [
      {
        path: join(env.CODEX_HOME || join(home, ".codex"), "config.toml"),
        parse: parseCodexConfig,
      },
    ],
    repoFiles: [{ path: ".codex/config.toml", parse: parseCodexConfig }],
  },
  {
    harness: "GEMINI_CLI",
    userFiles: (home) => [
      {
        path: join(home, ".gemini", "settings.json"),
        parse: parseGeminiSettings,
      },
    ],
    repoFiles: [{ path: ".gemini/settings.json", parse: parseGeminiSettings }],
  },
  {
    harness: "COPILOT_CLI",
    userFiles: (home, env) => {
      const dir = env.XDG_CONFIG_HOME
        ? join(env.XDG_CONFIG_HOME, ".copilot")
        : join(home, ".copilot");
      return [
        { path: join(dir, "mcp-config.json"), parse: parseCopilotMcp },
        { path: join(dir, "config.json"), parse: parseCopilotConfig },
      ];
    },
    repoFiles: [],
  },
];

type ReadResult =
  | { kind: "missing" }
  | { kind: "ok"; config: ParsedConfig }
  | { kind: "error" };

async function readConfig(
  path: string,
  parse: (text: string) => ParsedConfig,
): Promise<ReadResult> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { kind: "missing" };
    if (info.size > MAX_FILE_BYTES) return { kind: "error" };
    return { kind: "ok", config: parse(await readFile(path, "utf8")) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (err instanceof PostureParseError) return { kind: "error" };
    // Unreadable (permissions, I/O): nothing is known, so never "clean".
    return { kind: "error" };
  }
}

/** Credential shapes; a matching value is replaced before anything leaves the machine. */
const SECRET_SHAPES: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[abpors]-[A-Za-z0-9-]{10,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

/**
 * Long opaque tokens: 32 or more characters with upper-case and lower-case
 * letters and digits, or 32 or more hex digits. Plain lower-case names with
 * hyphens never match. A linear scan, no regex backtracking.
 */
function hasOpaqueToken(value: string): boolean {
  for (const token of value.split(/[^A-Za-z0-9+/_]+/)) {
    if (token.length < 32) continue;
    if (/^[0-9a-f]+$/.test(token)) return true;
    if (/[0-9]/.test(token) && /[A-Z]/.test(token) && /[a-z]/.test(token))
      return true;
  }
  return false;
}

export const REDACTED = "[redacted]";

/**
 * Replace credential-shaped values and any of the given known secret values
 * (for example the values of the harness files' env blocks, which the
 * collector never reports but uses as a second net).
 */
export function scrub(
  value: string,
  knownSecrets: readonly string[] = [],
): string {
  let out = value;
  for (const secret of knownSecrets) {
    if (secret.length >= 8 && out.includes(secret))
      out = out.split(secret).join(REDACTED);
  }
  return SECRET_SHAPES.some((re) => re.test(out)) || hasOpaqueToken(out)
    ? REDACTED
    : out;
}

const VERSION_RE = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/;

export function parseVersionOutput(output: string): string | null {
  return VERSION_RE.exec(output)?.[0] ?? null;
}

const HARNESS_BINARIES: Record<Harness, string> = {
  CLAUDE_CODE: "claude",
  CODEX_CLI: "codex",
  GEMINI_CLI: "gemini",
  COPILOT_CLI: "copilot",
};

/** `<cli> --version` with a 5 second limit; null when the CLI is not on PATH. */
export async function defaultVersionOf(
  harness: Harness,
): Promise<string | null> {
  const binary = HARNESS_BINARIES[harness];
  const resolved = Bun.which(binary);
  if (!resolved) return null;
  try {
    const proc = Bun.spawn([resolved, "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const timer = setTimeout(() => proc.kill(), 5000);
    const text = await new Response(proc.stdout).text();
    clearTimeout(timer);
    await proc.exited;
    return parseVersionOutput(text.slice(0, 500)) ?? "unknown";
  } catch {
    return "unknown";
  }
}

const AUTONOMY_RANK: Record<Autonomy, number> = {
  UNKNOWN: 0,
  ASK: 1,
  EDITS: 2,
  FULL: 3,
};

function safeRepoPath(root: string, rel: string): string | null {
  const abs = join(root, rel);
  const back = relative(root, abs);
  if (!back || back.startsWith("..") || isAbsolute(back)) return null;
  return back.replace(/\\/g, "/");
}

/**
 * Collect the posture report. Never throws for a harness: a file that cannot
 * be read or parsed marks that harness PARSE_ERROR.
 */
export async function collectAiPosture(
  options: CollectOptions = {},
): Promise<AiPostureReport> {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const targets = options.targets ?? [];
  const versionOf = options.versionOf ?? defaultVersionOf;
  const now = options.now ?? (() => new Date());

  const report: AiPostureReport = {
    collectorVersion: COLLECTOR_VERSION,
    collectedAt: now().toISOString(),
    harnesses: [],
    servers: [],
  };

  for (const spec of HARNESS_SPECS) {
    let found = false;
    let failed = false;
    // The user setting is the default; a repository setting can only make it riskier.
    let userAutonomy: Autonomy | null = null;
    let repoAutonomy: Autonomy | null = null;

    for (const file of spec.userFiles(home, env)) {
      const result = await readConfig(file.path, file.parse);
      if (result.kind === "missing") continue;
      found = true;
      if (result.kind === "error") {
        failed = true;
        continue;
      }
      if (result.config.autonomy) userAutonomy = result.config.autonomy;
      for (const server of result.config.servers) {
        report.servers.push({
          harness: spec.harness,
          ...server,
          source: "USER_FILE",
          repoPath: null,
          vibeId: null,
        });
      }
    }

    for (const target of targets) {
      for (const file of spec.repoFiles) {
        const repoPath = safeRepoPath(target.path, file.path);
        if (!repoPath) continue;
        const result = await readConfig(
          join(target.path, file.path),
          file.parse,
        );
        if (result.kind !== "ok") continue; // a broken repository file is not the harness's own state
        const autonomy = result.config.autonomy;
        if (
          autonomy &&
          (!repoAutonomy ||
            AUTONOMY_RANK[autonomy] > AUTONOMY_RANK[repoAutonomy])
        ) {
          repoAutonomy = autonomy;
        }
        for (const server of result.config.servers) {
          report.servers.push({
            harness: spec.harness,
            ...server,
            source: "REPOSITORY_FILE",
            repoPath,
            vibeId: target.vibeId,
          });
        }
      }
    }

    const version = await versionOf(spec.harness);
    let status: CheckStatus;
    if (failed) status = "PARSE_ERROR";
    else if (found || version) status = "CHECKED";
    else status = "NOT_INSTALLED";

    // Each harness asks before acting unless its configuration says otherwise.
    let defaultAutonomy: Autonomy =
      status === "CHECKED" ? (userAutonomy ?? "ASK") : "UNKNOWN";
    if (
      status === "CHECKED" &&
      repoAutonomy &&
      AUTONOMY_RANK[repoAutonomy] > AUTONOMY_RANK[defaultAutonomy]
    ) {
      defaultAutonomy = repoAutonomy;
    }
    report.harnesses.push({
      harness: spec.harness,
      version: version && version !== "unknown" ? scrub(version) : null,
      status,
      defaultAutonomy,
    });
  }

  return capReport(scrubReport(report));
}

export function scrubReport(
  report: AiPostureReport,
  knownSecrets: readonly string[] = [],
): AiPostureReport {
  const clean = (value: string | null) =>
    value !== null && scrub(value, knownSecrets) === value ? value : null;
  const servers: AiPostureReport["servers"] = [];
  for (const server of report.servers) {
    // A server whose name holds a credential is dropped rather than sent as "[redacted]".
    if (clean(server.name) === null) continue;
    const packageName = clean(server.packageName);
    servers.push({
      ...server,
      packageName,
      pinned: packageName ? server.pinned : null,
      repoPath: clean(server.repoPath),
    });
  }
  return { ...report, servers };
}

export function capReport(report: AiPostureReport): AiPostureReport {
  const capped: AiPostureReport = {
    ...report,
    servers: report.servers.slice(0, MAX_SERVERS),
  };
  while (
    capped.servers.length > 0 &&
    Buffer.byteLength(
      JSON.stringify({ harnesses: capped.harnesses, servers: capped.servers }),
      "utf8",
    ) > MAX_REPORT_BYTES
  ) {
    capped.servers = capped.servers.slice(
      0,
      Math.floor(capped.servers.length * 0.9),
    );
  }
  return capped;
}
