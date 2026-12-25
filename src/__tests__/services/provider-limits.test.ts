/**
 * BOFF-23759: queued AI work waits for a provider usage limit to reset
 * instead of failing.
 */
import { afterEach, describe, expect, it, mock } from "bun:test";

import { DispatchedPromptDatabase } from "../../db/dispatched-prompts.js";
import { LogDatabase } from "../../db/logs.js";
import { QueueDatabase } from "../../db/queue.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createQueueRoutes } from "../../routes/queue.js";
import {
  backoffMs,
  detectProviderLimit,
  MAX_LIMIT_WAITS,
  MAX_RESET_WAIT_MS,
  parseResetTime,
  ProviderLimitError,
  ProviderPauses,
  providerFamily,
  RESET_MARGIN_MS,
  resumeTimeFor,
} from "../../services/provider-limits.js";
import { QueueProcessor } from "../../services/queue-processor.js";
import { createMockStorage } from "../helpers/mock-storage.js";

const NOW = new Date(2026, 11, 25, 10, 0, 0, 0); // local 10:00

describe("detectProviderLimit", () => {
  it("recognises the Claude Code epoch format and reads the reset", () => {
    const reset = Math.floor(NOW.getTime() / 1000) + 3600;
    const limit = detectProviderLimit(
      new Error(`Claude AI usage limit reached|${reset}`),
      "claude",
      NOW,
    );
    expect(limit?.resetAt?.getTime()).toBe(reset * 1000);
  });

  it("reads an epoch in milliseconds", () => {
    const reset = NOW.getTime() + 7_200_000;
    expect(parseResetTime(`usage limit reached|${reset}`, NOW)?.getTime()).toBe(
      reset,
    );
  });

  it("ignores an epoch that is already past and falls back", () => {
    const past = Math.floor(NOW.getTime() / 1000) - 60;
    expect(parseResetTime(`limit reached|${past}`, NOW)).toBeNull();
  });

  it("reads Codex relative waits", () => {
    const limit = detectProviderLimit(
      "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 13 minutes.",
      "codex",
      NOW,
    );
    expect(limit?.resetAt?.getTime()).toBe(
      NOW.getTime() + (2 * 60 + 13) * 60_000,
    );
  });

  it("reads OpenAI and Gemini second waits", () => {
    expect(
      detectProviderLimit(
        { message: "Rate limit reached for gpt-5. Please try again in 20s." },
        "codex",
        NOW,
      )?.resetAt?.getTime(),
    ).toBe(NOW.getTime() + 20_000);
    expect(
      detectProviderLimit(
        new Error(
          "429 RESOURCE_EXHAUSTED: Quota exceeded. Please retry in 34.5s",
        ),
        "gemini",
        NOW,
      )?.resetAt?.getTime(),
    ).toBe(NOW.getTime() + 34_500);
  });

  it("reads clock times, rolling to the next day when past", () => {
    const at2am = detectProviderLimit(
      new Error("5-hour limit reached ∙ resets 2am"),
      "claude",
      NOW,
    )?.resetAt;
    expect(at2am?.getDate()).toBe(26);
    expect(at2am?.getHours()).toBe(2);

    const at3pm = parseResetTime("You've hit your limit · resets 3pm", NOW);
    expect(at3pm?.getDate()).toBe(25);
    expect(at3pm?.getHours()).toBe(15);

    const at1530 = parseResetTime("Usage limit. Try again at 15:30.", NOW);
    expect(at1530?.getHours()).toBe(15);
    expect(at1530?.getMinutes()).toBe(30);

    const at12am = parseResetTime("limit reached, resets 12am", NOW);
    expect(at12am?.getHours()).toBe(0);
    const at12pm = parseResetTime("limit reached, resets 12pm", NOW);
    expect(at12pm?.getHours()).toBe(12);
  });

  it("leaves the reset unknown when no time is stated or it is not a time", () => {
    expect(
      detectProviderLimit(new Error("rate_limit_error"), "claude", NOW)
        ?.resetAt,
    ).toBeNull();
    expect(parseResetTime("limit reached, resets 7", NOW)).toBeNull();
    expect(parseResetTime("limit reached, resets 25:00", NOW)).toBeNull();
    expect(parseResetTime("limit reached, resets 13pm", NOW)).toBeNull();
    expect(parseResetTime("try again in a while", NOW)).toBeNull();
  });

  it("does not treat other errors as limits", () => {
    expect(
      detectProviderLimit(new Error("Session abc not found"), "claude", NOW),
    ).toBeNull();
    expect(
      detectProviderLimit(new Error("ENOENT: claude"), "claude", NOW),
    ).toBeNull();
    expect(detectProviderLimit(undefined, "claude", NOW)).toBeNull();
    expect(detectProviderLimit(42, "claude", NOW)).toBeNull();
    expect(detectProviderLimit({}, "claude", NOW)).toBeNull();
  });

  it("prefers a typed ProviderLimitError and its reset", () => {
    const resetAt = new Date(NOW.getTime() + 900_000);
    const err = new ProviderLimitError("claude", "Weekly limit used", resetAt);
    expect(err.code).toBe("PROVIDER_LIMIT");
    expect(err.name).toBe("ProviderLimitError");
    expect(err.provider).toBe("claude");
    const limit = detectProviderLimit(err, "claude", NOW);
    expect(limit?.resetAt).toEqual(resetAt);
    expect(limit?.message).toBe("Weekly limit used");
  });

  it("accepts a plain object with code PROVIDER_LIMIT and a string reset", () => {
    const limit = detectProviderLimit(
      { code: "PROVIDER_LIMIT", message: "", resetAt: "2026-12-26T00:00:00Z" },
      "opencode",
      NOW,
    );
    expect(limit?.resetAt?.toISOString()).toBe("2026-12-26T00:00:00.000Z");
    expect(limit?.message).toBe("Usage limit reached");

    const noReset = detectProviderLimit(
      { code: "PROVIDER_LIMIT", message: "try again in 5 minutes" },
      "opencode",
      NOW,
    );
    expect(noReset?.resetAt?.getTime()).toBe(NOW.getTime() + 300_000);
  });

  it("shortens long messages to one line", () => {
    const limit = detectProviderLimit(
      new Error(`Claude AI usage limit reached\n\n${"x".repeat(1000)}`),
      "claude",
      NOW,
    );
    expect(limit?.message.length).toBe(300);
    expect(limit?.message.includes("\n")).toBe(false);
    expect(limit?.message.endsWith("…")).toBe(true);
  });
});

describe("per-provider limit detection", () => {
  it("maps agent types and aliases to provider families", () => {
    expect(providerFamily("claude")).toBe("anthropic");
    expect(providerFamily("claude-code")).toBe("anthropic");
    expect(providerFamily("codex-cli")).toBe("openai");
    expect(providerFamily("openai-compat")).toBe("openai");
    expect(providerFamily("gemini-cli")).toBe("google");
    expect(providerFamily("opencode")).toBe("other");
    expect(providerFamily(undefined)).toBe("other");
  });

  it("matches a provider's wording only for that provider", () => {
    const gemini =
      "Quota exceeded for quota metric 'Generate Content API requests per minute'";
    expect(
      detectProviderLimit(new Error(gemini), "gemini", NOW),
    ).not.toBeNull();
    expect(detectProviderLimit(new Error(gemini), "claude", NOW)).toBeNull();
    const claude = "Claude AI usage limit reached|1767000000";
    expect(
      detectProviderLimit(new Error(claude), "claude", NOW),
    ).not.toBeNull();
    expect(detectProviderLimit(new Error(claude), "codex", NOW)).toBeNull();
    expect(
      detectProviderLimit(new Error("insufficient_quota"), "gemini", NOW),
    ).toBeNull();
  });

  it("treats a stated HTTP 429 as a limit for every provider", () => {
    for (const text of [
      "Request failed: HTTP 429",
      "HTTP/1.1 429 Too Many Requests",
      "status code 429",
      "status: 429",
      "429 Too Many Requests",
      "Too many requests, slow down",
    ]) {
      expect(
        detectProviderLimit(new Error(text), "opencode", NOW),
      ).not.toBeNull();
    }
  });

  it("does not take a bare 429 for a limit", () => {
    for (const text of [
      "TypeError at src/app.ts:429:12",
      "connect ECONNREFUSED 127.0.0.1:429",
      "Found 429 files to index",
      "error on line 429",
    ]) {
      expect(detectProviderLimit(new Error(text), "claude", NOW)).toBeNull();
      expect(detectProviderLimit(new Error(text), "opencode", NOW)).toBeNull();
    }
  });

  it("never takes context, token or turn limits for a usage limit", () => {
    const cases: Array<[string, string]> = [
      ["claude", "Prompt is too long: context window limit reached"],
      ["claude", "input length and max_tokens exceed context limit"],
      ["claude", "Reached max turns (25): limit reached"],
      ["codex", "This model's maximum context length is 128000 tokens"],
      ["codex", "context_length_exceeded: rate limit reached for gpt-5"],
      [
        "gemini",
        "The input token count exceeds the maximum number of tokens allowed",
      ],
      ["gemini", "Turn limit reached for this session"],
      ["opencode", "HTTP 429 maximum context length exceeded"],
    ];
    for (const [agentType, text] of cases) {
      expect(detectProviderLimit(new Error(text), agentType, NOW)).toBeNull();
    }
  });

  it("does not take generic limit wording for a usage limit", () => {
    for (const text of [
      "limit reached",
      "file size limit reached",
      "rate-limit middleware rejected the webhook",
      "usage limit",
    ]) {
      expect(detectProviderLimit(new Error(text), "opencode", NOW)).toBeNull();
    }
  });
});

describe("clock resets with a stated time zone", () => {
  // 10:00 UTC on 25 December 2026; Paris is UTC+1, Kolkata UTC+5:30.
  const UTC_NOW = new Date(Date.UTC(2026, 11, 25, 10, 0, 0));

  it("reads the clock in the zone the message names", () => {
    const at = parseResetTime(
      "You've hit your limit · resets 3pm (Europe/Paris)",
      UTC_NOW,
    );
    expect(at?.toISOString()).toBe("2026-12-25T14:00:00.000Z");
  });

  it("rolls to the next day in that zone when the time has passed there", () => {
    // 10:00 UTC is 15:30 in Kolkata, so 3pm Kolkata is tomorrow.
    const at = parseResetTime(
      "limit reached ∙ resets 3pm (Asia/Kolkata)",
      UTC_NOW,
    );
    expect(at?.toISOString()).toBe("2026-12-26T09:30:00.000Z");
  });

  it("reads UTC stated after the time", () => {
    expect(
      parseResetTime(
        "limit reached, resets 11:30am UTC",
        UTC_NOW,
      )?.toISOString(),
    ).toBe("2026-12-25T11:30:00.000Z");
  });

  it("handles a daylight-saving day", () => {
    // 29 March 2026: Paris moves from UTC+1 to UTC+2 during the night.
    const before = new Date(Date.UTC(2026, 2, 29, 0, 0, 0));
    expect(
      parseResetTime("resets 3pm (Europe/Paris)", before)?.toISOString(),
    ).toBe("2026-03-29T13:00:00.000Z");
  });

  it("leaves the reset unknown when the zone cannot be read", () => {
    expect(
      parseResetTime("resets 3pm (Mars/Olympus_Mons)", UTC_NOW),
    ).toBeNull();
  });
});

describe("resumeTimeFor and backoffMs", () => {
  it("waits for a stated reset plus a margin", () => {
    const resetAt = new Date(NOW.getTime() + 3_600_000);
    expect(resumeTimeFor({ resetAt, message: "" }, 1, NOW).getTime()).toBe(
      resetAt.getTime() + RESET_MARGIN_MS,
    );
  });

  it("caps a stated reset that is absurdly far away", () => {
    const resetAt = new Date(NOW.getTime() + 60 * 24 * 3_600_000);
    expect(resumeTimeFor({ resetAt, message: "" }, 1, NOW).getTime()).toBe(
      NOW.getTime() + MAX_RESET_WAIT_MS + RESET_MARGIN_MS,
    );
  });

  it("backs off 15, 30, 60, 120, 240 minutes when the reset is unknown", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((n) => backoffMs(n) / 60_000)).toEqual([
      15, 15, 30, 60, 120, 240, 240,
    ]);
    expect(
      resumeTimeFor({ resetAt: null, message: "" }, 2, NOW).getTime(),
    ).toBe(NOW.getTime() + 30 * 60_000);
  });
});

describe("ProviderPauses", () => {
  it("keeps the later of two pauses and drops expired ones", () => {
    let now = NOW.getTime();
    const pauses = new ProviderPauses(() => now);
    pauses.pause("claude", new Date(now + 60_000), "first");
    const kept = pauses.pause("claude", new Date(now + 30_000), "second");
    expect(kept.until).toBe(new Date(now + 60_000).toISOString());
    expect(kept.message).toBe("second");
    pauses.pause("codex", new Date(now + 10_000), "codex");
    expect(pauses.list().map((p) => p.provider)).toEqual(["codex", "claude"]);
    now += 20_000;
    expect(pauses.get("codex")).toBeNull();
    expect(pauses.list().map((p) => p.provider)).toEqual(["claude"]);
    expect(pauses.resume("claude")).toBe(true);
    expect(pauses.resume("claude")).toBe(false);
  });
});

async function setup(sendPrompt: (sessionId: string) => Promise<unknown>) {
  const storage = createMockStorage();
  const queueDb = new QueueDatabase(storage);
  const dispatchDb = new DispatchedPromptDatabase(storage);
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  await Promise.all([
    queueDb.hydrate(),
    dispatchDb.hydrate(),
    sessionDb.hydrate(),
    logDb.hydrate(),
  ]);
  const claude = await sessionDb.create({
    name: "Night run",
    agentType: "claude",
  });
  const codex = await sessionDb.create({ name: "Other", agentType: "codex" });
  const pauses = new ProviderPauses();
  const send = mock(sendPrompt);
  const processor = new QueueProcessor({
    queueDb,
    dispatchDb,
    sessionDb,
    logDb,
    pauses,
    getAIProvider: () => ({ sendPrompt: send }),
  });
  const queue = (sessionId: string, content: string) => {
    const dispatch = dispatchDb.create({ sessionId, content });
    return {
      dispatch,
      item: queueDb.enqueue({ dispatchedPromptId: dispatch.id, sessionId }),
    };
  };
  const app = createQueueRoutes({ queueDb, dispatchDb, sessionDb, pauses });
  return {
    queueDb,
    dispatchDb,
    sessionDb,
    logDb,
    pauses,
    processor,
    send,
    claude,
    codex,
    queue,
    app,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
}

describe("QueueProcessor on a provider limit", () => {
  let stop: (() => void) | null = null;
  afterEach(() => {
    stop?.();
    stop = null;
  });

  it("parks the item, holds the provider's other items and keeps others running", async () => {
    const ctx = await setup(async (sessionId) => {
      if (sessionId === claudeId) {
        throw new Error("Claude usage limit reached. Try again in 2 hours.");
      }
      return { content: "done" };
    });
    const claudeId = ctx.claude.id;
    const first = ctx.queue(ctx.claude.id, "one");
    const second = ctx.queue(ctx.claude.id, "two");
    const other = ctx.queue(ctx.codex.id, "three");
    ctx.processor.start(60_000);
    stop = () => ctx.processor.stop();
    await settle();

    // Only one claude prompt was tried; the other waits without a try.
    const claudeCalls = ctx.send.mock.calls.filter(([id]) => id === claudeId);
    expect(claudeCalls).toHaveLength(1);

    const parked = ctx.queueDb.getById(first.item.id)!;
    expect(parked.status).toBe("pending");
    expect(parked.attempts).toBe(0);
    expect(parked.limitWait?.provider).toBe("claude");
    expect(parked.limitWait?.waits).toBe(1);
    expect(Date.parse(parked.scheduledAt!)).toBeGreaterThan(
      Date.now() + 7_000_000,
    );
    expect(ctx.dispatchDb.getById(first.dispatch.id)?.status).toBe("queued");
    expect(ctx.sessionDb.getById(ctx.claude.id)?.status).toBe("active");

    expect(ctx.queueDb.getById(second.item.id)?.status).toBe("pending");
    expect(ctx.queueDb.getById(second.item.id)?.attempts).toBe(0);
    expect(ctx.queueDb.getById(other.item.id)?.status).toBe("completed");

    const logs = ctx.logDb.getBySession(ctx.claude.id);
    const text = JSON.stringify(logs);
    expect(text).toContain("Paused: the claude usage limit is used up");

    // The routes show the pause on both held items and list it.
    const listed = await ctx.app.handle(
      new Request("http://localhost/queue?status=pending"),
    );
    const body = (await listed.json()) as {
      items: Array<{
        id: string;
        waitingForLimit: { provider: string } | null;
      }>;
    };
    expect(body.items.map((i) => i.waitingForLimit?.provider)).toEqual([
      "claude",
      "claude",
    ]);
    const limits = await ctx.app.handle(
      new Request("http://localhost/queue/limits"),
    );
    expect(
      ((await limits.json()) as { pauses: unknown[] }).pauses,
    ).toHaveLength(1);

    // Resume now releases the parked item and lifts the pause.
    const resumed = await ctx.app.handle(
      new Request("http://localhost/queue/limits/claude/resume", {
        method: "POST",
      }),
    );
    expect(resumed.status).toBe(200);
    expect(((await resumed.json()) as { released: number }).released).toBe(1);
    expect(ctx.pauses.get("claude")).toBeNull();
    expect(ctx.queueDb.getById(first.item.id)?.scheduledAt).toBeNull();

    const again = await ctx.app.handle(
      new Request("http://localhost/queue/limits/claude/resume", {
        method: "POST",
      }),
    );
    expect(again.status).toBe(404);
  });

  it("fails an item for good after too many limit waits", async () => {
    const ctx = await setup(async () => {
      throw new Error("rate_limit_error");
    });
    const { item, dispatch } = ctx.queue(ctx.claude.id, "one");
    ctx.processor.start(60_000);
    stop = () => ctx.processor.stop();
    for (let i = 0; i <= MAX_LIMIT_WAITS; i++) {
      await settle();
      const now = ctx.queueDb.getById(item.id)!;
      if (now.status !== "pending") break;
      ctx.pauses.resume("claude");
      ctx.queueDb.releaseLimitWaits("claude");
    }
    const failed = ctx.queueDb.getById(item.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toContain(`${MAX_LIMIT_WAITS} times`);
    expect(ctx.dispatchDb.getById(dispatch.id)?.status).toBe("failed");
    expect(ctx.send.mock.calls).toHaveLength(MAX_LIMIT_WAITS + 1);
  });

  it("still fails ordinary errors the usual way", async () => {
    const ctx = await setup(async () => {
      throw new Error("model crashed");
    });
    const { item } = ctx.queue(ctx.claude.id, "one");
    ctx.processor.start(60_000);
    stop = () => ctx.processor.stop();
    await settle();
    const after = ctx.queueDb.getById(item.id)!;
    expect(after.limitWait ?? null).toBeNull();
    expect(after.lastError).toBe("model crashed");
    expect(ctx.pauses.list()).toHaveLength(0);
  });
});

describe("QueueDatabase limit helpers", () => {
  it("only parks processing items and clears the wait on success or retry", async () => {
    const queueDb = new QueueDatabase(createMockStorage());
    await queueDb.hydrate();
    const item = queueDb.enqueue({ dispatchedPromptId: "d", sessionId: "s" });
    const wait = {
      provider: "claude",
      until: new Date().toISOString(),
      message: "m",
    };
    expect(queueDb.parkForLimit(item.id, wait)).toBeNull();
    expect(queueDb.parkForLimit("missing", wait)).toBeNull();
    queueDb.markProcessing(item.id);
    expect(queueDb.parkForLimit(item.id, wait)?.limitWait?.waits).toBe(1);
    queueDb.markProcessing(item.id);
    queueDb.markCompleted(item.id);
    expect(queueDb.getById(item.id)?.limitWait).toBeNull();
    expect(queueDb.failNow("missing", "x")).toBe(false);
    expect(queueDb.failNow(item.id, "x")).toBe(true);
    expect(queueDb.retry(item.id)?.limitWait).toBeNull();
  });
});
