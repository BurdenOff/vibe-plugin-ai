import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Command } from "commander";
import {
  registerAiToolCommands,
  type AiToolCommandDeps,
} from "../../services/ai-tool-commands.js";
import type { FetchFn } from "../../services/ai-tools.js";
import {
  applyGlobalOutputFlags,
  inheritGlobalOutputFlags,
} from "../../utils/global-output-flags.js";

// BOFF-35902: the agent's root `vibe` command declares global --json and
// --plain, which Commander gives to the root even after the subcommand name.

const PROVIDERS = {
  providers: [
    {
      pluginName: "opencode",
      isDefault: true,
      supportedModes: ["sdk"],
      installed: true,
      ready: true,
      version: "1.19.6",
    },
  ],
};

const fetchFn: FetchFn = async (url) => {
  const found = url.includes("/ai/providers");
  return {
    ok: found,
    status: found ? 200 : 404,
    json: async () => (found ? PROVIDERS : {}),
    text: async () => JSON.stringify(found ? PROVIDERS : {}),
  };
};

/** A root program shaped like the agent's: global --json and --plain. */
function agentLikeProgram() {
  const out: string[] = [];
  let failed = 0;
  const deps: AiToolCommandDeps = {
    host: () => ({
      getAgentBaseUrl: () => "http://agent.test",
      getConfig: async () => "key",
    }),
    fetchFn,
    detect: () => ({ installed: false, version: "" }),
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    fail: () => {
      failed += 1;
    },
  };
  const program = new Command("vibe")
    .exitOverride()
    .option("--json", "Emit machine-readable JSON instead of human output.")
    .option("--plain", "Force plain-text output (no interactive UI).");
  const ai = program.command("ai");
  inheritGlobalOutputFlags(ai);
  registerAiToolCommands(ai, deps);
  return {
    program,
    ai,
    out,
    failed: () => failed,
    run: (...args: string[]) => program.parseAsync(["node", "vibe", ...args]),
  };
}

let writeSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => {
  writeSpy?.mockRestore();
  writeSpy = null;
});

function printedJson(): unknown {
  const spy = writeSpy;
  if (!spy) throw new Error("stdout is not captured");
  const text = spy.mock.calls.map((call) => String(call[0])).join("");
  return JSON.parse(text);
}

describe("global --json under the agent's root command", () => {
  it("the root takes --json in `vibe ai list --json`", async () => {
    // The precondition of the bug: without the hook the subcommand never
    // sees the flag.
    const program = new Command("vibe")
      .exitOverride()
      .option("--json", "global");
    let seen: boolean | undefined;
    program
      .command("ai")
      .command("list")
      .option("--json", "local")
      .action((options: { json?: boolean }) => {
        seen = options.json;
      });
    await program.parseAsync(["node", "vibe", "ai", "list", "--json"]);
    expect(program.opts().json).toBe(true);
    expect(seen).toBeUndefined();
  });

  it("`vibe ai list --json` prints JSON", async () => {
    writeSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const h = agentLikeProgram();
    await h.run("ai", "list", "--json");
    const parsed = printedJson() as {
      agentReachable: boolean;
      tools: Array<{ name: string; isDefault?: boolean }>;
    };
    expect(parsed.agentReachable).toBe(true);
    expect(parsed.tools.find((t) => t.name === "opencode")).toBeDefined();
    expect(h.out).toEqual([]);
  });

  it("`vibe --json ai list` prints JSON", async () => {
    writeSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const h = agentLikeProgram();
    await h.run("--json", "ai", "list");
    const parsed = printedJson() as { tools: unknown[] };
    expect(Array.isArray(parsed.tools)).toBe(true);
    expect(h.out).toEqual([]);
  });

  it("`vibe ai check --json` prints JSON", async () => {
    writeSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const h = agentLikeProgram();
    await h.run("ai", "check", "--json");
    const parsed = printedJson() as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks).toEqual([
      expect.objectContaining({ name: "opencode", ok: true }),
    ]);
    expect(h.failed()).toBe(0);
  });

  it("`vibe ai list --plain` prints plain text", async () => {
    const h = agentLikeProgram();
    await h.run("ai", "list", "--plain");
    expect(h.out.join("\n")).toContain("OpenCode");
  });
});

describe("applyGlobalOutputFlags", () => {
  function tree() {
    const root = new Command("vibe")
      .option("--json", "global")
      .option("--plain", "global");
    const group = root.command("ai");
    const leaf = group.command("list").option("--json", "local");
    const bare = group.command("bare");
    return { root, leaf, bare };
  }

  it("copies a set global flag onto a command that declares it", () => {
    const { root, leaf } = tree();
    root.setOptionValue("json", true);
    expect(applyGlobalOutputFlags(leaf)).toEqual(["json"]);
    expect(leaf.opts().json).toBe(true);
  });

  it("leaves a command alone that does not declare the flag", () => {
    const { root, leaf, bare } = tree();
    root.setOptionValue("plain", true);
    expect(applyGlobalOutputFlags(leaf)).toEqual([]);
    expect(applyGlobalOutputFlags(bare)).toEqual([]);
    expect(leaf.opts().plain).toBeUndefined();
  });

  it("keeps a value the command already has", () => {
    const { root, leaf } = tree();
    root.setOptionValue("json", true);
    leaf.setOptionValue("json", false);
    expect(applyGlobalOutputFlags(leaf)).toEqual([]);
    expect(leaf.opts().json).toBe(false);
  });

  it("does nothing when no ancestor has the flag", () => {
    const { leaf } = tree();
    expect(applyGlobalOutputFlags(leaf)).toEqual([]);
    expect(leaf.opts().json).toBeUndefined();
  });
});
