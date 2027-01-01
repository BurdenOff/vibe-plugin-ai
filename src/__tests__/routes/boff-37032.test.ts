/**
 * BOFF-37032:
 * - the provider list answers within a short wait on a loaded agent, marks
 *   providers whose status check is still running, and stores their answer
 *   when it arrives (the web app reads the list through a gateway that ends
 *   slow requests);
 * - a reply that was stopped, or that failed part-way, keeps the text it had
 *   in the session log, so it is still there after a reload.
 */
import { describe, expect, it } from "bun:test";
import { createPlugin } from "../../index.js";
import { createMockStorage } from "../helpers/mock-storage.js";
import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import { createCancelRoutes } from "../../routes/cancel.js";
import {
  PROVIDER_LIST_WAIT_MS,
  createSessionRoutes,
} from "../../routes/sessions.js";
import { createStreamRoutes } from "../../routes/stream.js";
import {
  CancelLog,
  recordIncompleteReply,
} from "../../services/partial-reply.js";
import { ReplyTurnStore } from "../../services/reply-turns.js";

type Chunk = { type: string; content: string };

interface ProviderRow {
  pluginName: string;
  installed?: boolean;
  ready?: boolean;
  statusChecking?: boolean;
  statusMessage?: string;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pluginApp(providers: Record<string, unknown>) {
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
          Object.keys(providers).map((pluginName, i) => ({
            pluginName,
            isDefault: i === 0,
          })),
      },
    },
  });
}

async function providerRows(
  app: { handle: (req: Request) => Promise<Response> },
  query = "",
): Promise<ProviderRow[]> {
  const res = await app.handle(
    new Request(`http://localhost/sessions/providers${query}`),
  );
  return ((await res.json()) as { providers: ProviderRow[] }).providers;
}

describe("provider list on a loaded agent (BOFF-37032)", () => {
  it("answers within the wait, says the check is running, then shows its answer", async () => {
    const gemini = deferred<{ installed: boolean; ready: boolean }>();
    const app = pluginApp({
      claude: {
        name: "claude",
        getMode: () => "cli",
        getReadiness: async () => ({ installed: true, ready: true }),
      },
      gemini: {
        name: "gemini",
        getMode: () => "cli",
        getReadiness: () => gemini.promise,
      },
    });
    const started = Date.now();
    const first = await providerRows(app, "?wait=50");
    expect(Date.now() - started).toBeLessThan(2_000);
    const claude = first.find((p) => p.pluginName === "claude");
    const slow = first.find((p) => p.pluginName === "gemini");
    expect(claude).toMatchObject({ installed: true, ready: true });
    expect(claude?.statusChecking).toBeUndefined();
    // Unknown, not "not installed".
    expect(slow?.statusChecking).toBe(true);
    expect(slow?.installed).toBeUndefined();
    expect(slow?.ready).toBeUndefined();

    gemini.resolve({ installed: true, ready: true });
    await Bun.sleep(0);
    const later = await providerRows(app, "?wait=50");
    const answered = later.find((p) => p.pluginName === "gemini");
    expect(answered).toMatchObject({ installed: true, ready: true });
    expect(answered?.statusChecking).toBeUndefined();
  });

  it("waits only a few seconds by default, well inside the gateway limit", () => {
    expect(PROVIDER_LIST_WAIT_MS).toBeGreaterThan(0);
    expect(PROVIDER_LIST_WAIT_MS).toBeLessThanOrEqual(5_000);
  });

  it("passes the wait to the status refresh and falls back on a bad value", async () => {
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const logDb = new LogDatabase(storage);
    const waits: Array<number | undefined> = [];
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      getAIProvider: () => undefined,
      listAIProviders: () => [],
      listAIProvidersWithStatus: async (options) => {
        waits.push(options?.waitMs);
        return [];
      },
    });
    await app.handle(new Request("http://localhost/sessions/providers"));
    await app.handle(
      new Request("http://localhost/providers?wait=20000&refresh=1"),
    );
    await app.handle(new Request("http://localhost/providers?wait=soon"));
    expect(waits).toEqual([
      PROVIDER_LIST_WAIT_MS,
      20_000,
      PROVIDER_LIST_WAIT_MS,
    ]);
  });
});

async function chatSetup(provider: Record<string, unknown>) {
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  await Promise.all([sessionDb.hydrate(), logDb.hydrate()]);
  const session = await sessionDb.create({ name: "s", agentType: "fake" });
  const replyTurns = new ReplyTurnStore({ newId: () => "turn-1" });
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
  const cancel = createCancelRoutes({ sessionDb, getAIProvider, cancelLog });
  const stream = createStreamRoutes({
    sessionDb,
    logDb,
    getAIProvider,
    cancelLog,
  });
  return {
    sessions,
    cancel,
    stream,
    session,
    sessionDb,
    logDb,
    replyTurns,
  };
}

/** A provider that streams what the test emits until it is stopped. */
function stoppableProvider() {
  let emit!: (c: Chunk) => void;
  let stop!: (err: Error) => void;
  const ready = deferred<void>();
  const provider = {
    sendPrompt: async () => {
      throw new Error("sendPrompt must not be used when streaming exists");
    },
    streamPrompt: (
      _id: string,
      _prompt: string,
      _ctx: unknown,
      onChunk?: (c: Chunk) => void,
    ) =>
      new Promise<{ content: string }>((_resolve, reject) => {
        emit = (c) => onChunk?.(c);
        stop = reject;
        ready.resolve();
      }),
    cancelRequest: async () => {
      stop(new Error("The operation was aborted."));
    },
  };
  return {
    provider,
    ready: ready.promise,
    emit: (c: Chunk) => emit(c),
    fail: (err: Error) => stop(err),
  };
}

function post(path: string, body?: Record<string, unknown>) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
}

describe("a reply that did not finish keeps its text (BOFF-37032)", () => {
  it("saves a stopped background reply as stopped, without an error", async () => {
    const fake = stoppableProvider();
    const { sessions, cancel, session, sessionDb, logDb, replyTurns } =
      await chatSetup(fake.provider);
    const res = await sessions.handle(
      post(`/sessions/${session.id}/send`, {
        prompt: "count to 600",
        background: true,
      }),
    );
    expect(res.status).toBe(202);
    await fake.ready;
    fake.emit({ type: "text", content: "1, 2, 3," });
    fake.emit({ type: "text", content: " 4," });

    const stopped = await cancel.handle(post(`/sessions/${session.id}/cancel`));
    expect(((await stopped.json()) as { success: boolean }).success).toBe(true);
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);

    const items = logDb.getBySession(session.id).items;
    const output = items.find((l) => l.type === "output");
    expect(output?.content).toBe("1, 2, 3, 4,");
    expect(output?.agentMetadata).toMatchObject({
      incomplete: true,
      stopReason: "cancelled",
    });
    expect(items.some((l) => l.type === "error")).toBe(false);
    // The session can take the next message.
    expect(sessionDb.getById(session.id)?.status).toBe("active");
  });

  it("keeps the text of a background reply that failed part-way, with the error", async () => {
    const fake = stoppableProvider();
    const { sessions, session, sessionDb, logDb, replyTurns } = await chatSetup(
      fake.provider,
    );
    await sessions.handle(
      post(`/sessions/${session.id}/send`, { prompt: "x", background: true }),
    );
    await fake.ready;
    fake.emit({ type: "text", content: "Part one" });
    fake.fail(new Error("connection reset"));
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);

    const items = logDb.getBySession(session.id).items;
    expect(
      items.map((l) => [l.type, l.content, l.agentMetadata.stopReason]),
    ).toEqual(
      expect.arrayContaining([
        ["output", "Part one", "error"],
        ["error", "connection reset", undefined],
      ]),
    );
    expect(sessionDb.getById(session.id)?.status).toBe("error");
  });

  it("saves no empty reply when nothing was written yet", async () => {
    const fake = stoppableProvider();
    const { sessions, cancel, session, logDb, replyTurns } = await chatSetup(
      fake.provider,
    );
    await sessions.handle(
      post(`/sessions/${session.id}/send`, { prompt: "x", background: true }),
    );
    await fake.ready;
    await cancel.handle(post(`/sessions/${session.id}/cancel`));
    while (replyTurns.activeTurnId(session.id)) await Bun.sleep(1);
    expect(
      logDb.getBySession(session.id).items.some((l) => l.type === "output"),
    ).toBe(false);
  });

  it("keeps the text of a stopped streamed reply as well", async () => {
    const fake = stoppableProvider();
    const { stream, cancel, session, sessionDb, logDb } = await chatSetup(
      fake.provider,
    );
    const res = await stream.handle(
      post(`/sessions/${session.id}/stream`, { prompt: "count" }),
    );
    const body = res.text();
    await fake.ready;
    fake.emit({ type: "text", content: "Once upon" });
    await cancel.handle(post(`/sessions/${session.id}/cancel`));
    expect(await body).toContain("event: error");

    const items = logDb.getBySession(session.id).items;
    const output = items.find((l) => l.type === "output");
    expect(output?.content).toBe("Once upon");
    expect(output?.agentMetadata).toMatchObject({
      incomplete: true,
      stopReason: "cancelled",
    });
    expect(items.some((l) => l.type === "error")).toBe(false);
    expect(sessionDb.getById(session.id)?.status).toBe("active");
  });
});

describe("CancelLog and recordIncompleteReply", () => {
  it("only counts a stop that came after the turn started, and forgets it", () => {
    let now = 100;
    const log = new CancelLog({ now: () => now });
    expect(log.since("s", 0)).toBe(false);
    log.note("s");
    expect(log.since("s", 100)).toBe(true);
    expect(log.since("s", 101)).toBe(false);
    now = 200;
    log.forget("s");
    expect(log.since("s", 0)).toBe(false);
  });

  it("writes nothing for whitespace and names the model when known", () => {
    const appended: unknown[] = [];
    const logDb = {
      append: (input: unknown) => {
        appended.push(input);
      },
    };
    expect(
      recordIncompleteReply(logDb, {
        sessionId: "s",
        text: "  \n",
        reason: "error",
      }),
    ).toBe(false);
    expect(
      recordIncompleteReply(logDb, {
        sessionId: "s",
        text: "abc",
        reason: "cancelled",
        model: "m1",
      }),
    ).toBe(true);
    expect(appended).toEqual([
      {
        sessionId: "s",
        type: "output",
        content: "abc",
        model: "m1",
        agentMetadata: { incomplete: true, stopReason: "cancelled" },
      },
    ]);
  });
});
