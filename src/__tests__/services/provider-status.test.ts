import { describe, expect, it } from "bun:test";
import {
  ProviderStatusTracker,
  STATUS_CHECK_TIMEOUT,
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

  it("times out a slow provider without holding the others, and does not call it missing", async () => {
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
    // Unknown, not "not installed" (BOFF-36504).
    expect(tracker.get("slow")).toBeUndefined();
    expect(tracker.get("fast")?.ready).toBe(true);
  });

  it("stores an answer that arrives after the timeout (BOFF-36504)", async () => {
    const tracker = new ProviderStatusTracker({ timeoutMs: 20 });
    let answer: (v: { ok: boolean; message?: string }) => void = () => {};
    const entry = {
      name: "cursor",
      provider: {
        healthCheck: () =>
          new Promise<{ ok: boolean; message?: string }>((r) => {
            answer = r;
          }),
      },
    };
    await tracker.refresh([entry]);
    expect(tracker.get("cursor")).toBeUndefined();
    answer({ ok: true, message: "Cursor CLI 2026.12" });
    await new Promise((r) => setTimeout(r, 0));
    expect(tracker.get("cursor")).toMatchObject({
      installed: true,
      ready: true,
      message: "Cursor CLI 2026.12",
    });
    expect(tracker.get("cursor")?.stale).toBeUndefined();
  });

  it("keeps the last known state when a later check is slow, and asks again (BOFF-36504)", async () => {
    let now = 1_000;
    let calls = 0;
    let slow = false;
    const tracker = new ProviderStatusTracker({
      ttlMs: 100,
      timeoutMs: 20,
      now: () => now,
    });
    const entry = {
      name: "gemini",
      provider: {
        getReadiness: () => {
          calls += 1;
          return slow
            ? new Promise<never>(() => {})
            : Promise.resolve({
                installed: true,
                ready: true,
                version: "0.74.1",
              });
        },
      },
    };
    await tracker.refresh([entry]);
    expect(tracker.get("gemini")).toMatchObject({
      ready: true,
      installed: true,
    });
    slow = true;
    now += 150;
    await tracker.refresh([entry]);
    expect(tracker.get("gemini")).toMatchObject({
      installed: true,
      ready: true,
      version: "0.74.1",
      stale: true,
    });
    // A stale state is asked again on the next refresh, within the TTL. The
    // hung check is shared until it is given up (3 x timeout).
    expect(calls).toBe(2);
    await tracker.refresh([entry]);
    expect(calls).toBe(2);
    now += 100;
    slow = false;
    await tracker.refresh([entry]);
    expect(calls).toBe(3);
    expect(tracker.get("gemini")?.stale).toBeUndefined();
  });

  it("does not let a given-up check overwrite a newer answer (BOFF-36504)", async () => {
    let now = 1_000;
    const answers: Array<(v: { ok: boolean; message?: string }) => void> = [];
    const tracker = new ProviderStatusTracker({
      ttlMs: 0,
      timeoutMs: 20,
      abandonAfterMs: 50,
      now: () => now,
    });
    const entry = {
      name: "cursor",
      provider: {
        healthCheck: () =>
          new Promise<{ ok: boolean; message?: string }>((r) => {
            answers.push(r);
          }),
      },
    };
    // First check hangs and is given up; a second one starts later.
    await tracker.refresh([entry]);
    now += 100;
    await tracker.refresh([entry]);
    expect(answers.length).toBe(2);
    // The newer check answers first, then the old one answers late.
    answers[1]?.({ ok: true, message: "Cursor CLI 2026.12" });
    await new Promise((r) => setTimeout(r, 0));
    answers[0]?.({ ok: false, message: "Cursor CLI not available" });
    await new Promise((r) => setTimeout(r, 0));
    expect(tracker.get("cursor")).toMatchObject({
      installed: true,
      ready: true,
      message: "Cursor CLI 2026.12",
    });
  });

  it("treats a provider's own STATUS_CHECK_TIMEOUT like a timeout, not like a missing tool", async () => {
    let first = true;
    const tracker = new ProviderStatusTracker({ ttlMs: 0 });
    const entry = {
      name: "cursor",
      provider: {
        healthCheck: async () => {
          if (first) {
            first = false;
            return { ok: true, message: "Cursor CLI 2026.12" };
          }
          throw Object.assign(new Error("did not answer --version in time"), {
            code: STATUS_CHECK_TIMEOUT,
          });
        },
      },
    };
    await tracker.refresh([entry]);
    await tracker.refresh([entry]);
    expect(tracker.get("cursor")).toMatchObject({
      installed: true,
      ready: true,
      stale: true,
    });
    const fresh = new ProviderStatusTracker();
    await fresh.refresh([{ ...entry }]);
    expect(fresh.get("cursor")).toBeUndefined();
  });

  it("returns after a short wait, says the check is running and marks it stale only after the timeout (BOFF-37032)", async () => {
    const tracker = new ProviderStatusTracker({ ttlMs: 0, timeoutMs: 60 });
    // Held in an object: TypeScript narrows a plain `let` assigned only inside
    // a callback to `null` at the call sites.
    const pending: {
      answer?: (r: { installed: boolean; ready: boolean }) => void;
    } = {};
    const answer = (r: { installed: boolean; ready: boolean }) =>
      pending.answer?.(r);
    const entry = {
      name: "gemini",
      provider: {
        getReadiness: () =>
          new Promise<{ installed: boolean; ready: boolean }>((r) => {
            pending.answer = r;
          }),
      },
    };
    // First answer, then a slow check.
    const first = tracker.refresh([entry], { waitMs: 5 });
    answer({ installed: true, ready: true });
    await first;
    expect(tracker.isChecking("gemini")).toBe(false);

    const started = Date.now();
    await tracker.refresh([entry], { waitMs: 5 });
    expect(Date.now() - started).toBeLessThan(50);
    expect(tracker.isChecking("gemini")).toBe(true);
    // Within the timeout the last answer stands, not yet marked stale.
    expect(tracker.get("gemini")?.stale).toBeUndefined();
    await Bun.sleep(90);
    expect(tracker.get("gemini")).toMatchObject({ ready: true, stale: true });
    answer({ installed: true, ready: false });
    await Bun.sleep(0);
    expect(tracker.isChecking("gemini")).toBe(false);
    expect(tracker.get("gemini")).toMatchObject({ ready: false });
  });

  it("never waits longer than its timeout, whatever the caller asks", async () => {
    const tracker = new ProviderStatusTracker({ timeoutMs: 20 });
    const started = Date.now();
    await tracker.refresh(
      [
        {
          name: "hung",
          provider: { getReadiness: () => new Promise<never>(() => {}) },
        },
      ],
      { waitMs: 10_000 },
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(tracker.isChecking("hung")).toBe(true);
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
