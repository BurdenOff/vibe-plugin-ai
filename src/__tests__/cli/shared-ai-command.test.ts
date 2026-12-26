import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import type { HostServices } from "@vibecontrols/plugin-sdk";
import { createPlugin } from "../../index.js";

const AI_DESCRIPTION =
  "AI orchestration — tools, prompts, contexts, sessions, dispatch";

const EXISTING_SUBCOMMANDS = [
  "list",
  "install",
  "init",
  "check",
  "prompts",
  "contexts",
  "sessions",
  "stats",
  "run",
  "sdk",
];

// onCliSetup only reads optional members of the host services (it tolerates an
// older agent with none of them), so an empty object stands in for the host.
const NO_HOST_SERVICES = {} as unknown as HostServices;

function makeProgram(): Command {
  const program = new Command("vibe");
  program.exitOverride();
  // `vibe ai run` uses passThroughOptions, which commander 15 only accepts
  // when the parent chain enables positional options.
  program.enablePositionalOptions();
  return program;
}

function setupAiPlugin(program: Command): void {
  const dataDir = mkdtempSync(join(tmpdir(), "vibe-plugin-ai-cli-"));
  try {
    const plugin = createPlugin({ name: "default", dataDir });
    plugin.onCliSetup?.(program, NO_HOST_SERVICES);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** What a second plugin does: reuse the `ai` group, else create it. */
function otherPluginAddsSubcommands(program: Command, names: string[]): void {
  const ai =
    program.commands.find((c) => c.name() === "ai") ?? program.command("ai");
  for (const name of names) {
    ai.command(name).description(`other plugin: ${name}`);
  }
}

function aiGroups(program: Command): Command[] {
  return program.commands.filter((c) => c.name() === "ai");
}

function subNames(cmd: Command): string[] {
  return cmd.commands.map((c) => c.name());
}

describe("vibe ai command group is shared between plugins", () => {
  it("registers every existing subcommand when it is the only plugin", () => {
    const program = makeProgram();
    setupAiPlugin(program);

    const groups = aiGroups(program);
    expect(groups).toHaveLength(1);
    const ai = groups[0] as Command;
    expect(ai.description()).toBe(AI_DESCRIPTION);
    for (const name of EXISTING_SUBCOMMANDS) {
      expect(subNames(ai)).toContain(name);
    }
  });

  it("adds its subcommands without throwing when another plugin created `ai` first", () => {
    const program = makeProgram();
    otherPluginAddsSubcommands(program, ["usage", "doctor"]);
    const created = aiGroups(program)[0] as Command;
    created.description("other plugin description");

    expect(() => setupAiPlugin(program)).not.toThrow();

    const groups = aiGroups(program);
    expect(groups).toHaveLength(1);
    const ai = groups[0] as Command;
    expect(ai).toBe(created);
    // Description is only set by the plugin that creates the command.
    expect(ai.description()).toBe("other plugin description");
    for (const name of [...EXISTING_SUBCOMMANDS, "usage", "doctor"]) {
      expect(subNames(ai)).toContain(name);
    }
  });

  it("lets another plugin add subcommands after this plugin registered `ai`", () => {
    const program = makeProgram();
    setupAiPlugin(program);

    expect(() =>
      otherPluginAddsSubcommands(program, ["usage", "doctor"]),
    ).not.toThrow();

    const groups = aiGroups(program);
    expect(groups).toHaveLength(1);
    const ai = groups[0] as Command;
    for (const name of [...EXISTING_SUBCOMMANDS, "usage", "doctor"]) {
      expect(subNames(ai)).toContain(name);
    }
  });

  it("keeps the options of an existing subcommand intact", () => {
    const program = makeProgram();
    otherPluginAddsSubcommands(program, ["usage"]);
    setupAiPlugin(program);

    const list = (aiGroups(program)[0] as Command).commands.find(
      (c) => c.name() === "list",
    ) as Command;
    const flags = list.options.map((o) => o.long);
    expect(flags).toEqual(
      expect.arrayContaining(["--cwd", "--json", "--plain"]),
    );
  });

  it("hands a global --json to every `vibe ai` subcommand (BOFF-35902)", async () => {
    const program = makeProgram()
      .option("--json", "global")
      .option("--plain", "global");
    setupAiPlugin(program);
    const ai = aiGroups(program)[0] as Command;
    // A subcommand added later, by this or another plugin, is covered too.
    const seen: Array<{ json?: boolean; plain?: boolean }> = [];
    ai.command("probe")
      .option("--json", "local")
      .option("--plain", "local")
      .action((options: { json?: boolean; plain?: boolean }) => {
        seen.push({ ...options });
      });

    await program.parseAsync(["node", "vibe", "--json", "ai", "probe"]);
    await program.parseAsync(["node", "vibe", "--plain", "ai", "probe"]);
    expect(seen).toEqual([{ json: true }, { plain: true }]);
  });
});
