import { describe, expect, it } from "bun:test";
import {
  ProviderStatusTracker,
  chooseDefaultProvider,
  type ProviderReadiness,
} from "../../services/provider-status.js";

function readiness(ready: boolean): ProviderReadiness {
  return { installed: ready, ready, checkedAt: "2026-12-25T00:00:00.000Z" };
}

describe("ProviderStatusTracker", () => {
  it("prefers getReadiness over healthCheck and keeps its fields", async () => {
    const tracker = new ProviderStatusTracker();
    await tracker.refresh([
      {
        name: "amp",
        provider: {
          getReadiness: async () => ({
            installed: true,
            ready: false,
            version: "1.2.3",
            message: "Not signed in",
            nextStep: "Run `amp login`",
          }),
          healthCheck: async () => ({ ok: true }),
        },
      },
    ]);
    expect(tracker.get("amp")).toMatchObject({
      installed: true,
      ready: false,
      version: "1.2.3",
      message: "Not signed in",
      nextStep: "Run `amp login`",
    });
  });

  it("falls back to healthCheck for older providers", async () => {
    const tracker = new ProviderStatusTracker();
    await tracker.refresh([
      {
        name: "claude",
        provider: { healthCheck: async () => ({ ok: true, message: "ok" }) },
      },
      {
        name: "aider",
        provider: { healthCheck: async () => ({ ok: false }) },
      },
    ]);
    expect(tracker.get("claude")).toMatchObject({
      installed: true,
      ready: true,
      message: "ok",
    });
    expect(tracker.get("aider")).toMatchObject({
      installed: false,
      ready: false,
    });
  });

  it("reports a provider that did not load, one without checks and one that throws", async () => {
    const tracker = new ProviderStatusTracker();
    await tracker.refresh([
      { name: "ghost", provider: undefined },
      { name: "plain", provider: {} },
      {
        name: "boom",
        provider: {
          healthCheck: async () => {
            throw new Error("spawn failed");
          },
        },
      },
    ]);
    expect(tracker.get("ghost")?.ready).toBe(false);
    expect(tracker.get("ghost")?.nextStep).toContain("vibe restart");
    expect(tracker.get("plain")?.ready).toBe(true);
    expect(tracker.get("boom")).toMatchObject({
      ready: false,
      message: "spawn failed",
    });
    expect(tracker.get("boom")?.nextStep).toContain("vibe ai install boom");
  });

  it("times out a slow provider without holding the others", async () => {
    const tracker = new ProviderStatusTracker({ timeoutMs: 20 });
    await tracker.refresh([
      {
        name: "slow",
        provider: {
          healthCheck: () => new Promise(() => {}),
        },
      },
      { name: "fast", provider: { healthCheck: async () => ({ ok: true }) } },
    ]);
    expect(tracker.get("slow")?.ready).toBe(false);
    expect(tracker.get("slow")?.message).toContain("did not answer");
    expect(tracker.get("fast")?.ready).toBe(true);
  });

  it("caches answers for the TTL, re-asks after it or when forced", async () => {
    let now = 1_000;
    let calls = 0;
    const tracker = new ProviderStatusTracker({ ttlMs: 100, now: () => now });
    const entry = {
      name: "codex",
      provider: {
        healthCheck: async () => {
          calls += 1;
          return { ok: true };
        },
      },
    };
    await tracker.refresh([entry]);
    await tracker.refresh([entry]);
    expect(calls).toBe(1);
    now += 150;
    await tracker.refresh([entry]);
    expect(calls).toBe(2);
    await tracker.refresh([entry], { force: true });
    expect(calls).toBe(3);
    tracker.invalidate("codex");
    await tracker.refresh([entry]);
    expect(calls).toBe(4);
    tracker.invalidate();
    expect(tracker.get("codex")).toBeUndefined();
  });

  it("shares one in-flight check between concurrent refreshes", async () => {
    let calls = 0;
    const tracker = new ProviderStatusTracker();
    const entry = {
      name: "gemini",
      provider: {
        healthCheck: async () => {
          calls += 1;
          await new Promise((r) => setTimeout(r, 5));
          return { ok: true };
        },
      },
    };
    await Promise.all([tracker.refresh([entry]), tracker.refresh([entry])]);
    expect(calls).toBe(1);
  });
});

describe("chooseDefaultProvider", () => {
  const providers = [
    { pluginName: "aider", isDefault: true },
    { pluginName: "goose", isDefault: false },
    { pluginName: "claude", isDefault: false },
  ];

  it("keeps the configured default while it can run or is unknown", () => {
    expect(chooseDefaultProvider(providers, () => readiness(true))).toBe(
      "aider",
    );
    expect(chooseDefaultProvider(providers, () => undefined)).toBe("aider");
  });

  it("moves to a preferred ready provider when the default cannot run", () => {
    const state: Record<string, ProviderReadiness> = {
      aider: readiness(false),
      goose: readiness(true),
      claude: readiness(true),
    };
    expect(chooseDefaultProvider(providers, (n) => state[n])).toBe("claude");
  });

  it("falls back to the first ready provider, then to the configured one", () => {
    const state: Record<string, ProviderReadiness> = {
      aider: readiness(false),
      goose: readiness(true),
      claude: readiness(false),
    };
    expect(chooseDefaultProvider(providers, (n) => state[n])).toBe("goose");
    expect(chooseDefaultProvider(providers, () => readiness(false))).toBe(
      "aider",
    );
  });

  it("uses the first provider when none is flagged and handles an empty list", () => {
    expect(chooseDefaultProvider([], () => undefined)).toBeUndefined();
    expect(
      chooseDefaultProvider(
        [{ pluginName: "codex", isDefault: false }],
        () => undefined,
      ),
    ).toBe("codex");
  });
});
