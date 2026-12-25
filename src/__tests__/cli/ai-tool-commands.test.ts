import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import {
  collectToolListing,
  registerAiToolCommands,
  starterConfig,
  type AiToolCommandDeps,
} from "../../services/ai-tool-commands.js";
import { AI_TOOL_CATALOG, type FetchFn } from "../../services/ai-tools.js";

const dir = mkdtempSync(join(tmpdir(), "ai-cmd-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Route = (
  url: string,
  init?: Parameters<FetchFn>[1],
) => { status: number; body: unknown } | "throw";

function routes(handler: Route): FetchFn {
  return async (url, init) => {
    const r = handler(url, init);
    if (r === "throw") throw new Error("ECONNREFUSED");
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
    };
  };
}

function harness(fetchFn: FetchFn) {
  const out: string[] = [];
  const err: string[] = [];
  let failed = 0;
  const deps: AiToolCommandDeps = {
    host: () => ({
      getAgentBaseUrl: () => "http://agent.test",
      getConfig: async () => "key",
    }),
    fetchFn,
    detect: () => ({ installed: false, version: "" }),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fail: () => {
      failed += 1;
    },
  };
  const program = new Command("vibe").exitOverride();
  const ai = program.command("ai");
  registerAiToolCommands(ai, deps);
  return {
    out,
    err,
    failed: () => failed,
    deps,
    run: (...args: string[]) =>
      program.parseAsync(["node", "vibe", "ai", ...args]),
  };
}

const PROVIDERS = {
  providers: [
    {
      pluginName: "claude",
      isDefault: true,
      supportedModes: ["sdk", "cli"],
      installed: true,
      ready: true,
      version: "2.1",
    },
    {
      pluginName: "aider",
      supportedModes: ["cli"],
      installed: false,
      ready: false,
      nextStep: "Install pipx",
    },
  ],
};

let logSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => {
  logSpy?.mockRestore();
  logSpy = null;
});

describe("vibe ai list", () => {
  it("--plain lists the agent's providers without colour codes", async () => {
    const h = harness(
      routes((url) =>
        url.endsWith("/api/profiles/default/ai/providers?refresh=1")
          ? { status: 200, body: PROVIDERS }
          : { status: 404, body: {} },
      ),
    );
    await h.run("list", "--plain", "--cwd", dir);
    const text = h.out.join("\n");
    expect(text).not.toContain("\x1b[");
    expect(text).toContain("Claude Code (claude) (default)");
    expect(text).toContain("Next: Install pipx");
    expect(text).toContain("Amp (amp)");
  });

  it("--json reports agent reachability and every row", async () => {
    logSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const h = harness(routes(() => "throw"));
    await h.run("list", "--json", "--cwd", dir);
    const printed = String(logSpy.mock.calls[0]?.[0] ?? "");
    const parsed = JSON.parse(printed) as {
      agentReachable: boolean;
      agentError: string;
      tools: Array<{ name: string }>;
    };
    expect(parsed.agentReachable).toBe(false);
    expect(parsed.agentError).toBe("ECONNREFUSED");
    expect(parsed.tools.length).toBe(AI_TOOL_CATALOG.length);
  });
});

describe("collectToolListing", () => {
  it("returns local rows and the error when the agent refuses", async () => {
    const h = harness(routes(() => ({ status: 401, body: {} })));
    const listing = await collectToolListing(h.deps, dir);
    expect(listing.reachable).toBe(false);
    expect(listing.error).toContain("vibe key show");
  });
});

describe("vibe ai check", () => {
  it("passes when a provider is ready and prints next steps", async () => {
    const h = harness(routes(() => ({ status: 200, body: PROVIDERS })));
    await h.run("check");
    expect(h.failed()).toBe(0);
    expect(h.out.join("\n")).toContain("[ok] Claude Code");
    expect(h.out.join("\n")).toContain("Next: Install pipx");
  });

  it("fails with a clear message when the agent is down or has no providers", async () => {
    const down = harness(routes(() => "throw"));
    await down.run("check");
    expect(down.failed()).toBe(1);
    expect(down.err.join("\n")).toContain("vibe start");

    const empty = harness(
      routes(() => ({ status: 200, body: { providers: [] } })),
    );
    await empty.run("check");
    expect(empty.failed()).toBe(1);
    expect(empty.err.join("\n")).toContain("vibe plugin install");
  });

  it("--json returns ok false when nothing is ready", async () => {
    logSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const h = harness(
      routes(() => ({
        status: 200,
        body: { providers: [PROVIDERS.providers[1]] },
      })),
    );
    await h.run("check", "--json");
    const parsed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      ok: boolean;
      checks: Array<{ nextStep: string }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.checks[0]?.nextStep).toBe("Install pipx");
    expect(h.failed()).toBe(1);
  });
});

describe("vibe ai install", () => {
  it("runs the provider plugin's prereq install through the agent", async () => {
    const seen: string[] = [];
    const h = harness(
      routes((url, init) => {
        seen.push(`${init?.method} ${url} ${init?.body}`);
        return {
          status: 200,
          body: { satisfied: true, installed: ["copilot"] },
        };
      }),
    );
    await h.run("install", "github-copilot");
    expect(seen[0]).toBe(
      'POST http://agent.test/api/profiles/default/plugins/prereqs/install {"packageName":"copilot"}',
    );
    expect(h.out.join("\n")).toContain("GitHub Copilot CLI is installed");
    expect(h.failed()).toBe(0);
  });

  it("--agent-url sends every subcommand to that agent", async () => {
    const seen: string[] = [];
    const h = harness(
      routes((url) => {
        seen.push(url);
        return url.includes("/ai/providers")
          ? { status: 200, body: PROVIDERS }
          : { status: 200, body: { satisfied: true, installed: ["copilot"] } };
      }),
    );
    await h.run("list", "--plain", "--agent-url", "http://localhost:3999/");
    await h.run("check", "--agent-url", "http://localhost:3999");
    await h.run("install", "copilot", "--agent-url", "http://localhost:3999");
    expect(seen).toEqual([
      "http://localhost:3999/api/profiles/default/ai/providers?refresh=1",
      "http://localhost:3999/api/profiles/default/ai/providers?refresh=1",
      "http://localhost:3999/api/profiles/default/plugins/prereqs/install",
    ]);
    expect(h.failed()).toBe(0);
  });

  it("acts on the profile VIBECONTROLS_PROFILE names, like vibe ai run", async () => {
    const saved = process.env.VIBECONTROLS_PROFILE;
    process.env.VIBECONTROLS_PROFILE = "work";
    try {
      const seen: string[] = [];
      const h = harness(
        routes((url) => {
          seen.push(url);
          return url.includes("/ai/providers")
            ? { status: 200, body: PROVIDERS }
            : {
                status: 200,
                body: { satisfied: true, installed: ["copilot"] },
              };
        }),
      );
      await h.run("list", "--plain", "--agent-url", "http://localhost:3999");
      await h.run("check", "--agent-url", "http://localhost:3999");
      await h.run("install", "copilot", "--agent-url", "http://localhost:3999");
      expect(seen).toEqual([
        "http://localhost:3999/api/profiles/work/ai/providers?refresh=1",
        "http://localhost:3999/api/profiles/work/ai/providers?refresh=1",
        "http://localhost:3999/api/profiles/work/plugins/prereqs/install",
      ]);
      expect(h.failed()).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.VIBECONTROLS_PROFILE;
      else process.env.VIBECONTROLS_PROFILE = saved;
    }
  });

  it("prints the plugin's errors and sudo steps when not satisfied", async () => {
    const h = harness(
      routes(() => ({
        status: 200,
        body: {
          satisfied: false,
          errors: [{ name: "aider", message: "Python 3.10+ is required" }],
          pendingSudo: [{ name: "pipx", command: "sudo apt install pipx" }],
        },
      })),
    );
    await h.run("install", "aider");
    const text = h.err.join("\n");
    expect(text).toContain("Python 3.10+ is required");
    expect(text).toContain("sudo apt install pipx");
    expect(h.failed()).toBe(1);
  });

  it("falls back to the manual hint when the plugin gives no reason", async () => {
    const h = harness(
      routes(() => ({ status: 200, body: { satisfied: false } })),
    );
    await h.run("install", "amp");
    expect(h.err.join("\n")).toContain("@ampcode/cli");
  });

  it("explains a missing plugin, an unknown name and a stopped agent", async () => {
    const missing = harness(routes(() => ({ status: 404, body: {} })));
    await missing.run("install", "crush");
    expect(missing.err.join("\n")).toContain(
      "vibe plugin install @vibecontrols/vibe-plugin-ai-crush",
    );
    const unknown = harness(routes(() => ({ status: 404, body: {} })));
    await unknown.run("install", "nope");
    expect(unknown.err.join("\n")).toContain("Unknown provider 'nope'");
    const down = harness(routes(() => "throw"));
    await down.run("install", "opencode");
    expect(down.err.join("\n")).toContain("npm install -g opencode-ai@1");
  });

  it("--json reports the result", async () => {
    logSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const h = harness(
      routes(() => ({ status: 200, body: { satisfied: true } })),
    );
    await h.run("install", "pi", "--json");
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
      ok: true,
      tool: "pi",
    });
    const bad = harness(routes(() => ({ status: 404, body: {} })));
    await bad.run("install", "nope", "--json");
    expect(bad.failed()).toBe(1);
  });
});

describe("vibe ai init", () => {
  it("creates the instruction file once", async () => {
    const h = harness(routes(() => ({ status: 200, body: {} })));
    await h.run("init", "copilot", "--cwd", dir);
    const file = join(dir, ".github", "copilot-instructions.md");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf-8")).toContain("Copilot Instructions");
    await h.run("init", "copilot", "--cwd", dir);
    expect(h.out.join("\n")).toContain("already exists");
  });

  it("rejects unknown and config-less providers", async () => {
    const h = harness(routes(() => ({ status: 200, body: {} })));
    await h.run("init", "plandex", "--cwd", dir);
    await h.run("init", "nope", "--cwd", dir);
    expect(h.failed()).toBe(2);
    expect(h.err.join("\n")).toContain("reads no project instruction file");
  });

  it("has a starter text for every catalog tool with a config file", () => {
    for (const tool of AI_TOOL_CATALOG) {
      if (tool.configFiles.length === 0) continue;
      expect(starterConfig(tool).length).toBeGreaterThan(0);
    }
    const crush = AI_TOOL_CATALOG.find((t) => t.name === "crush");
    expect(crush && starterConfig(crush)).toContain("CRUSH");
  });
});
