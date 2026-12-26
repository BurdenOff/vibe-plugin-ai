/**
 * BOFF-23750: the agent calls createRoutes more than once for one plugin
 * instance (main router, profile router, rebuild after a runtime install).
 * Every router must read the tables that onServerStart hydrated, so lanes,
 * prompts and sessions are still listed after an agent restart.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../../index.js";
import type { StorageProvider } from "../../db/storage-provider-types.js";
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

function hostServicesFor(storage: StorageProvider) {
  return {
    storage,
    logger: silentLogger,
    serviceRegistry: {
      registerService: () => {},
      getProviderByName: () => undefined,
      listProvidersForType: () => [],
    },
  };
}

/** Boot one plugin instance the way the agent does: two routers, then start. */
async function boot(storage: StorageProvider): Promise<{
  plugin: TestPlugin;
  mainRouter: RoutesApp;
  profileRouter: RoutesApp;
}> {
  const plugin = createPlugin({
    name: "test",
    dataDir: tmpdir(),
  }) as unknown as TestPlugin;
  const hostServices = hostServicesFor(storage);
  const mainRouter = plugin.createRoutes({ hostServices });
  const profileRouter = plugin.createRoutes({ hostServices });
  await plugin.onServerStart?.({}, hostServices);
  return { plugin, mainRouter, profileRouter };
}

async function json<T>(app: RoutesApp, path: string, init?: RequestInit) {
  const res = await app.handle(new Request(`http://localhost${path}`, init));
  expect(res.ok).toBe(true);
  return (await res.json()) as T;
}

const savedDataDir = process.env["VIBECONTROLS_DATA_DIR"];
let dataDir = "";

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "ai-rebuild-"));
  process.env["VIBECONTROLS_DATA_DIR"] = dataDir;
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env["VIBECONTROLS_DATA_DIR"];
  else process.env["VIBECONTROLS_DATA_DIR"] = savedDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("routes built more than once share hydrated tables (BOFF-23750)", () => {
  it("lists records written before a restart on every router", async () => {
    const storage = createMockStorage();

    // A lane record left by the previous run; its folder is gone, so the
    // start-up scan marks it missing but keeps it listed.
    const now = new Date().toISOString();
    await storage.set(
      "ai:lanes",
      "lane-1",
      JSON.stringify({
        id: "lane-1",
        name: "fix-login",
        repoRoot: join(dataDir, "no-such-repo"),
        worktreePath: join(dataDir, "lanes", "repo-x", "lane-fix-login"),
        branch: "lane/fix-login",
        baseRef: "main",
        baseSha: null,
        sessionId: null,
        vibeId: null,
        createdByUserId: null,
        status: "active",
        recovered: false,
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
      }),
    );

    // First run: write a prompt through the profile router.
    const first = await boot(storage);
    await json(first.profileRouter, "/prompts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Review",
        content: "Review {{file}}",
        category: "REVIEW",
      }),
    });
    await first.plugin.onServerStop?.();
    // Let the fire-and-forget storage write settle.
    await new Promise((r) => setTimeout(r, 10));

    // Restart: a new instance over the same storage.
    const second = await boot(storage);
    for (const router of [second.mainRouter, second.profileRouter]) {
      const prompts = await json<{ total: number }>(router, "/prompts");
      expect(prompts.total).toBe(1);
      const lanes = await json<{
        total: number;
        items: Array<{ id: string; status: string }>;
      }>(router, "/lanes");
      expect(lanes.total).toBe(1);
      expect(lanes.items[0]).toMatchObject({
        id: "lane-1",
        status: "missing",
      });
    }
  });

  it("a write through one router is read through the other", async () => {
    const { mainRouter, profileRouter } = await boot(createMockStorage());
    await json(mainRouter, "/prompts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Explain",
        content: "Explain this",
        category: "GENERAL",
      }),
    });
    const prompts = await json<{ total: number }>(profileRouter, "/prompts");
    expect(prompts.total).toBe(1);
  });

  it("hydrates tables opened again after a shutdown", async () => {
    const storage = createMockStorage();
    const { plugin, mainRouter } = await boot(storage);
    await json(mainRouter, "/prompts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Plan",
        content: "Plan the change",
        category: "CODING",
      }),
    });
    await new Promise((r) => setTimeout(r, 10));
    await plugin.onServerStop?.();

    // The agent rebuilds its routers without starting the instance again.
    const rebuilt = plugin.createRoutes({
      hostServices: hostServicesFor(storage),
    });
    await new Promise((r) => setTimeout(r, 10));
    const prompts = await json<{ total: number }>(rebuilt, "/prompts");
    expect(prompts.total).toBe(1);
  });
});
