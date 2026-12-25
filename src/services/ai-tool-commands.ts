/**
 * `vibe ai list | check | install | init` (BOFF-33913).
 *
 * The rows come from the running agent's registered AI providers, so every
 * installed provider plugin is listed with its real state. When the agent
 * cannot be reached the commands fall back to detecting the known vendor
 * CLIs on this machine and say so.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import {
  maybePrintJson,
  pickOutputMode,
  runMultimode,
} from "@vibecontrols/plugin-sdk";
import type { TargetFlags } from "@vibecontrols/plugin-sdk/agent-client";
import { interactiveTable, type TableRow } from "../utils/interactive.js";
import {
  AI_TOOL_CATALOG,
  agentBaseUrl,
  buildToolRows,
  callAgent,
  detectCommand,
  findCatalogTool,
  formatToolRowsPlain,
  providersFromBody,
  type AgentAccess,
  type AiToolInfo,
  type AiToolRow,
  type DetectFn,
  type FetchFn,
} from "./ai-tools.js";

export interface ToolListing {
  agentUrl: string;
  reachable: boolean;
  error?: string;
  rows: AiToolRow[];
}

export interface AiToolCommandDeps {
  host: () => AgentAccess | null | undefined;
  fetchFn?: FetchFn;
  detect?: DetectFn;
  /** Writes normal output (default console.log). */
  out?: (line: string) => void;
  /** Writes errors (default console.error). */
  err?: (line: string) => void;
  /** Sets the process exit code on failure (default process.exitCode = 1). */
  fail?: () => void;
}

export async function collectToolListing(
  deps: AiToolCommandDeps,
  cwd: string,
  flags: TargetFlags = {},
): Promise<ToolListing> {
  const host = deps.host();
  const agentUrl = agentBaseUrl(host, flags);
  const res = await callAgent(host, "/api/ai/providers?refresh=1", {
    agentUrl,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });
  if (!res.ok) {
    return {
      agentUrl,
      reachable: false,
      error: res.error,
      // The agent is not there to ask: run each known CLI's --version.
      rows: buildToolRows(null, cwd, deps.detect ?? detectCommand),
    };
  }
  return {
    agentUrl,
    reachable: true,
    rows: buildToolRows(providersFromBody(res.body), cwd, deps.detect),
  };
}

function rowJson(row: AiToolRow) {
  return {
    name: row.name,
    displayName: row.displayName,
    description: row.description,
    packageName: row.packageName,
    pluginInstalled: row.pluginInstalled,
    installed: row.installed,
    ready: row.ready,
    isDefault: row.isDefault,
    modes: row.modes,
    version: row.version,
    statusMessage: row.statusMessage,
    nextStep: row.nextStep,
    installCommand: row.installCommand,
    configFiles: row.configFiles,
    foundConfigs: row.foundConfigs,
  };
}

function rowDetail(row: AiToolRow): string {
  return [
    row.displayName,
    "",
    `  Provider:  ${row.name}${row.isDefault ? " (default)" : ""}`,
    `  Plugin:    ${row.pluginInstalled ? "installed" : `not installed (${row.packageName ?? "-"})`}`,
    `  Modes:     ${row.modes.join(", ") || "-"}`,
    `  Status:    ${row.ready === true ? "ready" : row.installed ? "installed, not ready" : "not installed"}`,
    `  Version:   ${row.version || "-"}`,
    `  Message:   ${row.statusMessage ?? "-"}`,
    `  Next step: ${row.ready === true ? "-" : (row.nextStep ?? "-")}`,
    `  Install:   ${row.installCommand ?? "-"}`,
    `  Configs:   ${row.configFiles.join(", ") || "-"}`,
    `  Found:     ${row.foundConfigs.length > 0 ? row.foundConfigs.join(", ") : "(none)"}`,
    "",
    `  ${row.description}`,
  ].join("\n");
}

function rowHint(row: AiToolRow): string {
  if (!row.pluginInstalled) return "plugin not installed";
  if (row.ready === true) return `ready${row.version ? ` ${row.version}` : ""}`;
  return row.installed ? "installed, not ready" : "not installed";
}

export function starterConfig(tool: AiToolInfo): string {
  switch (tool.name) {
    case "claude":
      return `# CLAUDE.md\n\nThis file provides guidance to Claude Code when working with this project.\n\n## Project Overview\n\n<!-- Describe your project here -->\n\n## Build & Development Commands\n\n\`\`\`bash\nbun run dev\nbun run build\nbun run test\n\`\`\`\n`;
    case "copilot":
      return `# Copilot Instructions\n\n## Project Context\n\n<!-- Describe your project for GitHub Copilot -->\n`;
    case "goose":
      return `This project: describe it here so Goose knows the build, test and style rules.\n`;
    case "aider":
      return `# Aider configuration, see https://aider.chat/docs/config/aider_conf.html\n# model: sonnet\nauto-commits: false\n`;
    default: {
      const file = tool.configFiles[0] ?? "";
      if (file.endsWith(".json")) return "{}\n";
      return `# ${file.replace(/\.md$/, "")}\n\nInstructions for AI agents working on this project.\n\n## Project Overview\n\n<!-- Describe your project here -->\n`;
    }
  }
}

function knownNames(): string {
  return AI_TOOL_CATALOG.map((t) => t.name).join(", ");
}

export function registerAiToolCommands(
  aiCmd: Command,
  deps: AiToolCommandDeps,
): void {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const fail =
    deps.fail ??
    (() => {
      process.exitCode = 1;
    });

  // ── vibe ai list ──────────────────────────────────────────────────
  aiCmd
    .command("list")
    .description(
      "List the AI providers of this agent and the tools you can add, with their status",
    )
    .option("--cwd <dir>", "Project directory to check configs", process.cwd())
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(
      "--agent-url <url>",
      "Agent to ask (default: the agent this CLI targets; `vibe list` shows the ports)",
    )
    .action(
      async (
        options: TargetFlags & { cwd: string; json?: boolean; plain?: boolean },
      ) => {
        await runMultimode<ToolListing>({
          mode: pickOutputMode(options),
          fetchData: () =>
            collectToolListing(deps, options.cwd, {
              agentUrl: options.agentUrl,
            }),
          plain: (listing) => out(formatToolRowsPlain(listing.rows, listing)),
          interactive: async (listing) => {
            const rows: TableRow[] = listing.rows.map((row) => ({
              id: row.name,
              label: row.displayName,
              hint: rowHint(row),
              detail: rowDetail(row),
            }));
            await interactiveTable({
              title: listing.reachable
                ? `vibe ai list: ${listing.rows.filter((r) => r.pluginInstalled).length} provider(s) in this agent`
                : `vibe ai list: agent not reachable at ${listing.agentUrl}, local detection only`,
              rows,
              footer: "↑/↓ navigate · q to quit",
            });
          },
          json: (listing) => ({
            agentUrl: listing.agentUrl,
            agentReachable: listing.reachable,
            ...(listing.error ? { agentError: listing.error } : {}),
            tools: listing.rows.map(rowJson),
          }),
        });
      },
    );

  // ── vibe ai check ─────────────────────────────────────────────────
  aiCmd
    .command("check")
    .description("Check which AI providers are ready to use")
    .option("--json", "Emit JSON")
    .option("--plain", "Force plain text output")
    .option(
      "--agent-url <url>",
      "Agent to ask (default: the agent this CLI targets; `vibe list` shows the ports)",
    )
    .action(
      async (options: TargetFlags & { json?: boolean; plain?: boolean }) => {
        const listing = await collectToolListing(deps, process.cwd(), {
          agentUrl: options.agentUrl,
        });
        const providers = listing.rows.filter((r) => r.pluginInstalled);
        const ok = listing.reachable && providers.some((r) => r.ready === true);
        if (
          maybePrintJson(options, {
            ok,
            agentUrl: listing.agentUrl,
            agentReachable: listing.reachable,
            ...(listing.error ? { agentError: listing.error } : {}),
            checks: providers.map((r) => ({
              name: r.name,
              displayName: r.displayName,
              installed: r.installed,
              ready: r.ready,
              ok: r.ready === true,
              version: r.version || null,
              message: r.statusMessage,
              nextStep: r.ready === true ? null : r.nextStep,
            })),
          })
        ) {
          if (!ok) fail();
          return;
        }
        if (!listing.reachable) {
          err(
            `Agent not reachable at ${listing.agentUrl}${listing.error ? ` (${listing.error})` : ""}. Start it with \`vibe start\`, then run \`vibe ai check\` again.`,
          );
          fail();
          return;
        }
        if (providers.length === 0) {
          err(
            "No AI provider plugin is installed. Add one, e.g. `vibe plugin install @vibecontrols/vibe-plugin-ai-claude`.",
          );
          fail();
          return;
        }
        out("AI provider check");
        out("");
        for (const r of providers) {
          const mark = r.ready === true ? "[ok]" : "[--]";
          out(
            `${mark} ${r.displayName.padEnd(22)} ${r.ready === true ? r.version || "ready" : (r.statusMessage ?? "not ready")}`,
          );
          if (r.ready !== true && r.nextStep) out(`     Next: ${r.nextStep}`);
        }
        out("");
        if (!ok) fail();
      },
    );

  // ── vibe ai install <provider> ────────────────────────────────────
  aiCmd
    .command("install")
    .description(
      "Install an AI provider's CLI through its plugin (the same step as Plugins > Prerequisites in the app)",
    )
    .argument("<provider>", `Provider name (${knownNames()})`)
    .option("--json", "Emit JSON result")
    .option(
      "--agent-url <url>",
      "Agent to ask (default: the agent this CLI targets; `vibe list` shows the ports)",
    )
    .action(async (name: string, options: TargetFlags & { json?: boolean }) => {
      const info = findCatalogTool(name);
      const providerName = info?.name ?? name.trim().toLowerCase();
      const host = deps.host();
      const agentUrl = agentBaseUrl(host, { agentUrl: options.agentUrl });
      const res = await callAgent(host, "/api/plugins/prereqs/install", {
        agentUrl,
        method: "POST",
        // The AI provider CLIs install into the user's own folders, and
        // the agent's prereq route does not run sudo commands, so there is
        // no --approve-sudo here: a sudo step is shown for the user to run.
        body: { packageName: providerName },
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      });
      if (!res.ok) {
        const reason =
          res.status === 404
            ? info
              ? `The ${info.displayName} provider plugin is not installed in this agent. Add it with \`vibe plugin install ${info.packageName}\`, then run this again.`
              : `Unknown provider '${name}'. Known providers: ${knownNames()}.`
            : res.status === 0
              ? `Agent not reachable at ${agentUrl} (${res.error}). Start it with \`vibe start\`${info ? `, or install by hand: ${info.installHint}` : ""}.`
              : `The agent could not install ${providerName}: ${res.error}`;
        if (
          maybePrintJson(options, {
            ok: false,
            action: "install",
            tool: providerName,
            error: reason,
          })
        ) {
          fail();
          return;
        }
        err(`Error: ${reason}`);
        fail();
        return;
      }
      const body = (res.body ?? {}) as {
        satisfied?: boolean;
        installed?: string[];
        pendingSudo?: Array<{ name?: string; command?: string }>;
        errors?: Array<{ name?: string; message?: string }>;
      };
      const satisfied = Boolean(body.satisfied);
      const errors = body.errors ?? [];
      const pendingSudo = body.pendingSudo ?? [];
      if (
        maybePrintJson(options, {
          ok: satisfied,
          action: "install",
          tool: providerName,
          installed: body.installed ?? [],
          pendingSudo,
          errors,
        })
      ) {
        if (!satisfied) fail();
        return;
      }
      if (satisfied) {
        out(
          `${info?.displayName ?? providerName} is installed. Check sign-in and readiness with \`vibe ai check\`.`,
        );
        return;
      }
      err(`${info?.displayName ?? providerName} is not installed yet.`);
      for (const e of errors) {
        err(`  ${e.name ?? providerName}: ${e.message ?? "no reason given"}`);
      }
      for (const ps of pendingSudo) {
        err(
          `  Needs sudo: ${ps.command ?? ps.name ?? ""} (run it yourself in a terminal, then run this again)`,
        );
      }
      if (errors.length === 0 && pendingSudo.length === 0 && info) {
        err(`  Install it by hand: ${info.installHint}`);
      }
      fail();
    });

  // ── vibe ai init <provider> ───────────────────────────────────────
  aiCmd
    .command("init")
    .description("Create the AI tool's instruction file in the current project")
    .argument("<provider>", "Provider name")
    .option("--cwd <dir>", "Project directory", process.cwd())
    .option("--json", "Emit JSON result")
    .action(async (name: string, options: { cwd: string; json?: boolean }) => {
      const tool = findCatalogTool(name);
      const primaryConfig = tool?.configFiles[0];
      if (!tool || primaryConfig === undefined) {
        const reason = !tool
          ? `Unknown provider '${name}'. Known providers: ${knownNames()}.`
          : `${tool.displayName} reads no project instruction file.`;
        if (
          maybePrintJson(options, {
            ok: false,
            action: "init",
            tool: name,
            error: reason,
          })
        ) {
          fail();
          return;
        }
        err(`Error: ${reason}`);
        fail();
        return;
      }
      const dir = options.cwd;
      const configPath = join(dir, primaryConfig);
      if (await Bun.file(configPath).exists()) {
        if (
          maybePrintJson(options, {
            ok: true,
            action: "init",
            tool: tool.name,
            alreadyExists: true,
            configFile: primaryConfig,
            directory: dir,
          })
        ) {
          return;
        }
        out(`${primaryConfig} already exists in ${dir}`);
        return;
      }
      const segments = primaryConfig.split("/");
      if (segments.length > 1) {
        mkdirSync(join(dir, ...segments.slice(0, -1)), { recursive: true });
      }
      await Bun.write(configPath, starterConfig(tool));
      if (
        maybePrintJson(options, {
          ok: true,
          action: "init",
          tool: tool.name,
          alreadyExists: false,
          configFile: primaryConfig,
          directory: dir,
        })
      ) {
        return;
      }
      out(`Created ${primaryConfig} in ${dir}`);
    });
}
