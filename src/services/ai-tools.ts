/**
 * AI tool listing for `vibe ai list|check|install` and `GET /ai/tools`
 * (BOFF-33913).
 *
 * The list used to be a fixed table of five tools with stale install
 * commands, so providers that were installed as plugins (aider, amp, crush,
 * goose, pi, plandex, ...) never showed up. Now the rows come from the AI
 * providers the agent has registered, with their live install/readiness
 * state. The catalog below only adds what a provider plugin cannot report
 * itself (project config files, aliases) and covers providers whose plugin
 * is not installed yet, so the user can see what is available.
 */

import { join } from "node:path";
import type { HostServices } from "@vibecontrols/plugin-sdk";
import {
  agentApiUrl,
  resolveAgentBaseUrl,
  resolveApiKey,
  resolveProfile,
  type TargetFlags,
} from "@vibecontrols/plugin-sdk/agent-client";

export type ToolProviderMode = "sdk" | "cli";

export interface AiToolInfo {
  /** Provider plugin name (the `agentType` used for sessions). */
  name: string;
  /** Older names accepted on input, e.g. `claude-code`. */
  aliases: string[];
  displayName: string;
  description: string;
  /** Provider plugin package. */
  packageName: string;
  /** Vendor CLI binary, or null for SDK-only providers. */
  detectCommand: string | null;
  /** Project files the tool reads, first one is created by `vibe ai init`. */
  configFiles: string[];
  /** How to install the vendor CLI by hand. */
  installHint: string;
}

export const AI_TOOL_CATALOG: readonly AiToolInfo[] = [
  {
    name: "claude",
    aliases: ["claude-code"],
    displayName: "Claude Code",
    description: "Anthropic's AI coding agent",
    packageName: "@vibecontrols/vibe-plugin-ai-claude",
    detectCommand: "claude",
    configFiles: ["CLAUDE.md", ".claude/settings.json"],
    installHint: "npm install -g @anthropic-ai/claude-code",
  },
  {
    name: "codex",
    aliases: ["codex-cli"],
    displayName: "OpenAI Codex CLI",
    description: "OpenAI's Codex CLI agent",
    packageName: "@vibecontrols/vibe-plugin-ai-codex",
    detectCommand: "codex",
    configFiles: ["AGENTS.md"],
    installHint: "npm install -g @openai/codex",
  },
  {
    name: "gemini",
    aliases: ["gemini-cli"],
    displayName: "Google Gemini CLI",
    description: "Google's Gemini CLI agent (needs Node.js 20 or newer)",
    packageName: "@vibecontrols/vibe-plugin-ai-gemini",
    detectCommand: "gemini",
    configFiles: ["GEMINI.md", ".gemini/settings.json"],
    installHint:
      "npm install -g @google/gemini-cli (needs Node.js 20 or newer)",
  },
  {
    name: "opencode",
    aliases: [],
    displayName: "OpenCode",
    description: "Open-source AI coding agent",
    packageName: "@vibecontrols/vibe-plugin-ai-opencode",
    detectCommand: "opencode",
    configFiles: ["AGENTS.md", "opencode.json"],
    installHint:
      "npm install -g opencode-ai@1 (OpenCode 2 is not supported yet)",
  },
  {
    name: "copilot",
    aliases: ["github-copilot", "copilot-cli"],
    displayName: "GitHub Copilot CLI",
    description: "GitHub Copilot's coding agent in the terminal",
    packageName: "@vibecontrols/vibe-plugin-ai-copilot",
    detectCommand: "copilot",
    configFiles: [".github/copilot-instructions.md"],
    installHint: "npm install -g @github/copilot (needs Node.js 22 or newer)",
  },
  {
    name: "crush",
    aliases: [],
    displayName: "Crush",
    description: "Charm's terminal AI coding agent",
    packageName: "@vibecontrols/vibe-plugin-ai-crush",
    detectCommand: "crush",
    configFiles: ["CRUSH.md", ".crush.json"],
    installHint: "npm install -g @charmland/crush",
  },
  {
    name: "goose",
    aliases: [],
    displayName: "Goose",
    description: "Block's open-source AI agent",
    packageName: "@vibecontrols/vibe-plugin-ai-goose",
    detectCommand: "goose",
    configFiles: [".goosehints"],
    installHint:
      "download goose for your system from https://github.com/block/goose/releases/latest",
  },
  {
    name: "aider",
    aliases: ["aider-chat"],
    displayName: "Aider",
    description: "AI pair programming in the terminal",
    packageName: "@vibecontrols/vibe-plugin-ai-aider",
    detectCommand: "aider",
    configFiles: [".aider.conf.yml"],
    installHint:
      "pipx install aider-chat (or: uv tool install --python 3.12 aider-chat)",
  },
  {
    name: "amp",
    aliases: ["ampcode"],
    displayName: "Amp",
    description: "Sourcegraph's AI coding agent",
    packageName: "@vibecontrols/vibe-plugin-ai-amp",
    detectCommand: "amp",
    configFiles: ["AGENTS.md"],
    installHint:
      "bun add -g --trust @ampcode/cli (or: npm install -g @ampcode/cli)",
  },
  {
    name: "pi",
    aliases: ["pi-coding-agent"],
    displayName: "Pi",
    description: "Minimal terminal coding agent (needs Node.js 22.19 or newer)",
    packageName: "@vibecontrols/vibe-plugin-ai-pi",
    detectCommand: "pi",
    configFiles: ["AGENTS.md"],
    installHint: "npm install -g @earendil-works/pi-coding-agent",
  },
  {
    name: "plandex",
    aliases: [],
    displayName: "Plandex",
    description: "AI agent for large, multi-step coding tasks (Linux, macOS)",
    packageName: "@vibecontrols/vibe-plugin-ai-plandex",
    detectCommand: "plandex",
    configFiles: [],
    installHint:
      "download the CLI from https://github.com/plandex-ai/plandex/releases",
  },
  {
    name: "openai-compat",
    aliases: ["openai-compatible"],
    displayName: "OpenAI Compatible",
    description: "Any OpenAI-compatible API endpoint (SDK only)",
    packageName: "@vibecontrols/vibe-plugin-ai-openai-compat",
    detectCommand: null,
    configFiles: [],
    installHint: "set OPENAI_COMPAT_API_KEY and OPENAI_COMPAT_BASE_URL",
  },
];

export function findCatalogTool(name: string): AiToolInfo | undefined {
  const wanted = name.trim().toLowerCase();
  return AI_TOOL_CATALOG.find(
    (tool) => tool.name === wanted || tool.aliases.includes(wanted),
  );
}

/** Provider entry as returned by `GET /api/ai/providers`. */
export interface ProviderListEntry {
  pluginName: string;
  displayName?: string;
  isDefault?: boolean;
  supportedModes?: ToolProviderMode[];
  installed?: boolean;
  ready?: boolean;
  version?: string;
  statusMessage?: string;
  nextStep?: string;
  prereqApiPrefix?: string;
}

export interface AiToolRow {
  name: string;
  displayName: string;
  description: string;
  packageName: string | null;
  /** Whether the provider plugin is loaded in the agent. */
  pluginInstalled: boolean;
  /** Whether the vendor CLI (or SDK) is present. */
  installed: boolean;
  /** Whether a session can start now. Null when the agent was not asked. */
  ready: boolean | null;
  isDefault: boolean;
  modes: ToolProviderMode[];
  version: string;
  statusMessage: string | null;
  nextStep: string | null;
  installCommand: string | null;
  configFiles: string[];
  foundConfigs: string[];
}

export type DetectFn = (command: string) => {
  installed: boolean;
  version: string;
};

/** Run `<command> --version`; resolves through PATH like a shell would. */
export const detectCommand: DetectFn = (command) => {
  try {
    const bin = Bun.which(command, { PATH: process.env.PATH }) ?? command;
    const proc = Bun.spawnSync([bin, "--version"], {
      timeout: 5000,
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode === 0) {
      return {
        installed: true,
        version: proc.stdout.toString().trim().split("\n")[0] ?? "",
      };
    }
  } catch {
    // Not on PATH.
  }
  return { installed: false, version: "" };
};

export function findConfigFiles(
  configFiles: string[],
  directory: string,
): string[] {
  return configFiles.filter((f) => {
    try {
      return Bun.file(join(directory, f)).size > 0;
    } catch {
      return false;
    }
  });
}

/**
 * PATH lookup only, without running the tool: used for tools whose provider
 * plugin is not installed, so listing them costs no process spawns.
 */
export const whichCommand: DetectFn = (command) => ({
  installed: Boolean(Bun.which(command, { PATH: process.env.PATH })),
  version: "",
});

/**
 * Build the tool rows.
 *
 * `providers` is the agent's provider list; when it is null (the agent
 * could not be asked) every catalog tool is detected locally instead.
 * Registered providers come first, in the agent's order, followed by catalog
 * tools whose plugin is not installed.
 */
export function buildToolRows(
  providers: ProviderListEntry[] | null,
  cwd: string,
  detect: DetectFn = whichCommand,
): AiToolRow[] {
  const rows: AiToolRow[] = [];
  const seen = new Set<string>();

  for (const p of providers ?? []) {
    const info = findCatalogTool(p.pluginName);
    seen.add(info?.name ?? p.pluginName);
    const configFiles = info?.configFiles ?? [];
    const installed = p.installed ?? false;
    rows.push({
      name: p.pluginName,
      displayName: p.displayName ?? info?.displayName ?? p.pluginName,
      description: info?.description ?? "",
      packageName: info?.packageName ?? null,
      pluginInstalled: true,
      installed,
      ready: p.ready ?? null,
      isDefault: Boolean(p.isDefault),
      modes: p.supportedModes ?? [],
      version: p.version ?? "",
      statusMessage: p.statusMessage ?? null,
      nextStep:
        p.nextStep ?? (installed ? null : `vibe ai install ${p.pluginName}`),
      installCommand: info?.installHint ?? null,
      configFiles,
      foundConfigs: findConfigFiles(configFiles, cwd),
    });
  }

  for (const info of AI_TOOL_CATALOG) {
    if (seen.has(info.name)) continue;
    const local = info.detectCommand
      ? detect(info.detectCommand)
      : { installed: false, version: "" };
    rows.push({
      name: info.name,
      displayName: info.displayName,
      description: info.description,
      packageName: info.packageName,
      pluginInstalled: false,
      installed: local.installed,
      ready: null,
      isDefault: false,
      modes: info.detectCommand ? ["cli"] : ["sdk"],
      version: local.version,
      statusMessage:
        providers === null
          ? null
          : "The provider plugin is not installed in this agent.",
      nextStep: `vibe plugin install ${info.packageName}`,
      installCommand: info.installHint,
      configFiles: info.configFiles,
      foundConfigs: findConfigFiles(info.configFiles, cwd),
    });
  }
  return rows;
}

function stateLabel(row: AiToolRow): string {
  if (!row.pluginInstalled) {
    return row.installed
      ? `CLI found${row.version ? ` (${row.version})` : ""}, plugin not installed`
      : "plugin not installed";
  }
  if (row.ready === true)
    return `ready${row.version ? ` (${row.version})` : ""}`;
  if (row.installed)
    return `installed${row.version ? ` (${row.version})` : ""}, not ready`;
  return "not installed";
}

/** Plain text listing without colour codes (safe for pipes and `--plain`). */
export function formatToolRowsPlain(
  rows: AiToolRow[],
  source: { agentUrl: string; reachable: boolean; error?: string },
): string {
  const lines: string[] = [];
  lines.push("AI tools");
  if (!source.reachable) {
    lines.push(
      `Agent not reachable at ${source.agentUrl}${source.error ? ` (${source.error})` : ""}; showing tools found on this machine only. Start it with \`vibe start\` to see the installed provider plugins.`,
    );
  }
  lines.push("");
  for (const row of rows) {
    const mark =
      row.ready === true || (!row.pluginInstalled && row.installed)
        ? "[ok]"
        : row.installed
          ? "[!!]"
          : "[--]";
    const modes = row.modes.length ? ` [${row.modes.join(", ")}]` : "";
    const def = row.isDefault ? " (default)" : "";
    lines.push(
      `${mark} ${row.displayName} (${row.name})${def}${modes}: ${stateLabel(row)}`,
    );
    if (row.description) lines.push(`     ${row.description}`);
    if (row.statusMessage) lines.push(`     ${row.statusMessage}`);
    if (row.ready !== true && row.nextStep)
      lines.push(`     Next: ${row.nextStep}`);
    if (!row.installed && row.installCommand)
      lines.push(`     Manual install: ${row.installCommand}`);
    if (row.configFiles.length > 0) {
      lines.push(
        `     Config: ${row.foundConfigs.length > 0 ? row.foundConfigs.join(", ") : "(none found)"}`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * The two host services the plugin SDK's agent client reads. `vibe ai run`
 * and `vibe ai sdk` (BOFF-33909) use the same pair, so every `vibe ai`
 * subcommand reaches the same agent with the same key.
 */
export type AgentAccess = Pick<HostServices, "getAgentBaseUrl" | "getConfig">;

export type FetchFn = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

/**
 * The agent the commands talk to: `--agent-url`, then AGENT_BASE_URL,
 * AGENT_URL or VIBE_AGENT_URL, then the agent the host CLI targets, then
 * http://localhost:3005 (the plugin SDK's resolveAgentBaseUrl).
 */
export function agentBaseUrl(
  host: AgentAccess | null | undefined,
  flags: TargetFlags = {},
): string {
  return resolveAgentBaseUrl(flags, host ?? undefined);
}

/**
 * Call the agent's API with its key, on the profile the commands act on.
 * `path` is the API path below the profile, e.g. `/ai/providers`: it is
 * sent as `<agent>/api/profiles/<profile>/ai/providers`, the same routing
 * `vibe ai run` uses (the agent would send a bare `/api/...` path to the
 * `default` profile). The profile comes from VIBECONTROLS_PROFILE, else
 * `default` (the plugin SDK's resolveProfile). Returns `{ ok: false, error }`
 * with a readable reason instead of throwing.
 */
export async function callAgent(
  host: AgentAccess | null | undefined,
  path: string,
  options: {
    method?: "GET" | "POST";
    body?: unknown;
    fetchFn?: FetchFn;
    agentUrl?: string;
    /** Environment to read VIBECONTROLS_PROFILE from (tests). */
    env?: Record<string, string | undefined>;
  } = {},
): Promise<
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; error: string }
> {
  const base = agentBaseUrl(host, { agentUrl: options.agentUrl });
  const fetchFn: FetchFn =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  const headers: Record<string, string> = {};
  let url: string;
  try {
    // resolveProfile refuses an invalid VIBECONTROLS_PROFILE name.
    const profile = resolveProfile(options.env ?? process.env);
    url = agentApiUrl({ baseUrl: base, profile, headers: {} }, path);
    // The key of the agent at this URL (environment, then the host CLI);
    // never the local key for a remote agent.
    const key = await resolveApiKey(host ?? undefined, base, options.env);
    if (key) headers["x-agent-api-key"] = key;
  } catch (err) {
    // resolveApiKey refuses to send an environment key to a remote agent.
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const res = await fetchFn(url, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const reason =
        res.status === 401 || res.status === 403
          ? "the agent refused the API key; run `vibe key show` to check it"
          : text.slice(0, 300) || `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: reason };
    }
    return { ok: true, status: res.status, body: await res.json() };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function providersFromBody(body: unknown): ProviderListEntry[] {
  const list = Array.isArray(body)
    ? body
    : Array.isArray((body as { providers?: unknown[] } | null)?.providers)
      ? (body as { providers: unknown[] }).providers
      : [];
  return list.filter(
    (p): p is ProviderListEntry =>
      typeof p === "object" &&
      p !== null &&
      typeof (p as { pluginName?: unknown }).pluginName === "string",
  );
}
