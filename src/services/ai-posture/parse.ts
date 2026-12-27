/**
 * Parsers for the AI tool posture collector (BOFF-23757).
 *
 * Each parser turns the text of one harness configuration file into the
 * allow-listed posture fields and nothing else: server names, transport, a
 * registry-shaped package name with a pinned flag, and the default autonomy.
 * Commands, arguments, environment values, headers and URLs are read only to
 * classify a server and are never returned.
 *
 * A file that does not parse throws {@link PostureParseError}: the caller then
 * reports the harness as PARSE_ERROR, never as clean.
 */

export type Harness =
  "CLAUDE_CODE" | "CODEX_CLI" | "GEMINI_CLI" | "COPILOT_CLI";
export type Autonomy = "ASK" | "EDITS" | "FULL" | "UNKNOWN";
export type Transport = "STDIO" | "HTTP" | "SSE" | "UNKNOWN";

export interface ParsedServer {
  name: string;
  transport: Transport;
  packageName: string | null;
  pinned: boolean | null;
}

export interface ParsedConfig {
  servers: ParsedServer[];
  /** null when the file says nothing about autonomy. */
  autonomy: Autonomy | null;
}

export class PostureParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostureParseError";
  }
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): Json {
  let parsed: unknown;
  try {
    // Tolerate a UTF-8 byte order mark, which editors on Windows often write.
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new PostureParseError(`not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(parsed))
    throw new PostureParseError("top level is not an object");
  return parsed;
}

function parseToml(text: string): Json {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (err) {
    throw new PostureParseError(`not valid TOML: ${(err as Error).message}`);
  }
  if (!isObject(parsed))
    throw new PostureParseError("top level is not a table");
  return parsed;
}

const NPM_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9._~-]{0,100}\/)?[a-z0-9][a-z0-9._~-]{0,100}$/;
const PYPI_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const EXACT_VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function baseCommand(command: string): string {
  const last = command.replace(/\\/g, "/").split("/").pop() ?? "";
  return last.toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, "");
}

/** Split `@scope/pkg@1.2.3` or `pkg@latest` into name and version (npm grammar). */
function splitNpmSpec(spec: string): { name: string; version: string | null } {
  const at = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@");
  if (at <= 0) return { name: spec, version: null };
  return { name: spec.slice(0, at), version: spec.slice(at + 1) || null };
}

/** Split `pkg==1.2.3` or `pkg@1.2.3` (uvx) into name and version. */
function splitPypiSpec(spec: string): { name: string; version: string | null } {
  const eq = spec.indexOf("==");
  if (eq > 0)
    return { name: spec.slice(0, eq), version: spec.slice(eq + 2) || null };
  const at = spec.indexOf("@");
  if (at > 0)
    return { name: spec.slice(0, at), version: spec.slice(at + 1) || null };
  // Any other specifier (>=, ~=, extras) is not an exact pin.
  const m = /^([A-Za-z0-9._-]+)/.exec(spec);
  return { name: m?.[1] ?? spec, version: m && m[1] !== spec ? "range" : null };
}

const NPX_FLAGS_WITH_VALUE = new Set([
  "-p",
  "--package",
  "-c",
  "--call",
  "--registry",
  "--cache",
]);
const UVX_FLAGS_WITH_VALUE = new Set([
  "--with",
  "--python",
  "-p",
  "--index",
  "--index-url",
  "--extra-index-url",
]);

/**
 * The registry package a stdio server is started from, when it is started
 * through npx, bunx, pnpm dlx or uvx. Anything else (a local script, a binary,
 * docker) has no package and is never described further.
 */
export function packageOf(
  command: unknown,
  args: unknown,
): { packageName: string | null; pinned: boolean | null } {
  const none = { packageName: null, pinned: null };
  if (typeof command !== "string") return none;
  let words = [
    command,
    ...(Array.isArray(args)
      ? args.filter((a): a is string => typeof a === "string")
      : []),
  ];
  // Windows wrappers: `cmd /c npx ...`.
  if (baseCommand(words[0] ?? "") === "cmd" && /^\/c$/i.test(words[1] ?? ""))
    words = words.slice(2);
  let tool = baseCommand(words[0] ?? "");
  let rest = words.slice(1);
  if ((tool === "pnpm" || tool === "yarn") && rest[0] === "dlx") {
    tool = "npx";
    rest = rest.slice(1);
  }
  if (tool === "bunx" || tool === "pnpx") tool = "npx";
  if (tool !== "npx" && tool !== "uvx") return none;

  const withValue =
    tool === "npx" ? NPX_FLAGS_WITH_VALUE : UVX_FLAGS_WITH_VALUE;
  let spec: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i] ?? "";
    if (word === "--") {
      spec = rest[i + 1] ?? null;
      break;
    }
    if (tool === "uvx" && word === "--from") {
      spec = rest[i + 1] ?? null;
      break;
    }
    if (tool === "npx" && (word === "-p" || word === "--package")) {
      spec = rest[i + 1] ?? null;
      break;
    }
    if (word.startsWith("--package=")) {
      spec = word.slice("--package=".length);
      break;
    }
    if (word.startsWith("-")) {
      if (withValue.has(word)) i += 1;
      continue;
    }
    spec = word;
    break;
  }
  if (!spec) return none;
  const { name, version } =
    tool === "npx" ? splitNpmSpec(spec) : splitPypiSpec(spec);
  const grammar = tool === "npx" ? NPM_NAME_RE : PYPI_NAME_RE;
  if (!grammar.test(name)) return none;
  return {
    packageName: name,
    pinned: !!version && EXACT_VERSION_RE.test(version),
  };
}

function transportOf(entry: Json): Transport {
  const type = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  if (type === "stdio" || type === "local") return "STDIO";
  if (type === "sse") return "SSE";
  if (
    type === "http" ||
    type === "streamable-http" ||
    type === "streamablehttp"
  )
    return "HTTP";
  if (typeof entry.command === "string") return "STDIO";
  if (typeof entry.httpUrl === "string") return "HTTP";
  if (typeof entry.url === "string")
    return /\/sse\/?$/i.test(entry.url) ? "SSE" : "HTTP";
  return "UNKNOWN";
}

function serversOf(map: unknown): ParsedServer[] {
  if (map === undefined || map === null) return [];
  if (!isObject(map))
    throw new PostureParseError("MCP servers entry is not an object");
  const out: ParsedServer[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!isObject(raw)) continue;
    if (raw.disabled === true || raw.enabled === false) continue;
    const transport = transportOf(raw);
    const pkg =
      transport === "STDIO"
        ? packageOf(raw.command, raw.args)
        : { packageName: null, pinned: null };
    out.push({ name, transport, ...pkg });
  }
  return out;
}

/** Claude Code `~/.claude.json` (user servers) — top-level mcpServers only. */
export function parseClaudeUserState(text: string): ParsedConfig {
  const doc = parseJson(text);
  return { servers: serversOf(doc.mcpServers), autonomy: null };
}

/** Claude Code `.mcp.json` in a repository. */
export function parseClaudeProjectMcp(text: string): ParsedConfig {
  const doc = parseJson(text);
  return { servers: serversOf(doc.mcpServers), autonomy: null };
}

/** Claude Code `settings.json` (user `~/.claude/settings.json` or repository `.claude/settings.json`). */
export function parseClaudeSettings(text: string): ParsedConfig {
  const doc = parseJson(text);
  const permissions = isObject(doc.permissions) ? doc.permissions : {};
  const mode =
    typeof permissions.defaultMode === "string"
      ? permissions.defaultMode
      : null;
  let autonomy: Autonomy | null = null;
  if (mode === "bypassPermissions") autonomy = "FULL";
  else if (mode === "acceptEdits") autonomy = "EDITS";
  else if (mode === "default" || mode === "plan") autonomy = "ASK";
  else if (mode !== null) autonomy = "UNKNOWN";
  return { servers: serversOf(doc.mcpServers), autonomy };
}

/** Codex CLI `config.toml` (user `~/.codex/config.toml` or repository `.codex/config.toml`). */
export function parseCodexConfig(text: string): ParsedConfig {
  const doc = parseToml(text);
  const approval =
    typeof doc.approval_policy === "string" ? doc.approval_policy : null;
  const sandbox =
    typeof doc.sandbox_mode === "string" ? doc.sandbox_mode : null;
  let autonomy: Autonomy | null = null;
  if (
    sandbox === "danger-full-access" &&
    (approval === "never" || approval === "on-failure")
  )
    autonomy = "FULL";
  else if (approval === "never" || approval === "on-failure")
    autonomy = "EDITS";
  else if (approval === "untrusted" || approval === "on-request")
    autonomy = "ASK";
  else if (sandbox === "read-only" || sandbox === "workspace-write")
    autonomy = "ASK";
  else if (sandbox === "danger-full-access") autonomy = "EDITS";
  return { servers: serversOf(doc.mcp_servers), autonomy };
}

function geminiApprovalMode(doc: Json): string | null {
  for (const holder of [doc, doc.general, doc.tools]) {
    if (isObject(holder) && typeof holder.defaultApprovalMode === "string")
      return holder.defaultApprovalMode;
    if (isObject(holder) && typeof holder.approvalMode === "string")
      return holder.approvalMode;
  }
  return null;
}

/** Gemini CLI `settings.json` (user `~/.gemini/settings.json` or repository `.gemini/settings.json`). */
export function parseGeminiSettings(text: string): ParsedConfig {
  const doc = parseJson(text);
  const mode = geminiApprovalMode(doc)?.toLowerCase() ?? null;
  const tools = isObject(doc.tools) ? doc.tools : {};
  const autoAccept = doc.autoAccept === true || tools.autoAccept === true;
  let autonomy: Autonomy | null = null;
  if (mode === "yolo") autonomy = "FULL";
  else if (mode === "auto_edit" || mode === "autoedit") autonomy = "EDITS";
  else if (mode === "default") autonomy = autoAccept ? "EDITS" : "ASK";
  else if (mode !== null) autonomy = "UNKNOWN";
  else if (autoAccept) autonomy = "EDITS";
  return { servers: serversOf(doc.mcpServers), autonomy };
}

/** GitHub Copilot CLI `~/.copilot/mcp-config.json`. */
export function parseCopilotMcp(text: string): ParsedConfig {
  const doc = parseJson(text);
  return { servers: serversOf(doc.mcpServers), autonomy: null };
}

/** GitHub Copilot CLI `~/.copilot/config.json`: only the allow-all switch matters. */
export function parseCopilotConfig(text: string): ParsedConfig {
  const doc = parseJson(text);
  const allowAll = doc.allow_all_tools === true || doc.allowAllTools === true;
  return { servers: [], autonomy: allowAll ? "FULL" : null };
}
