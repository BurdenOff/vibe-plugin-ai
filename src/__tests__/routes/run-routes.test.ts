/**
 * BOFF-33909: `/api/ai/run/*` runs `vibe ai run` / `vibe ai sdk` in the
 * agent, which has the AI providers and the session manager.
 */
import { describe, expect, it, mock } from "bun:test";

import { createRunRoutes } from "../../routes/run.js";
import type {
  AIProviderRunCapable,
  AiRunLookups,
  SessionProviderLike,
} from "../../services/ai-run.js";

function provider(
  name: string,
  binary: string | null,
  sdk?: (o: { prompt: string }) => Promise<{ text: string }>,
): AIProviderRunCapable {
  return {
    name,
    getDisplayName: () => name.toUpperCase(),
    getCliLaunchSpec: () => (binary ? { binary } : null),
    ...(sdk ? { sdkOneShot: sdk } : {}),
  };
}

function sessions(
  existing: Array<{ id: string; name: string; harness: string }> = [],
): SessionProviderLike & { created: string[] } {
  const created: string[] = [];
  return {
    name: "tmux",
    created,
    list: async () =>
      existing.map((s) => ({
        id: s.id,
        name: s.name,
        status: "active",
        metadata: { harness: s.harness },
      })),
    create: mock(async (cfg: { name: string }) => {
      created.push(cfg.name);
      return { id: `id-${cfg.name}`, name: cfg.name };
    }),
  };
}

function lookups(
  providers: AIProviderRunCapable[],
  session?: SessionProviderLike,
): AiRunLookups {
  return {
    getAiProvider: (n) => providers.find((p) => p.name === n),
    listAiProviders: () => providers.map((p) => ({ pluginName: p.name })),
    getSessionProvider: () => session,
  };
}

function post(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /run/harnesses", () => {
  it("lists only providers with a CLI mode", async () => {
    const app = createRunRoutes(
      lookups([provider("claude", "claude"), provider("openrouter", null)]),
    );
    const res = await app.handle(new Request("http://localhost/run/harnesses"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      harnesses: [{ name: "claude", displayName: "CLAUDE", binary: "claude" }],
    });
  });
});

describe("POST /run", () => {
  it("creates a session and answers 201", async () => {
    const s = sessions();
    const app = createRunRoutes(lookups([provider("claude", "claude")], s));
    const res = await app.handle(
      post("/run", { harness: "claude", session: "lp-test" }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.action).toBe("create");
    expect(body.session).toEqual({ id: "id-lp-test", name: "lp-test" });
    expect(s.created).toEqual(["lp-test"]);
  });

  it("attaches to a session already running the harness", async () => {
    const s = sessions([{ id: "s1", name: "lp", harness: "claude" }]);
    const app = createRunRoutes(lookups([provider("claude", "claude")], s));
    const res = await app.handle(
      post("/run", { harness: "claude", session: "lp" }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { action: string }).action).toBe("attach");
    expect(s.created).toEqual([]);
  });

  it("answers 409 SESSION_BUSY for a session running another harness", async () => {
    const s = sessions([{ id: "s1", name: "lp", harness: "codex" }]);
    const app = createRunRoutes(lookups([provider("claude", "claude")], s));
    const res = await app.handle(
      post("/run", { harness: "claude", session: "lp" }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("SESSION_BUSY");
    expect(String(body.error)).toContain("vibe session kill lp");
  });

  it("answers 404 UNKNOWN_HARNESS and names the harnesses it can run", async () => {
    const app = createRunRoutes(
      lookups([provider("claude", "claude")], sessions()),
    );
    const res = await app.handle(post("/run", { harness: "x" }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("UNKNOWN_HARNESS");
    expect(String(body.error)).toContain("This agent can run: claude");
  });

  it("says how to install a harness when none is installed", async () => {
    const app = createRunRoutes(lookups([], sessions()));
    const res = await app.handle(post("/run", { harness: "claude" }));
    expect(String(((await res.json()) as { error: string }).error)).toContain(
      "vibe plugin install @vibecontrols/vibe-plugin-ai-claude",
    );
  });

  it("answers 422 for a provider without a CLI mode and 503 without a session manager", async () => {
    const noCli = createRunRoutes(
      lookups([provider("openrouter", null)], sessions()),
    );
    expect(
      (await noCli.handle(post("/run", { harness: "openrouter" }))).status,
    ).toBe(422);
    const noSessions = createRunRoutes(lookups([provider("claude", "claude")]));
    expect(
      (await noSessions.handle(post("/run", { harness: "claude" }))).status,
    ).toBe(503);
  });

  it("refuses a session name that is not a plain name", async () => {
    const s = sessions();
    const app = createRunRoutes(lookups([provider("claude", "claude")], s));
    const res = await app.handle(
      post("/run", { harness: "claude", session: "a b;rm -rf" }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe(
      "INVALID_SESSION_NAME",
    );
    expect(s.created).toEqual([]);
  });
});

describe("POST /run/sdk", () => {
  it("answers the provider's text", async () => {
    const app = createRunRoutes(
      lookups([
        provider("claude", "claude", async (o) => ({
          text: `echo ${o.prompt}`,
        })),
      ]),
    );
    const res = await app.handle(
      post("/run/sdk", { provider: "claude", sdkArgs: ["--prompt", "hi"] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.text).toBe("echo hi");
    expect(body.model).toBeNull();
  });

  it("answers 400 without a prompt, 404 for an unknown provider and 502 when the provider fails", async () => {
    const failing = provider("claude", "claude", async () => {
      throw new Error("quota exceeded");
    });
    const app = createRunRoutes(lookups([failing]));
    expect(
      (await app.handle(post("/run/sdk", { provider: "claude" }))).status,
    ).toBe(400);
    expect(
      (await app.handle(post("/run/sdk", { provider: "nope", sdkArgs: ["x"] })))
        .status,
    ).toBe(404);
    const res = await app.handle(
      post("/run/sdk", { provider: "claude", sdkArgs: ["x"] }),
    );
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe(
      "quota exceeded",
    );
  });

  it("answers 422 for a provider without an SDK mode", async () => {
    const app = createRunRoutes(lookups([provider("claude", "claude")]));
    expect(
      (
        await app.handle(
          post("/run/sdk", { provider: "claude", sdkArgs: ["x"] }),
        )
      ).status,
    ).toBe(422);
  });
});
