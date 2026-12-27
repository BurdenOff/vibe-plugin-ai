/**
 * BOFF-33913: POST /sessions/:id/stream with providers that implement the
 * plugin SDK's callback `streamPrompt` (every released provider plugin) and
 * with the older iterator form.
 */
import { describe, expect, it } from "bun:test";
import { createMockStorage } from "../helpers/mock-storage.js";
import { SessionDatabase } from "../../db/sessions.js";
import { LogDatabase } from "../../db/logs.js";
import { createStreamRoutes, runProviderStream } from "../../routes/stream.js";

type Chunk = { type: string; content: string };

async function setup(provider: Record<string, unknown>) {
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const logDb = new LogDatabase(storage);
  await Promise.all([sessionDb.hydrate(), logDb.hydrate()]);
  const session = await sessionDb.create({ name: "s", agentType: "fake" });
  const app = createStreamRoutes({
    sessionDb,
    logDb,
    getAIProvider: (name) => (name === "fake" ? provider : undefined),
  });
  return { app, session, sessionDb };
}

function events(
  body: string,
): Array<{ event: string; data: Record<string, unknown> }> {
  return body
    .split("\n\n")
    .filter((block) => block.trim())
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
      const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "{}");
      return { event, data };
    });
}

async function stream(app: ReturnType<typeof createStreamRoutes>, id: string) {
  const res = await app.handle(
    new Request(`http://localhost/sessions/${id}/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "count" }),
    }),
  );
  return { res, list: events(await res.text()) };
}

describe("POST /sessions/:id/stream (BOFF-33913)", () => {
  it("streams the chunks of a callback provider and ends with done", async () => {
    const provider = {
      streamPrompt: async (
        _id: string,
        _prompt: string,
        _ctx: unknown,
        onChunk?: (c: Chunk) => void,
      ) => {
        for (const piece of ["1 ", "2 ", "3"])
          onChunk?.({ type: "text", content: piece });
        onChunk?.({ type: "done", content: "" });
        return { content: "1 2 3" };
      },
    };
    const { app, session, sessionDb } = await setup(provider);
    const { res, list } = await stream(app, session.id);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(
      list.filter((e) => e.event === "chunk").map((e) => e.data["content"]),
    ).toEqual(["1 ", "2 ", "3"]);
    expect(list.at(-1)).toEqual({ event: "done", data: { content: "1 2 3" } });
    expect(list.some((e) => e.event === "error")).toBe(false);
    expect(sessionDb.getById(session.id)?.status).toBe("active");
  });

  it("reports a failing callback provider once, with its message", async () => {
    const provider = {
      streamPrompt: async (
        _id: string,
        _prompt: string,
        _ctx: unknown,
        onChunk?: (c: Chunk) => void,
      ) => {
        onChunk?.({ type: "error", content: "OpenRouter refused the API key" });
        throw new Error("OpenRouter refused the API key");
      },
    };
    const { app, session, sessionDb } = await setup(provider);
    const { list } = await stream(app, session.id);
    expect(list).toEqual([
      { event: "error", data: { error: "OpenRouter refused the API key" } },
    ]);
    expect(sessionDb.getById(session.id)?.status).toBe("error");
  });

  it("still accepts the iterator form", async () => {
    const provider = {
      streamPrompt: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "text", content: "a" };
          yield { type: "text", content: "b" };
        },
      }),
    };
    const { app, session } = await setup(provider);
    const { list } = await stream(app, session.id);
    expect(list.map((e) => e.event)).toEqual(["chunk", "chunk", "done"]);
    expect(list.at(-1)?.data).toEqual({ content: "ab" });
  });

  it("uses the resolved content when a callback provider sent no text chunk", async () => {
    const seen: Chunk[] = [];
    const text = await runProviderStream(
      async () => ({ content: "whole reply" }),
      "id",
      "p",
      undefined,
      (c) => seen.push(c),
    );
    expect(text).toBe("whole reply");
    expect(seen).toEqual([]);
  });
});
