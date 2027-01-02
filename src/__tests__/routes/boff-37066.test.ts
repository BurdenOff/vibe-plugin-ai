/**
 * BOFF-37066:
 * - Stop ends a background turn even when the provider does not stop (an
 *   OpenCode run waiting for a permission nobody answers), so the next
 *   message is accepted at once instead of 409 "A reply is still being
 *   written" until the agent restarts;
 * - a turn that ends late after such a Stop does not change the session;
 * - GET /turns/running tells the agent's update how many replies are being
 *   written, so it does not restart in the middle of one.
 */
import { describe, expect, it } from "bun:test";
import { createMockStorage } from "../helpers/mock-storage.js";
import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import {
  STOPPED_TURN_MESSAGE,
  createCancelRoutes,
} from "../../routes/cancel.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { CancelLog } from "../../services/partial-reply.js";
import { ReplyTurnStore } from "../../services/reply-turns.js";

type Chunk = { type: string; content: string };

/**
 * A provider whose first reply hangs until `finishFirst` is called and
 * ignores cancelRequest; later replies answer at once.
 */
function stuckProvider() {
  let calls = 0;
  let firstDone!: (value: { content: string }) => void;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const cancelled: string[] = [];
  const provider = {
    sendPrompt: async () => {
      throw new Error("sendPrompt must not be used when streaming exists");
    },
    streamPrompt: (
      _id: string,
      _prompt: string,
      _ctx: unknown,
      onChunk?: (c: Chunk) => void,
    ) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<{ content: string }>((resolve) => {
          onChunk?.({ type: "text", content: "Reading math.js..." });
          firstDone = resolve;
          started();
        });
      }
      onChunk?.({ type: "text", content: "second reply" });
      return Promise.resolve({ content: "second reply" });
    },
    cancelRequest: async (sessionId: string) => {
      cancelled.push(sessionId);
    },
  };
  return {
    provider,
    firstStarted,
    cancelled,
    finishFirst: (content: string) => firstDone({ content }),
  };
}

async function setup(provider: Record<string, unknown>) {
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  await Promise.all([sessionDb.hydrate(), logDb.hydrate()]);
  const session = await sessionDb.create({ name: "s", agentType: "fake" });
  let n = 0;
  const replyTurns = new ReplyTurnStore({ newId: () => `turn-${++n}` });
  const cancelLog = new CancelLog();
  const getAIProvider = (name: string) =>
    name === "fake" ? provider : undefined;
  const sessions = createSessionRoutes({
    sessionDb,
    logDb,
    getAIProvider,
    listAIProviders: () => [],
    replyTurns,
    cancelLog,
  });
  const cancel = createCancelRoutes({
    sessionDb,
    getAIProvider,
    cancelLog,
    replyTurns,
    stopGraceMs: 20,
  });
  return { sessions, cancel, session, sessionDb, logDb, replyTurns };
}

function post(path: string, body?: Record<string, unknown>) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
}

describe("Stop frees the session even when the provider does not stop (BOFF-37066)", () => {
  it("ends the stuck turn, accepts the next message at once and ignores the late result", async () => {
    const fake = stuckProvider();
    const { sessions, cancel, session, sessionDb, logDb, replyTurns } =
      await setup(fake.provider);

    const first = await sessions.handle(
      post(`/sessions/${session.id}/send`, {
        prompt: "fix math.js",
        background: true,
      }),
    );
    expect(first.status).toBe(202);
    const { turnId } = (await first.json()) as { turnId: string };
    await fake.firstStarted;

    const running = await cancel.handle(
      new Request("http://localhost/turns/running"),
    );
    expect(await running.json()).toEqual({ running: 1 });

    const stop = await cancel.handle(post(`/sessions/${session.id}/cancel`));
    expect(await stop.json()).toEqual({
      success: true,
      message: "Request cancelled",
      released: true,
    });
    expect(fake.cancelled).toEqual([session.id]);
    expect(replyTurns.activeTurnId(session.id)).toBeUndefined();
    expect(replyTurns.runningCount()).toBe(0);

    // The stopped turn reads as ended, with its text and a clear reason.
    const snap = replyTurns.read(session.id, turnId);
    expect(snap?.done).toBe(true);
    expect(snap?.status).toBe("failed");
    expect(snap?.text).toBe("Reading math.js...");
    expect(snap?.error).toBe(STOPPED_TURN_MESSAGE);
    expect(snap?.errorDetails).toEqual({ code: "TURN_STOPPED" });

    // The next message is accepted at once (was 409 TURN_IN_PROGRESS).
    const second = await sessions.handle(
      post(`/sessions/${session.id}/send`, {
        prompt: "again",
        background: true,
      }),
    );
    expect(second.status).toBe(202);
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);
    expect(sessionDb.getById(session.id)?.status).toBe("active");

    // Another turn is running when the first provider call finally ends.
    sessionDb.update(session.id, { status: "processing" });
    fake.finishFirst("late answer");
    await Bun.sleep(5);
    // The late result does not touch the session state or the stopped turn.
    expect(sessionDb.getById(session.id)?.status).toBe("processing");
    expect(replyTurns.read(session.id, turnId)?.error).toBe(
      STOPPED_TURN_MESSAGE,
    );
    // Its reply (the streamed text) is still kept in the log.
    const outputs = logDb
      .getBySession(session.id)
      .items.filter((l) => l.type === "output")
      .map((l) => l.content);
    expect(outputs).toContain("Reading math.js...");
  });

  it("does not end a turn whose provider stops within the grace time", async () => {
    let stop!: (err: Error) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const provider = {
      sendPrompt: async () => ({ content: "" }),
      streamPrompt: () =>
        new Promise<{ content: string }>((_resolve, reject) => {
          stop = reject;
          started();
        }),
      cancelRequest: async () => stop(new Error("The operation was aborted.")),
    };
    const { sessions, cancel, session, replyTurns } = await setup(provider);
    await sessions.handle(
      post(`/sessions/${session.id}/send`, { prompt: "x", background: true }),
    );
    await ready;
    const res = await cancel.handle(post(`/sessions/${session.id}/cancel`));
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.released).toBeUndefined();
    expect(replyTurns.runningCount()).toBe(0);
  });

  it("reports no running replies and no request when nothing runs", async () => {
    const { cancel, session } = await setup(stuckProvider().provider);
    const running = await cancel.handle(
      new Request("http://localhost/turns/running"),
    );
    expect(await running.json()).toEqual({ running: 0 });
    const res = await cancel.handle(post(`/sessions/${session.id}/cancel`));
    expect(await res.json()).toEqual({
      success: true,
      message: "No request in progress",
    });
  });

  it("answers 0 running replies without a turn store", async () => {
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    await sessionDb.hydrate();
    const cancel = createCancelRoutes({
      sessionDb,
      getAIProvider: () => undefined,
    });
    const running = await cancel.handle(
      new Request("http://localhost/turns/running"),
    );
    expect(await running.json()).toEqual({ running: 0 });
  });
});
