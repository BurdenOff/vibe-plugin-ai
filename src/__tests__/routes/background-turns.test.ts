/**
 * BOFF-36183: POST /sessions/:id/send with `background: true` answers at once
 * and writes the reply on its own; GET /sessions/:id/turns/... follows it.
 */
import { describe, expect, it } from "bun:test";
import { createMockStorage } from "../helpers/mock-storage.js";
import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { ReplyTurnStore } from "../../services/reply-turns.js";

type Chunk = { type: string; content: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setup(provider: Record<string, unknown>) {
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  await Promise.all([sessionDb.hydrate(), logDb.hydrate()]);
  const session = await sessionDb.create({ name: "s", agentType: "fake" });
  let n = 0;
  const replyTurns = new ReplyTurnStore({ newId: () => `turn-${++n}` });
  const app = createSessionRoutes({
    sessionDb,
    logDb,
    getAIProvider: (name) => (name === "fake" ? provider : undefined),
    listAIProviders: () => [],
    replyTurns,
  });
  return { app, session, sessionDb, logDb, replyTurns };
}

async function send(
  app: ReturnType<typeof createSessionRoutes>,
  id: string,
  body: Record<string, unknown>,
) {
  const res = await app.handle(
    new Request(`http://localhost/sessions/${id}/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

async function get(app: ReturnType<typeof createSessionRoutes>, path: string) {
  const res = await app.handle(new Request(`http://localhost${path}`));
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

describe("background chat turns (BOFF-36183)", () => {
  it("answers at once, streams chunks and saves the reply when it ends", async () => {
    const gate = deferred<void>();
    let emit!: (c: Chunk) => void;
    const provider = {
      sendPrompt: async () => {
        throw new Error("sendPrompt must not be used when streaming exists");
      },
      streamPrompt: async (
        _id: string,
        _prompt: string,
        _ctx: unknown,
        onChunk?: (c: Chunk) => void,
      ) => {
        emit = (c) => onChunk?.(c);
        await gate.promise;
        return { content: "Hello world", model: "m1", outputTokens: 2 };
      },
    };
    const { app, session, sessionDb, logDb, replyTurns } =
      await setup(provider);

    const started = await send(app, session.id, {
      prompt: "hi",
      background: true,
    });
    expect(started.status).toBe(202);
    expect(started.json).toEqual({
      background: true,
      turnId: "turn-1",
      sessionId: session.id,
      status: "running",
    });
    expect(sessionDb.getById(session.id)?.status).toBe("processing");

    // Let the provider start, then report two chunks.
    await Bun.sleep(0);
    emit({ type: "text", content: "Hello" });
    emit({ type: "tool_use", content: "ignored" });
    let turn = await get(app, `/sessions/${session.id}/turns/turn-1?after=0`);
    expect(turn.status).toBe(200);
    expect(turn.json.text).toBe("Hello");
    expect(turn.json.done).toBe(false);

    emit({ type: "text", content: " world" });
    turn = await get(app, `/sessions/${session.id}/turns/turn-1?after=5`);
    expect(turn.json.text).toBe(" world");
    expect(turn.json.length).toBe(11);

    // While it runs, the active route finds it and a second turn is refused.
    const active = await get(app, `/sessions/${session.id}/turns/active`);
    expect((active.json.turn as Record<string, unknown>).turnId).toBe("turn-1");
    const busy = await send(app, session.id, {
      prompt: "again",
      background: true,
    });
    expect(busy.status).toBe(409);
    expect(busy.json.code).toBe("TURN_IN_PROGRESS");
    expect(busy.json.turnId).toBe("turn-1");
    // An older client that sends without `background` is refused as well.
    const busySync = await send(app, session.id, { prompt: "again" });
    expect(busySync.status).toBe(409);
    expect(busySync.json.code).toBe("TURN_IN_PROGRESS");

    gate.resolve();
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);

    turn = await get(app, `/sessions/${session.id}/turns/turn-1?after=11`);
    expect(turn.json.status).toBe("completed");
    expect(turn.json.done).toBe(true);
    expect(turn.json.model).toBe("m1");
    expect(sessionDb.getById(session.id)?.status).toBe("active");
    const logs = logDb
      .getBySession(session.id)
      .items.map((l) => [l.type, l.content]);
    expect(logs).toContainEqual(["input", "hi"]);
    expect(logs).toContainEqual(["output", "Hello world"]);
  });

  it("runs a provider without streaming in the background too", async () => {
    const provider = {
      sendPrompt: async () => ({ content: "done", model: "m2" }),
    };
    const { app, session, replyTurns, logDb } = await setup(provider);
    const started = await send(app, session.id, {
      prompt: "x",
      background: true,
    });
    expect(started.status).toBe(202);
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);
    const turn = await get(app, `/sessions/${session.id}/turns/turn-1`);
    expect(turn.json.text).toBe("done");
    expect(turn.json.status).toBe("completed");
    expect(
      logDb.getBySession(session.id).items.some((l) => l.type === "output"),
    ).toBe(true);
  });

  it("records a failed background turn in the turn and the log", async () => {
    const provider = {
      sendPrompt: async () => {
        throw new Error("Your credit balance is too low");
      },
    };
    const { app, session, sessionDb, replyTurns, logDb } =
      await setup(provider);
    await send(app, session.id, { prompt: "x", background: true });
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);
    const turn = await get(app, `/sessions/${session.id}/turns/turn-1`);
    expect(turn.json.status).toBe("failed");
    expect(turn.json.error).toBe("Your credit balance is too low");
    expect(sessionDb.getById(session.id)?.status).toBe("error");
    expect(
      logDb
        .getBySession(session.id)
        .items.some((l) => l.type === "error" && l.content.includes("credit")),
    ).toBe(true);
  });

  it("re-creates a lost provider session and retries once", async () => {
    let calls = 0;
    let created = 0;
    const provider = {
      createSession: async () => {
        created += 1;
      },
      sendPrompt: async () => {
        calls += 1;
        if (calls === 1) throw new Error("Session not found");
        return { content: "recovered" };
      },
    };
    const { app, session, replyTurns } = await setup(provider);
    await send(app, session.id, { prompt: "x", background: true });
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);
    const turn = await get(app, `/sessions/${session.id}/turns/turn-1`);
    expect(turn.json.text).toBe("recovered");
    expect(created).toBe(1);
  });

  it("does not retry after part of the reply was written", async () => {
    let calls = 0;
    const provider = {
      createSession: async () => {},
      sendPrompt: async () => ({ content: "unused" }),
      streamPrompt: async (
        _id: string,
        _prompt: string,
        _ctx: unknown,
        onChunk?: (c: Chunk) => void,
      ) => {
        calls += 1;
        onChunk?.({ type: "text", content: "first part " });
        throw new Error("Session not found");
      },
    };
    const { app, session, replyTurns } = await setup(provider);
    await send(app, session.id, { prompt: "x", background: true });
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);
    const turn = await get(app, `/sessions/${session.id}/turns/turn-1`);
    expect(calls).toBe(1);
    expect(turn.json.status).toBe("failed");
    expect(turn.json.text).toBe("first part ");
  });

  it("keeps the present answer when background is not asked for", async () => {
    const provider = {
      sendPrompt: async () => ({ content: "sync reply", model: "m3" }),
    };
    const { app, session } = await setup(provider);
    const res = await send(app, session.id, { prompt: "x" });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ content: "sync reply", model: "m3" });
  });

  it("answers 404 for an unknown turn or session", async () => {
    const { app, session } = await setup({ sendPrompt: async () => ({}) });
    expect((await get(app, `/sessions/${session.id}/turns/nope`)).status).toBe(
      404,
    );
    expect((await get(app, `/sessions/missing/turns/active`)).status).toBe(404);
    const none = await get(app, `/sessions/${session.id}/turns/active`);
    expect(none.json).toEqual({ turn: null });
  });

  it("passes a provider error's code and next step on, in both modes", async () => {
    const providerError = () =>
      Object.assign(new Error("Claude could not answer: no credit left."), {
        code: "CREDIT_EXHAUSTED",
        nextStep: "Add credit in the Claude Console.",
      });
    const provider = {
      sendPrompt: async () => {
        throw providerError();
      },
    };
    const { app, session } = await setup(provider);

    const sync = await send(app, session.id, { prompt: "hi" });
    expect(sync.status).toBe(500);
    expect(sync.json).toEqual({
      error: "Claude could not answer: no credit left.",
      code: "CREDIT_EXHAUSTED",
      nextStep: "Add credit in the Claude Console.",
    });

    const started = await send(app, session.id, {
      prompt: "hi",
      background: true,
    });
    expect(started.status).toBe(202);
    const turnId = started.json.turnId as string;
    let turn: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      turn = (await get(app, `/sessions/${session.id}/turns/${turnId}`)).json;
      if (turn.done) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(turn.status).toBe("failed");
    expect(turn.error).toBe("Claude could not answer: no credit left.");
    expect(turn.errorDetails).toEqual({
      code: "CREDIT_EXHAUSTED",
      nextStep: "Add credit in the Claude Console.",
    });
  });
});
