/**
 * BOFF-25860: `vibe ai prompts | contexts | sessions | stats` failed with
 * "<X>Database accessed before onServerStart hydrated storage", because the
 * CLI process read the plugin's tables, which only the agent opens. The
 * commands now ask the agent. These tests run them against a real plugin
 * instance booted the way the agent boots it, and against a missing agent.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { createPlugin } from "../../index.js";
import {
  parseLimit,
  registerAiLibraryCommands,
  type AiLibraryCommandDeps,
} from "../../services/ai-library-commands.js";
import type { FetchFn } from "../../services/ai-tools.js";
import { createMockStorage } from "../helpers/mock-storage.js";

interface RoutesApp {
  handle: (req: Request) => Promise<Response>;
}

interface TestPlugin {
  createRoutes: (deps: unknown) => RoutesApp;
  onServerStart?: (app: unknown, hostServices: unknown) => Promise<void>;
  onServerStop?: () => Promise<void> | void;
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const AGENT = "http://localhost:3105";
const PREFIX = `${AGENT}/api/profiles/default/ai`;

const savedDataDir = process.env["VIBECONTROLS_DATA_DIR"];
let dataDir = "";
let plugin: TestPlugin;
let router: RoutesApp;
const seen: Array<{ url: string; key?: string }> = [];

/** Forward the CLI's calls to the plugin router, as the agent would. */
const viaAgent: FetchFn = async (url, init) => {
  seen.push({ url, key: init?.headers?.["x-agent-api-key"] });
  if (!url.startsWith(PREFIX)) throw new Error(`unexpected url ${url}`);
  const res = await router.handle(
    new Request(`http://localhost${url.slice(PREFIX.length)}`, {
      method: init?.method ?? "GET",
      ...(init?.headers ? { headers: init.headers } : {}),
      ...(init?.body ? { body: init.body } : {}),
    }),
  );
  const text = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
  };
};

const unreachable: FetchFn = async () => {
  throw new Error("connect ECONNREFUSED 127.0.0.1:3005");
};

function harness(fetchFn: FetchFn) {
  const out: string[] = [];
  const err: string[] = [];
  let failed = 0;
  const deps: AiLibraryCommandDeps = {
    host: () => ({
      getAgentBaseUrl: () => AGENT,
      // The host CLI keeps one key per agent URL.
      getConfig: async (key: string) =>
        key === `static-api-key:${AGENT}` ? "agent-key" : undefined,
    }),
    fetchFn,
    env: {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fail: () => {
      failed += 1;
    },
  };
  const program = new Command("vibe").exitOverride();
  registerAiLibraryCommands(program.command("ai"), deps);
  return {
    out,
    err,
    failed: () => failed,
    run: (...args: string[]) =>
      program.parseAsync(["node", "vibe", "ai", ...args]),
    text: () => out.join("\n"),
  };
}

async function post(path: string, body: unknown): Promise<{ id: string }> {
  const res = await router.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(res.ok).toBe(true);
  return (await res.json()) as { id: string };
}

let promptId = "";
let contextId = "";

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "ai-cli-lib-"));
  process.env["VIBECONTROLS_DATA_DIR"] = dataDir;
  plugin = createPlugin({ name: "default", dataDir }) as unknown as TestPlugin;
  const hostServices = {
    storage: createMockStorage(),
    logger: silentLogger,
    serviceRegistry: {
      registerService: () => {},
      getProviderByName: () => undefined,
      listProvidersForType: () => [],
    },
  };
  router = plugin.createRoutes({ hostServices });
  await plugin.onServerStart?.({}, hostServices);
  promptId = (
    await post("/prompts", {
      name: "Review",
      content: "Review {{file}} for bugs",
      category: "REVIEW",
      tags: ["review"],
    })
  ).id;
  contextId = (
    await post("/contexts", {
      name: "Repo rules",
      type: "markdown_doc",
      content: "Use bun, never npm.",
      tags: ["rules"],
    })
  ).id;
});

afterAll(async () => {
  await plugin.onServerStop?.();
  if (savedDataDir === undefined) delete process.env["VIBECONTROLS_DATA_DIR"];
  else process.env["VIBECONTROLS_DATA_DIR"] = savedDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("vibe ai library commands read through the agent (BOFF-25860)", () => {
  it("lists the contexts the agent holds, on the profile path, with the key", async () => {
    const h = harness(viaAgent);
    seen.length = 0;
    await h.run("contexts", "list", "--plain");
    expect(h.failed()).toBe(0);
    expect(h.text()).toContain("Repo rules");
    expect(h.text()).toContain(contextId);
    expect(seen[0]?.url).toBe(`${PREFIX}/contexts?limit=20`);
    expect(seen[0]?.key).toBe("agent-key");
  });

  it("filters contexts by type (any case) and refuses an unknown type with the valid ones", async () => {
    const h = harness(viaAgent);
    seen.length = 0;
    await h.run("contexts", "list", "--type", "MARKDOWN_DOC", "--plain");
    expect(seen[0]?.url).toBe(`${PREFIX}/contexts?type=markdown_doc&limit=20`);
    expect(h.text()).toContain("Repo rules");

    const bad = harness(viaAgent);
    await bad.run("contexts", "list", "--type", "wiki", "--plain");
    expect(bad.failed()).toBe(1);
    expect(bad.err.join("\n")).toContain("--type must be one of git_repo");
  });

  it("shows one context and says what to run when the id is unknown", async () => {
    const h = harness(viaAgent);
    await h.run("contexts", "show", contextId, "--plain");
    expect(h.text()).toContain("Use bun, never npm.");

    const missing = harness(viaAgent);
    await missing.run("contexts", "show", "nope", "--plain");
    expect(missing.failed()).toBe(1);
    expect(missing.err.join("\n")).toContain(
      "Context not found: nope. Run `vibe ai contexts list`",
    );
  });

  it("lists, searches and shows prompt templates", async () => {
    const list = harness(viaAgent);
    await list.run("prompts", "list", "--category", "review", "--plain");
    expect(list.failed()).toBe(0);
    expect(list.text()).toContain("Review");
    expect(list.text()).toContain(promptId);

    const search = harness(viaAgent);
    await search.run("prompts", "search", "bugs", "--plain");
    expect(search.text()).toContain('Search: "bugs" (1 results)');

    const show = harness(viaAgent);
    await show.run("prompts", "show", promptId, "--plain");
    expect(show.text()).toContain("Variables: {{file}}");
  });

  it("lists sessions and shows stats without touching local storage", async () => {
    const sessions = harness(viaAgent);
    await sessions.run("sessions", "list", "--plain");
    expect(sessions.failed()).toBe(0);
    expect(sessions.text()).toContain("No sessions found.");

    const stats = harness(viaAgent);
    await stats.run("stats", "--plain");
    expect(stats.failed()).toBe(0);
    expect(stats.text()).toContain("Sessions:      0");
  });

  it("tells the user to start the agent when it cannot be reached", async () => {
    const h = harness(unreachable);
    await h.run("contexts", "list", "--plain");
    expect(h.failed()).toBe(1);
    expect(h.err.join("\n")).toContain(
      `Agent not reachable at ${AGENT} (connect ECONNREFUSED 127.0.0.1:3005). Start it with \`vibe start\``,
    );
    expect(h.err.join("\n")).not.toContain("onServerStart");
  });

  it("answers with a JSON error under --json", async () => {
    const h = harness(unreachable);
    await h.run("stats", "--json");
    expect(h.failed()).toBe(1);
    const parsed = JSON.parse(h.out.join("\n")) as { error: string };
    expect(parsed.error).toContain("Agent not reachable");
  });

  it("reports an agent without these routes as an update to do", async () => {
    const h = harness(async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
      text: async () => "NOT_FOUND",
    }));
    await h.run("sessions", "list", "--plain");
    expect(h.err.join("\n")).toContain("does not serve /ai/sessions");
    expect(h.err.join("\n")).toContain("vibe update");
  });

  it("refuses a limit that is not a whole number from 1 to 1000", async () => {
    expect(parseLimit(undefined, 20)).toBe(20);
    expect(parseLimit("5", 20)).toBe(5);
    expect(() => parseLimit("0", 20)).toThrow("--limit must be a whole number");
    expect(() => parseLimit("abc", 20)).toThrow("--limit");
    const h = harness(viaAgent);
    await h.run("sessions", "list", "--limit", "5000", "--plain");
    expect(h.failed()).toBe(1);
  });
});
