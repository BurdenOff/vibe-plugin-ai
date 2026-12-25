import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AI_TOOL_CATALOG,
  agentBaseUrl,
  buildToolRows,
  callAgent,
  detectCommand,
  findCatalogTool,
  formatToolRowsPlain,
  providersFromBody,
  whichCommand,
  type FetchFn,
} from "../../services/ai-tools.js";

const dir = mkdtempSync(join(tmpdir(), "ai-tools-"));
writeFileSync(join(dir, "CLAUDE.md"), "# x\n");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const noTools = () => ({ installed: false, version: "" });

function fakeFetch(
  status: number,
  body: unknown,
  seen: Array<{ url: string; init?: Parameters<FetchFn>[1] }> = [],
): FetchFn {
  return async (url, init) => {
    seen.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () =>
        typeof body === "string" ? body : JSON.stringify(body),
    };
  };
}

describe("catalog", () => {
  it("covers every first-party provider with a current install hint", () => {
    const names = AI_TOOL_CATALOG.map((t) => t.name);
    for (const n of [
      "claude",
      "codex",
      "gemini",
      "opencode",
      "copilot",
      "crush",
      "goose",
      "aider",
      "amp",
      "pi",
      "plandex",
      "openai-compat",
    ]) {
      expect(names).toContain(n);
    }
    expect(findCatalogTool("opencode")?.installHint).toContain("opencode-ai@1");
    expect(findCatalogTool("copilot")?.installHint).toContain(
      "@github/copilot",
    );
    expect(findCatalogTool("plandex")?.installHint).not.toContain("plandex.ai");
    expect(
      AI_TOOL_CATALOG.some((t) => t.installHint.includes("githubnext")),
    ).toBe(false);
  });

  it("resolves aliases and is case-insensitive", () => {
    expect(findCatalogTool("claude-code")?.name).toBe("claude");
    expect(findCatalogTool(" Copilot ")?.name).toBe("copilot");
    expect(findCatalogTool("nope")).toBeUndefined();
  });
});

describe("buildToolRows", () => {
  it("lists registered providers first with their live state", () => {
    const rows = buildToolRows(
      [
        {
          pluginName: "claude",
          displayName: "Claude",
          isDefault: true,
          supportedModes: ["sdk", "cli"],
          installed: true,
          ready: true,
          version: "2.1.0",
        },
        {
          pluginName: "aider",
          supportedModes: ["cli"],
          installed: false,
          ready: false,
          statusMessage: "Aider CLI not found",
        },
        { pluginName: "custom-thing" },
      ],
      dir,
      noTools,
    );
    expect(rows[0]).toMatchObject({
      name: "claude",
      pluginInstalled: true,
      ready: true,
      isDefault: true,
      foundConfigs: ["CLAUDE.md"],
      nextStep: null,
    });
    expect(rows[1]).toMatchObject({
      name: "aider",
      ready: false,
      nextStep: "vibe ai install aider",
      modes: ["cli"],
    });
    expect(rows[2]).toMatchObject({
      name: "custom-thing",
      displayName: "custom-thing",
      packageName: null,
      ready: null,
    });
    const notInstalled = rows.filter((r) => !r.pluginInstalled);
    expect(notInstalled.map((r) => r.name)).not.toContain("claude");
    expect(notInstalled.find((r) => r.name === "amp")?.nextStep).toBe(
      "vibe plugin install @vibecontrols/vibe-plugin-ai-amp",
    );
    expect(notInstalled.find((r) => r.name === "openai-compat")?.modes).toEqual(
      ["sdk"],
    );
  });

  it("detects the catalog tools locally when the agent was not asked", () => {
    const rows = buildToolRows(null, dir, (cmd) =>
      cmd === "codex"
        ? { installed: true, version: "codex 1.0" }
        : { installed: false, version: "" },
    );
    expect(rows.every((r) => !r.pluginInstalled)).toBe(true);
    expect(rows.find((r) => r.name === "codex")).toMatchObject({
      installed: true,
      version: "codex 1.0",
      statusMessage: null,
    });
  });
});

describe("formatToolRowsPlain", () => {
  it("prints no ANSI escape codes and names the next step", () => {
    const rows = buildToolRows(
      [
        {
          pluginName: "aider",
          installed: false,
          ready: false,
          statusMessage: "not found",
        },
        { pluginName: "claude", installed: true, ready: true, isDefault: true },
        { pluginName: "codex", installed: true, ready: false },
      ],
      dir,
      (cmd) =>
        cmd === "amp"
          ? { installed: true, version: "0.1" }
          : { installed: false, version: "" },
    );
    const text = formatToolRowsPlain(rows, {
      agentUrl: "http://localhost:3005",
      reachable: true,
    });
    expect(text).not.toContain("\x1b[");
    expect(text).toContain("[--] Aider (aider)");
    expect(text).toContain("Next: vibe ai install aider");
    expect(text).toContain("[ok] Claude Code (claude) (default)");
    expect(text).toContain("[!!] OpenAI Codex CLI (codex)");
    expect(text).toContain("CLI found (0.1), plugin not installed");
    expect(text).toContain("Config: CLAUDE.md");
  });

  it("says when the agent could not be reached", () => {
    const text = formatToolRowsPlain([], {
      agentUrl: "http://localhost:3005",
      reachable: false,
      error: "ECONNREFUSED",
    });
    expect(text).toContain("Agent not reachable at http://localhost:3005");
    expect(text).toContain("vibe start");
  });
});

describe("callAgent", () => {
  it("sends the agent key and JSON body", async () => {
    const seen: Array<{ url: string; init?: Parameters<FetchFn>[1] }> = [];
    const res = await callAgent(
      {
        getAgentBaseUrl: () => "http://127.0.0.1:4100/",
        getConfig: async (key) => (key === "static-api-key" ? "k" : undefined),
      },
      "/x",
      {
        method: "POST",
        body: { a: 1 },
        fetchFn: fakeFetch(200, { ok: 1 }, seen),
      },
    );
    expect(res).toEqual({ ok: true, status: 200, body: { ok: 1 } });
    expect(seen[0]?.url).toBe("http://127.0.0.1:4100/api/profiles/default/x");
    expect(seen[0]?.init?.headers?.["x-agent-api-key"]).toBe("k");
    expect(seen[0]?.init?.body).toBe('{"a":1}');
  });

  it("explains a refused key, other errors and a network failure", async () => {
    const r401 = await callAgent(null, "/x", { fetchFn: fakeFetch(401, "") });
    expect(r401.ok).toBe(false);
    if (!r401.ok) expect(r401.error).toContain("vibe key show");
    const r500 = await callAgent(null, "/x", {
      fetchFn: fakeFetch(500, "boom"),
    });
    if (!r500.ok) expect(r500.error).toContain("boom");
    const rNet = await callAgent(
      { getConfig: async () => Promise.reject(new Error("no store")) },
      "/x",
      {
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    expect(rNet).toEqual({ ok: false, status: 0, error: "ECONNREFUSED" });
  });

  it("prefers --agent-url and the key of the agent at that URL", async () => {
    const seen: Array<{ url: string; init?: Parameters<FetchFn>[1] }> = [];
    const asked: string[] = [];
    const res = await callAgent(
      {
        getAgentBaseUrl: () => "http://localhost:3005",
        getConfig: async (key) => {
          asked.push(key);
          return key === "static-api-key:http://localhost:3999"
            ? "second"
            : "first";
        },
      },
      "/ai/providers",
      { agentUrl: "http://localhost:3999/", fetchFn: fakeFetch(200, {}, seen) },
    );
    expect(res.ok).toBe(true);
    expect(seen[0]?.url).toBe(
      "http://localhost:3999/api/profiles/default/ai/providers",
    );
    expect(seen[0]?.init?.headers?.["x-agent-api-key"]).toBe("second");
    expect(asked[0]).toBe("static-api-key:http://localhost:3999");
  });

  it("calls the profile that VIBECONTROLS_PROFILE names", async () => {
    const seen: Array<{ url: string; init?: Parameters<FetchFn>[1] }> = [];
    const res = await callAgent(
      {
        getConfig: async (key) => (key === "static-api-key" ? "k" : undefined),
      },
      "/ai/providers?refresh=1",
      {
        agentUrl: "http://localhost:3005",
        env: { VIBECONTROLS_PROFILE: "work" },
        fetchFn: fakeFetch(200, { providers: [] }, seen),
      },
    );
    expect(res.ok).toBe(true);
    expect(seen[0]?.url).toBe(
      "http://localhost:3005/api/profiles/work/ai/providers?refresh=1",
    );
    expect(seen[0]?.init?.headers?.["x-agent-api-key"]).toBe("k");
  });

  it("refuses an invalid profile name without calling the agent", async () => {
    const seen: Array<{ url: string; init?: Parameters<FetchFn>[1] }> = [];
    const res = await callAgent(null, "/ai/providers", {
      env: { VIBECONTROLS_PROFILE: "../etc" },
      fetchFn: fakeFetch(200, {}, seen),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(0);
      expect(res.error).toContain("VIBECONTROLS_PROFILE");
    }
    expect(seen).toHaveLength(0);
  });

  it("never sends the local key to a remote agent", async () => {
    const seen: Array<{ url: string; init?: Parameters<FetchFn>[1] }> = [];
    await callAgent({ getConfig: async () => "local-key" }, "/x", {
      agentUrl: "https://agent.example.com",
      fetchFn: fakeFetch(200, {}, seen),
    });
    expect(seen[0]?.init?.headers?.["x-agent-api-key"]).toBeUndefined();

    const saved = process.env.AGENT_API_KEY;
    process.env.AGENT_API_KEY = "env-key";
    try {
      const refused = await callAgent(null, "/x", {
        agentUrl: "https://agent.example.com",
        fetchFn: fakeFetch(200, {}),
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.status).toBe(0);
        expect(refused.error).toContain("VIBECONTROLS_SEND_API_KEY_TO_REMOTE");
      }
    } finally {
      if (saved === undefined) delete process.env.AGENT_API_KEY;
      else process.env.AGENT_API_KEY = saved;
    }
  });

  it("defaults the base URL to AGENT_URL or localhost", () => {
    const saved = process.env.AGENT_URL;
    process.env.AGENT_URL = "http://h:1/";
    expect(agentBaseUrl(null)).toBe("http://h:1");
    delete process.env.AGENT_URL;
    expect(agentBaseUrl(undefined)).toBe("http://localhost:3005");
    expect(agentBaseUrl(null, { agentUrl: "http://localhost:4000/" })).toBe(
      "http://localhost:4000",
    );
    if (saved !== undefined) process.env.AGENT_URL = saved;
  });
});

describe("providersFromBody / detectCommand", () => {
  it("accepts both shapes and drops junk", () => {
    expect(providersFromBody({ providers: [{ pluginName: "a" }, 3] })).toEqual([
      { pluginName: "a" },
    ]);
    expect(providersFromBody([{ pluginName: "b" }])).toEqual([
      { pluginName: "b" },
    ]);
    expect(providersFromBody(null)).toEqual([]);
  });

  it("finds a real binary and reports a missing one", () => {
    expect(whichCommand("bun").installed).toBe(true);
    expect(whichCommand("definitely-not-a-binary-33913").installed).toBe(false);
    expect(detectCommand("bun").installed).toBe(true);
    expect(detectCommand("definitely-not-a-binary-33913").installed).toBe(
      false,
    );
  });
});
