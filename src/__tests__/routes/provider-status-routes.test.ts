import { describe, expect, it } from "bun:test";
import { createPlugin } from "../../index.js";
import { createMockStorage } from "../helpers/mock-storage.js";

interface ProviderBody {
  providers: Array<{
    pluginName: string;
    isDefault: boolean;
    configuredDefault: boolean;
    installed?: boolean;
    ready?: boolean;
    version?: string;
    statusMessage?: string;
    nextStep?: string;
    supportedModes: string[];
  }>;
}

function build(providers: Record<string, unknown>, order: string[]) {
  const plugin = createPlugin({ name: "test", dataDir: "/tmp" }) as {
    createRoutes: (deps: unknown) => {
      handle: (req: Request) => Promise<Response>;
    };
  };
  return plugin.createRoutes({
    hostServices: {
      storage: createMockStorage(),
      serviceRegistry: {
        registerService: () => {},
        getProviderByName: (_type: string, name: string) => providers[name],
        listProvidersForType: () =>
          order.map((pluginName, i) => ({ pluginName, isDefault: i === 0 })),
      },
    },
  });
}

describe("GET /providers with install and readiness state (BOFF-33913)", () => {
  it("reports state per provider and moves the default off a provider that cannot run", async () => {
    let claudeChecks = 0;
    const app = build(
      {
        aider: {
          name: "aider",
          getMode: () => "cli",
          getSupportedModes: () => ["cli"],
          getReadiness: async () => ({
            installed: false,
            ready: false,
            message: "Aider CLI not found",
            nextStep: "Install Python 3.10+ and pipx",
          }),
        },
        claude: {
          name: "claude",
          getMode: () => "sdk",
          getSupportedModes: () => ["sdk", "cli"],
          healthCheck: async () => {
            claudeChecks += 1;
            return { ok: true, message: "SDK ready" };
          },
        },
      },
      ["aider", "claude"],
    );

    const res = await app.handle(new Request("http://localhost/providers"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProviderBody;
    const aider = body.providers.find((p) => p.pluginName === "aider");
    const claude = body.providers.find((p) => p.pluginName === "claude");
    expect(aider).toMatchObject({
      isDefault: false,
      configuredDefault: true,
      installed: false,
      ready: false,
      statusMessage: "Aider CLI not found",
      nextStep: "Install Python 3.10+ and pipx",
      supportedModes: ["cli"],
    });
    expect(claude).toMatchObject({
      isDefault: true,
      configuredDefault: false,
      installed: true,
      ready: true,
      statusMessage: "SDK ready",
    });

    // Cached for 30 s; ?refresh=1 asks again.
    await app.handle(new Request("http://localhost/sessions/providers"));
    expect(claudeChecks).toBe(1);
    await app.handle(
      new Request("http://localhost/sessions/providers?refresh=1"),
    );
    expect(claudeChecks).toBe(2);
  });

  it("GET /tools lists registered providers then the tools still to add", async () => {
    const app = build(
      {
        crush: {
          name: "crush",
          getSupportedModes: () => ["cli"],
          getReadiness: async () => ({
            installed: true,
            ready: true,
            version: "v1.2.1",
          }),
        },
      },
      ["crush"],
    );
    const res = await app.handle(new Request("http://localhost/tools"));
    const body = (await res.json()) as {
      tools: Array<{
        name: string;
        pluginInstalled: boolean;
        ready: boolean | null;
        version: string;
      }>;
    };
    expect(body.tools[0]).toMatchObject({
      name: "crush",
      pluginInstalled: true,
      ready: true,
      version: "v1.2.1",
    });
    expect(
      body.tools.filter((t) => t.pluginInstalled).map((t) => t.name),
    ).toEqual(["crush"]);
    expect(body.tools.some((t) => t.name === "aider")).toBe(true);
  });
});
