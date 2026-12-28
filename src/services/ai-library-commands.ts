/**
 * `vibe ai prompts | contexts | sessions | stats` (BOFF-25860).
 *
 * The prompt templates, contexts and sessions live in the running agent's
 * storage, which the agent opens and hydrates in onServerStart. The CLI is a
 * separate process that never runs onServerStart, so reading the plugin's
 * tables from here failed with "PromptDatabase accessed before onServerStart
 * hydrated storage". These commands now ask the agent through its API
 * (`/api/profiles/<profile>/ai/...`), the same path `vibe ai list` and
 * `vibe ai run` use, so they show exactly what the agent and the web app see.
 */

import type { Command } from "commander";
import { pickOutputMode, runMultimode } from "@vibecontrols/plugin-sdk";
import type { TargetFlags } from "@vibecontrols/plugin-sdk/agent-client";
import type { AIContextRecord, ContextType } from "../db/contexts.js";
import type { Prompt, PromptCategory } from "../db/prompts.js";
import type { AISessionRecord, SessionStatus } from "../db/sessions.js";
import {
  interactiveDetail,
  interactiveTable,
  type TableRow,
} from "../utils/interactive.js";
import { redactSecrets } from "../utils/redact.js";
import {
  agentBaseUrl,
  callAgent,
  type AgentAccess,
  type FetchFn,
} from "./ai-tools.js";

export interface AiLibraryCommandDeps {
  host: () => AgentAccess | null | undefined;
  fetchFn?: FetchFn;
  /** Writes normal output (default console.log). */
  out?: (line: string) => void;
  /** Writes errors (default console.error). */
  err?: (line: string) => void;
  /** Sets the process exit code on failure (default process.exitCode = 1). */
  fail?: () => void;
  /** Environment for the profile and API key lookup (tests). */
  env?: Record<string, string | undefined>;
}

export interface ListResult<T> {
  items: T[];
  total: number;
}

export interface AiStats {
  total: number;
  active: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalRequests: number;
  sessionsByAgentType: Record<string, number>;
}

export const CONTEXT_TYPES: readonly ContextType[] = [
  "git_repo",
  "api_call",
  "markdown_doc",
  "command",
  "plain_text",
  "file",
  "url",
];

export const SESSION_STATUSES: readonly SessionStatus[] = [
  "active",
  "idle",
  "processing",
  "error",
  "terminated",
];

export const PROMPT_CATEGORIES: readonly PromptCategory[] = [
  "GENERAL",
  "CODING",
  "DEBUGGING",
  "REVIEW",
  "DOCUMENTATION",
  "TESTING",
  "DEPLOYMENT",
  "CUSTOM",
];

/** A failure the user can act on; the message says what to do next. */
export class AgentReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentReadError";
  }
}

type OutputOptions = TargetFlags & { json?: boolean; plain?: boolean };

const AGENT_URL_HELP =
  "Agent to ask (default: the agent this CLI targets; `vibe list` shows the ports)";

function query(params: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") q.set(k, v);
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Parse `--limit`; refuse anything that is not a whole number from 1 to 1000. */
export function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new AgentReadError(
      `--limit must be a whole number from 1 to 1000 (got "${raw}").`,
    );
  }
  return n;
}

function pickOne<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  flag: string,
): T | undefined {
  if (raw === undefined) return undefined;
  const match = allowed.find((a) => a.toLowerCase() === raw.toLowerCase());
  if (!match) {
    throw new AgentReadError(
      `${flag} must be one of ${allowed.join(", ")} (got "${raw}").`,
    );
  }
  return match;
}

function isListResult(body: unknown): body is ListResult<unknown> {
  return (
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as { items?: unknown }).items)
  );
}

/**
 * GET `path` from the agent. Throws AgentReadError with a next step when the
 * agent cannot be reached, refuses the key, or does not know the route.
 */
export async function readFromAgent(
  deps: AiLibraryCommandDeps,
  path: string,
  flags: TargetFlags,
  notFound?: string,
): Promise<unknown> {
  const host = deps.host();
  const agentUrl = agentBaseUrl(host, flags);
  const res = await callAgent(host, path, {
    agentUrl,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  });
  if (res.ok) return res.body;
  if (res.status === 404 && notFound) throw new AgentReadError(notFound);
  if (res.status === 404) {
    throw new AgentReadError(
      `The agent at ${agentUrl} does not serve ${path.split("?")[0]}. Update the agent and the AI plugin (\`vibe update\`), then try again.`,
    );
  }
  if (res.status === 0) {
    throw new AgentReadError(
      `Agent not reachable at ${agentUrl} (${res.error}). Start it with \`vibe start\`, or pass --agent-url, then try again.`,
    );
  }
  throw new AgentReadError(`The agent at ${agentUrl} answered: ${res.error}`);
}

async function readList<T>(
  deps: AiLibraryCommandDeps,
  path: string,
  flags: TargetFlags,
): Promise<ListResult<T>> {
  const body = await readFromAgent(deps, path, flags);
  if (!isListResult(body)) {
    throw new AgentReadError(
      `The agent sent an unexpected answer for ${path.split("?")[0]}. Update the agent and the AI plugin (\`vibe update\`).`,
    );
  }
  const items = body.items as T[];
  const total =
    typeof (body as { total?: unknown }).total === "number"
      ? (body as { total: number }).total
      : items.length;
  return { items, total };
}

export async function fetchStats(
  deps: AiLibraryCommandDeps,
  flags: TargetFlags,
): Promise<AiStats> {
  const body = (await readFromAgent(deps, "/ai/stats/overview", flags)) as {
    totalSessions?: unknown;
    activeSessions?: unknown;
    totalInputTokens?: unknown;
    totalOutputTokens?: unknown;
    totalRequests?: unknown;
    sessionsByAgentType?: unknown;
  } | null;
  const num = (v: unknown): number => (typeof v === "number" ? v : 0);
  const byType =
    body?.sessionsByAgentType &&
    typeof body.sessionsByAgentType === "object" &&
    !Array.isArray(body.sessionsByAgentType)
      ? Object.fromEntries(
          Object.entries(body.sessionsByAgentType).map(([k, v]) => [k, num(v)]),
        )
      : {};
  return {
    total: num(body?.totalSessions),
    active: num(body?.activeSessions),
    totalInputTokens: num(body?.totalInputTokens),
    totalOutputTokens: num(body?.totalOutputTokens),
    totalRequests: num(body?.totalRequests),
    sessionsByAgentType: byType,
  };
}

function preview(text: string): string {
  const flat = text.replace(/\r?\n/g, " ").slice(0, 60).trim();
  return `${flat}${text.length > 60 ? "..." : ""}`;
}

function promptDetail(prompt: Prompt): string {
  return [
    `\x1b[1m${prompt.name}\x1b[0m`,
    "",
    `  ID:        ${prompt.id}`,
    `  Shared:    ${prompt.isShared ? "yes" : "no"}`,
    `  Category:  ${prompt.category ?? "-"}`,
    `  Tags:      ${prompt.tags.length > 0 ? prompt.tags.join(", ") : "-"}`,
    `  Variables: ${prompt.variables.length > 0 ? prompt.variables.map((v) => `{{${v}}}`).join(", ") : "-"}`,
    `  Uses:      ${prompt.usageCount}`,
    "",
    prompt.content,
  ].join("\n");
}

function contextDetail(ctx: AIContextRecord): string {
  return [
    `\x1b[1m${ctx.name}\x1b[0m \x1b[90m(${ctx.type})\x1b[0m`,
    "",
    `  ID:    ${ctx.id}`,
    `  Type:  ${ctx.type}`,
    `  Tags:  ${ctx.tags.length > 0 ? ctx.tags.join(", ") : "-"}`,
    "",
    ctx.content,
  ].join("\n");
}

function promptLines(prompts: Prompt[]): string[] {
  const lines: string[] = [];
  for (const prompt of prompts) {
    const shared = prompt.isShared ? " \x1b[36m[shared]\x1b[0m" : "";
    const tags =
      prompt.tags.length > 0
        ? ` \x1b[33m[${prompt.tags.join(", ")}]\x1b[0m`
        : "";
    const uses =
      prompt.usageCount > 0
        ? ` \x1b[90m(${prompt.usageCount} uses)\x1b[0m`
        : "";
    lines.push(`  \x1b[1m${prompt.name}\x1b[0m${shared}${tags}${uses}`);
    lines.push(`    ${preview(prompt.content)}`);
    lines.push(`    \x1b[90mID: ${prompt.id}\x1b[0m`, "");
  }
  return lines;
}

export function registerAiLibraryCommands(
  aiCmd: Command,
  deps: AiLibraryCommandDeps,
): void {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const fail =
    deps.fail ??
    (() => {
      process.exitCode = 1;
    });

  /** Run one command; a readable failure becomes an error line and exit 1. */
  const guarded = async (
    options: OutputOptions,
    run: () => Promise<void>,
  ): Promise<void> => {
    try {
      await run();
    } catch (e) {
      if (!(e instanceof AgentReadError)) throw e;
      if (options.json) {
        out(JSON.stringify({ error: e.message }, null, 2));
      } else {
        err(`\x1b[31mError:\x1b[0m ${e.message}`);
      }
      fail();
    }
  };

  // ── vibe ai prompts ───────────────────────────────────────────────
  const promptsCmd = aiCmd
    .command("prompts")
    .description("Prompt templates stored on this agent");

  promptsCmd
    .command("list")
    .description("List prompt templates")
    .option("--shared", "Show only shared prompts")
    .option(
      "--category <cat>",
      `Filter by category (${PROMPT_CATEGORIES.join(", ")})`,
    )
    .option("--limit <n>", "Max results", "20")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(
      async (
        options: OutputOptions & {
          shared?: boolean;
          category?: string;
          limit: string;
        },
      ) =>
        guarded(options, async () => {
          const category = pickOne(
            options.category,
            PROMPT_CATEGORIES,
            "--category",
          );
          const limit = parseLimit(options.limit, 20);
          await runMultimode<ListResult<Prompt>>({
            mode: pickOutputMode(options),
            fetchData: () =>
              readList<Prompt>(
                deps,
                `/ai/prompts${query({
                  category,
                  isShared: options.shared ? "true" : undefined,
                  limit: String(limit),
                })}`,
                options,
              ),
            plain: (result) => {
              if (result.items.length === 0) {
                out("\n  No prompts stored on this agent.\n");
                return;
              }
              out(`\n  \x1b[1m── Prompts (${result.total}) ──\x1b[0m\n`);
              for (const line of promptLines(result.items)) out(line);
            },
            interactive: async (result) => {
              if (result.items.length === 0) {
                out("\n  No prompts found.\n");
                return;
              }
              const rows: TableRow[] = result.items.map((prompt) => ({
                id: prompt.id,
                label: prompt.name,
                hint: [
                  prompt.isShared ? "shared" : null,
                  prompt.category ?? null,
                  prompt.usageCount > 0 ? `${prompt.usageCount} uses` : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
                detail: promptDetail(prompt),
              }));
              await interactiveTable({
                title: `vibe ai prompts list — ${result.total} prompt(s)`,
                rows,
                footer: "↑/↓ navigate · q to quit",
              });
            },
            json: (result) => redactSecrets(result),
          });
        }),
    );

  promptsCmd
    .command("search")
    .description("Search prompt templates")
    .argument("<query>", "Search query")
    .option("--limit <n>", "Max results", "10")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (q: string, options: OutputOptions & { limit: string }) =>
      guarded(options, async () => {
        const limit = parseLimit(options.limit, 10);
        await runMultimode<ListResult<Prompt>>({
          mode: pickOutputMode(options),
          fetchData: () =>
            readList<Prompt>(
              deps,
              `/ai/prompts/search${query({ q, limit: String(limit) })}`,
              options,
            ),
          plain: (result) => {
            if (result.items.length === 0) {
              out(`\n  No prompts matching "${q}".\n`);
              return;
            }
            out(
              `\n  \x1b[1m── Search: "${q}" (${result.items.length} results) ──\x1b[0m\n`,
            );
            for (const line of promptLines(result.items)) out(line);
          },
          interactive: async (result) => {
            if (result.items.length === 0) {
              out(`\n  No prompts matching "${q}".\n`);
              return;
            }
            await interactiveTable({
              title: `vibe ai prompts search "${q}" — ${result.items.length} match(es)`,
              rows: result.items.map((prompt) => ({
                id: prompt.id,
                label: prompt.name,
                hint: `${prompt.usageCount} uses`,
                detail: promptDetail(prompt),
              })),
              footer: "↑/↓ navigate · q to quit",
            });
          },
          json: (result) => redactSecrets({ query: q, results: result.items }),
        });
      }),
    );

  promptsCmd
    .command("show")
    .description("Show a prompt template by ID")
    .argument("<id>", "Prompt ID (see `vibe ai prompts list`)")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (id: string, options: OutputOptions) =>
      guarded(options, async () => {
        await runMultimode<Prompt>({
          mode: pickOutputMode(options),
          fetchData: async () =>
            (await readFromAgent(
              deps,
              `/ai/prompts/${encodeURIComponent(id)}`,
              options,
              `Prompt not found: ${id}. Run \`vibe ai prompts list\` to see the IDs.`,
            )) as Prompt,
          plain: (prompt) => {
            out(`\n  \x1b[1m${prompt.name}\x1b[0m`);
            if (prompt.tags.length > 0)
              out(`  Tags: ${prompt.tags.join(", ")}`);
            if (prompt.variables.length > 0)
              out(
                `  Variables: ${prompt.variables.map((v) => `{{${v}}}`).join(", ")}`,
              );
            out(
              `  Shared: ${prompt.isShared ? "yes" : "no"} | Uses: ${prompt.usageCount}`,
            );
            out(`\n${prompt.content}\n`);
          },
          interactive: async (prompt) => {
            await interactiveDetail({
              title: `vibe ai prompts show — ${prompt.name}`,
              body: promptDetail(prompt),
            });
          },
          json: (prompt) => redactSecrets(prompt),
        });
      }),
    );

  // ── vibe ai contexts ──────────────────────────────────────────────
  const contextsCmd = aiCmd
    .command("contexts")
    .description("Reusable context pieces stored on this agent");

  contextsCmd
    .command("list")
    .description("List contexts")
    .option("--type <type>", `Filter by type (${CONTEXT_TYPES.join(", ")})`)
    .option("--search <text>", "Only contexts whose name or content matches")
    .option("--limit <n>", "Max results", "20")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(
      async (
        options: OutputOptions & {
          type?: string;
          search?: string;
          limit: string;
        },
      ) =>
        guarded(options, async () => {
          const type = pickOne(options.type, CONTEXT_TYPES, "--type");
          const limit = parseLimit(options.limit, 20);
          await runMultimode<ListResult<AIContextRecord>>({
            mode: pickOutputMode(options),
            fetchData: () =>
              readList<AIContextRecord>(
                deps,
                `/ai/contexts${query({
                  type,
                  search: options.search,
                  limit: String(limit),
                })}`,
                options,
              ),
            plain: (result) => {
              if (result.items.length === 0) {
                out("\n  No contexts stored on this agent.\n");
                return;
              }
              out(`\n  \x1b[1m── Contexts (${result.total}) ──\x1b[0m\n`);
              for (const ctx of result.items) {
                const tags =
                  ctx.tags.length > 0
                    ? ` \x1b[33m[${ctx.tags.join(", ")}]\x1b[0m`
                    : "";
                out(
                  `  \x1b[1m${ctx.name}\x1b[0m \x1b[90m(${ctx.type})\x1b[0m${tags}`,
                );
                out(`    ${preview(ctx.content)}`);
                out(`    \x1b[90mID: ${ctx.id}\x1b[0m`);
                out("");
              }
            },
            interactive: async (result) => {
              if (result.items.length === 0) {
                out("\n  No contexts found.\n");
                return;
              }
              await interactiveTable({
                title: `vibe ai contexts list — ${result.total} context(s)`,
                rows: result.items.map((ctx) => ({
                  id: ctx.id,
                  label: ctx.name,
                  hint: ctx.type,
                  detail: contextDetail(ctx),
                })),
                footer: "↑/↓ navigate · q to quit",
              });
            },
            json: (result) => redactSecrets(result),
          });
        }),
    );

  contextsCmd
    .command("show")
    .description("Show a context by ID")
    .argument("<id>", "Context ID (see `vibe ai contexts list`)")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (id: string, options: OutputOptions) =>
      guarded(options, async () => {
        await runMultimode<AIContextRecord>({
          mode: pickOutputMode(options),
          fetchData: async () =>
            (await readFromAgent(
              deps,
              `/ai/contexts/${encodeURIComponent(id)}`,
              options,
              `Context not found: ${id}. Run \`vibe ai contexts list\` to see the IDs.`,
            )) as AIContextRecord,
          plain: (ctx) => {
            out(`\n  \x1b[1m${ctx.name}\x1b[0m \x1b[90m(${ctx.type})\x1b[0m`);
            if (ctx.tags.length > 0) out(`  Tags: ${ctx.tags.join(", ")}`);
            out(`\n${ctx.content}\n`);
          },
          interactive: async (ctx) => {
            await interactiveDetail({
              title: `vibe ai contexts show — ${ctx.name}`,
              body: contextDetail(ctx),
            });
          },
          json: (ctx) => redactSecrets(ctx),
        });
      }),
    );

  // ── vibe ai sessions ──────────────────────────────────────────────
  const sessionsCmd = aiCmd
    .command("sessions")
    .description("AI sessions of this agent");

  sessionsCmd
    .command("list")
    .description("List AI sessions")
    .option(
      "--status <status>",
      `Filter by status (${SESSION_STATUSES.join(", ")})`,
    )
    .option("--limit <n>", "Max results", "50")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(
      async (options: OutputOptions & { status?: string; limit: string }) =>
        guarded(options, async () => {
          const status = pickOne(options.status, SESSION_STATUSES, "--status");
          const limit = parseLimit(options.limit, 50);
          await runMultimode<ListResult<AISessionRecord>>({
            mode: pickOutputMode(options),
            fetchData: () =>
              readList<AISessionRecord>(
                deps,
                `/ai/sessions${query({ status, limit: String(limit) })}`,
                options,
              ),
            plain: (result) => {
              if (result.items.length === 0) {
                out("\n  No sessions found.\n");
                return;
              }
              out(`\n  \x1b[1m── AI Sessions (${result.total}) ──\x1b[0m\n`);
              for (const session of result.items) {
                const statusColor =
                  session.status === "active"
                    ? "\x1b[32m"
                    : session.status === "error"
                      ? "\x1b[31m"
                      : "\x1b[33m";
                out(
                  `  \x1b[1m${session.name}\x1b[0m ${statusColor}[${session.status}]\x1b[0m \x1b[90m(${session.agentType})\x1b[0m`,
                );
                out(`    ID: ${session.id} | Created: ${session.createdAt}`);
                out("");
              }
            },
            interactive: async (result) => {
              if (result.items.length === 0) {
                out("\n  No sessions found.\n");
                return;
              }
              await interactiveTable({
                title: `vibe ai sessions list — ${result.total} session(s)`,
                rows: result.items.map((session) => ({
                  id: session.id,
                  label: session.name,
                  hint: `${session.status} · ${session.agentType}`,
                  detail: [
                    `\x1b[1m${session.name}\x1b[0m`,
                    "",
                    `  ID:        ${session.id}`,
                    `  Status:    ${session.status}`,
                    `  Agent:     ${session.agentType}`,
                    `  Created:   ${session.createdAt}`,
                  ].join("\n"),
                })),
                footer: "↑/↓ navigate · q to quit",
              });
            },
            json: (result) => redactSecrets(result),
          });
        }),
    );

  // ── vibe ai stats ─────────────────────────────────────────────────
  aiCmd
    .command("stats")
    .description("Show AI usage statistics of this agent")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option("--agent-url <url>", AGENT_URL_HELP)
    .action(async (options: OutputOptions) =>
      guarded(options, async () => {
        const lines = (stats: AiStats): string[] => [
          `  Sessions:      ${stats.total}`,
          `  Active:        ${stats.active}`,
          `  Requests:      ${stats.totalRequests.toLocaleString()}`,
          `  Input tokens:  ${stats.totalInputTokens.toLocaleString()}`,
          `  Output tokens: ${stats.totalOutputTokens.toLocaleString()}`,
          ...Object.entries(stats.sessionsByAgentType).map(
            ([type, count]) => `    ${type}: ${count}`,
          ),
        ];
        await runMultimode<AiStats>({
          mode: pickOutputMode(options),
          fetchData: () => fetchStats(deps, options),
          plain: (stats) => {
            out("\n  \x1b[1m── AI Usage Stats ──\x1b[0m\n");
            for (const line of lines(stats)) out(line);
            out("");
          },
          interactive: async (stats) => {
            await interactiveDetail({
              title: "vibe ai stats — AI Usage Statistics",
              body: ["\x1b[1mAI Usage Stats\x1b[0m", "", ...lines(stats)].join(
                "\n",
              ),
            });
          },
          json: (stats) => redactSecrets(stats),
        });
      }),
    );
}
