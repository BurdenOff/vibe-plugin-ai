/**
 * BOFF-25859: AI tool activity events sent from vibe-plugin-ai.
 */
import { describe, expect, it } from "bun:test";

import {
  ActivityReporter,
  buildEventInput,
  CREATE_AI_TOOL_EVENT_MUTATION,
  FINISH_AI_TOOL_EVENT_MUTATION,
  responseUsage,
  sessionAttentionFields,
  trackActivity,
  type ActivityHostServices,
} from "../../services/activity-events.js";
import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { createMockStorage } from "../helpers/mock-storage.js";

interface Sent {
  query: string;
  variables?: Record<string, unknown>;
}

function makeHost(
  options: {
    errors?: Array<{ message: string }>;
    throws?: string;
    configured?: boolean;
    agentId?: string | null;
  } = {},
) {
  const sent: Sent[] = [];
  const warnings: string[] = [];
  const host: ActivityHostServices = {
    async workspaceQuery<T>(
      query: string,
      variables?: Record<string, unknown>,
    ) {
      sent.push({ query, variables });
      if (options.throws) throw new Error(options.throws);
      return { data: {} as T, errors: options.errors };
    },
    isGatewayConfigured: () => options.configured ?? true,
    getAgentRecordId: async () =>
      options.agentId === undefined ? "agent-1" : options.agentId,
    logger: {
      warn: (_s, msg) => warnings.push(msg),
      debug: () => {},
    },
  };
  return { host, sent, warnings };
}

/** Let fire-and-forget deliveries (several awaits deep) settle. */
const flush = () => new Promise((r) => setTimeout(r, 10));

const base = {
  agentType: "claude",
  sessionId: "s-1",
  sessionName: "Refactor",
  origin: "chat" as const,
  runId: "run-1",
};

describe("buildEventInput", () => {
  it("carries ids, usage and a shortened error, never prompt text", () => {
    const input = buildEventInput("agent-1", {
      ...base,
      eventType: "task.failed",
      model: "sonnet",
      durationMs: 12.6,
      inputTokens: 5,
      outputTokens: -1,
      error: `line one\n${"x".repeat(500)}`,
      queueItemId: "q-1",
    });
    expect(input).toMatchObject({
      agentId: "agent-1",
      source: "claude",
      eventType: "task.failed",
    });
    const payload = input["payload"] as Record<string, unknown>;
    expect(payload).toMatchObject({
      sessionId: "s-1",
      sessionName: "Refactor",
      origin: "chat",
      runId: "run-1",
      model: "sonnet",
      durationMs: 13,
      inputTokens: 5,
      queueItemId: "q-1",
    });
    expect(payload["outputTokens"]).toBeUndefined();
    expect((payload["error"] as string).length).toBe(300);
    expect(payload["error"]).not.toContain("\n");
  });
});

describe("needs-you fields (BOFF-23749)", () => {
  it("reads the permission mode and creator from the session config", () => {
    expect(
      sessionAttentionFields({
        permissionMode: "plan",
        createdByUserId: " user-1 ",
      }),
    ).toEqual({ permissionMode: "plan", sessionOwnerId: "user-1" });
  });

  it("lets the turn override win and ignores unknown or oversized values", () => {
    expect(
      sessionAttentionFields({ permissionMode: "plan" }, "acceptEdits"),
    ).toEqual({ permissionMode: "acceptEdits" });
    expect(
      sessionAttentionFields({
        permissionMode: "yolo",
        createdByUserId: "x".repeat(256),
      }),
    ).toEqual({});
    expect(sessionAttentionFields(undefined)).toEqual({});
    expect(sessionAttentionFields({ createdByUserId: "  " })).toEqual({});
  });

  it("puts them in the payload", () => {
    const input = buildEventInput("agent-1", {
      ...base,
      eventType: "task.completed",
      permissionMode: "plan",
      sessionOwnerId: "user-1",
    });
    expect(input["payload"]).toMatchObject({
      permissionMode: "plan",
      sessionOwnerId: "user-1",
    });
  });
});

describe("ActivityReporter", () => {
  it("sends createAiToolEvent with the agent record id", async () => {
    const { host, sent } = makeHost();
    const reporter = new ActivityReporter(() => host, { env: {} });
    await reporter.report({ ...base, eventType: "task.started" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.query).toBe(CREATE_AI_TOOL_EVENT_MUTATION);
    expect(
      (sent[0]!.variables!["input"] as Record<string, unknown>)["agentId"],
    ).toBe("agent-1");
  });

  it("does nothing when disabled, unpaired or without a gateway", async () => {
    const off = makeHost();
    await new ActivityReporter(() => off.host, {
      env: { VIBE_AI_ACTIVITY_EVENTS: "off" },
    }).report({ ...base, eventType: "task.started" });
    expect(off.sent).toHaveLength(0);

    const noGateway = makeHost({ configured: false });
    await new ActivityReporter(() => noGateway.host, { env: {} }).report({
      ...base,
      eventType: "task.started",
    });
    expect(noGateway.sent).toHaveLength(0);

    const noAgent = makeHost({ agentId: null });
    await new ActivityReporter(() => noAgent.host, { env: {} }).report({
      ...base,
      eventType: "task.started",
    });
    expect(noAgent.sent).toHaveLength(0);

    await new ActivityReporter(() => null, { env: {} }).report({
      ...base,
      eventType: "task.started",
    });
  });

  it("pauses after the workspace refuses an event, then resumes", async () => {
    let now = 1_000;
    const { host, sent, warnings } = makeHost({
      errors: [{ message: "Quota exceeded for vibecontrols.ai.tool_sessions" }],
    });
    const reporter = new ActivityReporter(() => host, {
      env: {},
      now: () => now,
      pauseMs: 60_000,
    });
    await reporter.report({ ...base, eventType: "task.started" });
    await reporter.report({ ...base, eventType: "task.completed" });
    expect(sent).toHaveLength(1);
    expect(warnings[0]).toContain("paused");
    now += 61_000;
    await reporter.report({ ...base, eventType: "task.completed" });
    expect(sent).toHaveLength(2);
  });

  it("swallows transport errors without pausing", async () => {
    const { host, sent } = makeHost({ throws: "socket hang up" });
    const reporter = new ActivityReporter(() => host, { env: {} });
    await reporter.report({ ...base, eventType: "task.started" });
    await reporter.report({ ...base, eventType: "task.completed" });
    expect(sent).toHaveLength(2);
  });

  it("drops reports beyond the pending limit", async () => {
    const sent: Sent[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host: ActivityHostServices = {
      async workspaceQuery<T>(query: string) {
        sent.push({ query });
        await gate;
        return { data: {} as T };
      },
      getAgentRecordId: async () => "agent-1",
    };
    const reporter = new ActivityReporter(() => host, {
      env: {},
      maxPending: 1,
    });
    const first = reporter.report({ ...base, eventType: "task.started" });
    await reporter.report({ ...base, eventType: "task.completed" });
    release();
    await first;
    expect(sent).toHaveLength(1);
  });
});

describe("finishing a run", () => {
  function idHost(finishErrors?: Array<{ message: string }>) {
    const sent: Sent[] = [];
    const host: ActivityHostServices = {
      async workspaceQuery<T>(
        query: string,
        variables?: Record<string, unknown>,
      ) {
        sent.push({ query, variables });
        if (query === FINISH_AI_TOOL_EVENT_MUTATION) {
          return {
            data: { finishAiToolEvent: { id: "evt-2" } } as T,
            errors: finishErrors,
          };
        }
        return { data: { createAiToolEvent: { id: "evt-1" } } as T };
      },
      getAgentRecordId: async () => "agent-1",
    };
    return { host, sent };
  }

  it("links the end to the started event with finishAiToolEvent", async () => {
    const { host, sent } = idHost();
    const reporter = new ActivityReporter(() => host, { env: {} });
    const finish = trackActivity(reporter, {
      agentType: "claude",
      sessionId: "s",
      origin: "chat",
    });
    finish({ response: { outputTokens: 3 } });
    await flush();
    expect(sent.map((s) => s.query)).toEqual([
      CREATE_AI_TOOL_EVENT_MUTATION,
      FINISH_AI_TOOL_EVENT_MUTATION,
    ]);
    const input = sent[1]!.variables!["input"] as Record<string, unknown>;
    expect(input).toMatchObject({
      startedEventId: "evt-1",
      agentId: "agent-1",
      eventType: "task.completed",
    });
    expect((input["payload"] as Record<string, unknown>)["outputTokens"]).toBe(
      3,
    );
  });

  it("records the end on its own when the service has no finishAiToolEvent", async () => {
    const { host, sent } = idHost([
      { message: 'Cannot query field "finishAiToolEvent" on type "Mutation".' },
    ]);
    const reporter = new ActivityReporter(() => host, { env: {} });
    const id = await reporter.finish(Promise.resolve("evt-1"), {
      ...base,
      eventType: "task.failed",
      error: "boom",
    });
    expect(id).toBe("evt-1");
    expect(sent.map((s) => s.query)).toEqual([
      FINISH_AI_TOOL_EVENT_MUTATION,
      CREATE_AI_TOOL_EVENT_MUTATION,
    ]);
  });

  it("pauses on a refused finish and survives transport errors", async () => {
    const refused = idHost([{ message: "Forbidden" }]);
    const reporter = new ActivityReporter(() => refused.host, { env: {} });
    expect(
      await reporter.finish(Promise.resolve("evt-1"), {
        ...base,
        eventType: "task.completed",
      }),
    ).toBeNull();
    // paused: nothing more is sent
    expect(
      await reporter.report({ ...base, eventType: "task.started" }),
    ).toBeNull();
    expect(refused.sent).toHaveLength(1);

    const broken: ActivityHostServices = {
      async workspaceQuery() {
        throw new Error("socket hang up");
      },
      getAgentRecordId: async () => "agent-1",
    };
    expect(
      await new ActivityReporter(() => broken, { env: {} }).finish(
        Promise.resolve("evt-1"),
        { ...base, eventType: "task.completed" },
      ),
    ).toBeNull();
    expect(
      await new ActivityReporter(() => null, { env: {} }).finish(
        Promise.resolve("evt-1"),
        { ...base, eventType: "task.completed" },
      ),
    ).toBeNull();
  });
});

describe("trackActivity", () => {
  it("reports started then completed with usage from the response", async () => {
    const { host, sent } = makeHost();
    const reporter = new ActivityReporter(() => host, { env: {} });
    let t = 100;
    const finish = trackActivity(
      reporter,
      { agentType: "claude", sessionId: "s", origin: "queue", model: "a" },
      () => t,
    );
    t = 250;
    finish({ response: { model: "b", inputTokens: 1, outputTokens: 2 } });
    finish({ error: new Error("ignored second call") });
    await flush();
    const types = sent.map(
      (s) => (s.variables!["input"] as Record<string, unknown>)["eventType"],
    );
    expect(types).toEqual(["task.started", "task.completed"]);
    const done = (sent[1]!.variables!["input"] as Record<string, unknown>)[
      "payload"
    ] as Record<string, unknown>;
    expect(done).toMatchObject({
      model: "b",
      durationMs: 150,
      inputTokens: 1,
      outputTokens: 2,
    });
    const started = (sent[0]!.variables!["input"] as Record<string, unknown>)[
      "payload"
    ] as Record<string, unknown>;
    expect(started["runId"]).toBe(done["runId"]);
  });

  it("reports failures and is a no-op without a reporter", async () => {
    const { host, sent } = makeHost();
    const reporter = new ActivityReporter(() => host, { env: {} });
    trackActivity(reporter, {
      agentType: "codex",
      sessionId: "s",
      origin: "chat",
    })({ error: "plain string" });
    await flush();
    expect(
      (sent[1]!.variables!["input"] as Record<string, unknown>)["eventType"],
    ).toBe("task.failed");
    trackActivity(undefined, {
      agentType: "x",
      sessionId: "s",
      origin: "chat",
    })({});
  });

  it("responseUsage ignores non-objects and bad numbers", () => {
    expect(responseUsage(null)).toEqual({});
    expect(responseUsage({ model: 1, inputTokens: Number.NaN })).toEqual({
      model: undefined,
      inputTokens: undefined,
      outputTokens: undefined,
      durationMs: undefined,
    });
  });
});

describe("send route reports activity", () => {
  it("emits started and completed for a successful prompt, failed for an error", async () => {
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);
    const session = await sessionDb.create({
      name: "n",
      agentType: "claude",
      config: { createdByUserId: "user-1" },
    });
    const { host, sent } = makeHost();
    const reporter = new ActivityReporter(() => host, { env: {} });
    let fail = false;
    const provider = {
      async sendPrompt() {
        if (fail) throw new Error("model overloaded");
        return { content: "hi", model: "m", outputTokens: 2 };
      },
    };
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      getAIProvider: () => provider,
      listAIProviders: () => [],
      activity: reporter,
    });
    const send = () =>
      app.handle(
        new Request(`http://localhost/sessions/${session.id}/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "secret prompt text" }),
        }),
      );
    await send();
    fail = true;
    await send();
    await flush();
    const types = sent.map(
      (s) => (s.variables!["input"] as Record<string, unknown>)["eventType"],
    );
    expect(types).toEqual([
      "task.started",
      "task.completed",
      "task.started",
      "task.failed",
    ]);
    expect(JSON.stringify(sent)).not.toContain("secret prompt text");
    // BOFF-23749: the creator travels with every event so the workspace can alert them.
    for (const s of sent) {
      const payload = (s.variables!["input"] as Record<string, unknown>)[
        "payload"
      ] as Record<string, unknown>;
      expect(payload["sessionOwnerId"]).toBe("user-1");
    }
  });
});
