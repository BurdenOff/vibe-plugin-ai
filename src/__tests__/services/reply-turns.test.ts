/**
 * BOFF-36183: the in-memory store behind background chat turns.
 */
import { describe, expect, it } from "bun:test";
import {
  ReplyTurnBusyError,
  ReplyTurnFailure,
  ReplyTurnStore,
  providerErrorDetails,
} from "../../services/reply-turns.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function store(now = { t: 1_000 }) {
  let n = 0;
  return {
    now,
    turns: new ReplyTurnStore({
      now: () => now.t,
      newId: () => `turn-${++n}`,
      retentionMs: 60_000,
    }),
  };
}

describe("ReplyTurnStore (BOFF-36183)", () => {
  it("keeps chunks as they arrive and reads from an offset", async () => {
    const { turns } = store();
    const gate = deferred<void>();
    let push!: (text: string) => void;
    const { turnId, done } = turns.start("s1", async (append) => {
      push = append;
      await gate.promise;
      return { content: "Hello world", response: { content: "Hello world" } };
    });
    expect(turnId).toBe("turn-1");
    push("Hello");
    let snap = turns.read("s1", turnId, 0);
    expect(snap?.text).toBe("Hello");
    expect(snap?.length).toBe(5);
    expect(snap?.done).toBe(false);
    expect(snap?.status).toBe("running");

    push(" world");
    snap = turns.read("s1", turnId, 5);
    expect(snap?.offset).toBe(5);
    expect(snap?.text).toBe(" world");
    expect(snap?.length).toBe(11);

    gate.resolve();
    await done;
    snap = turns.read("s1", turnId, 11);
    expect(snap?.status).toBe("completed");
    expect(snap?.done).toBe(true);
    expect(snap?.text).toBe("");
    expect(snap?.response).toEqual({ content: "Hello world" });
    expect(turns.activeTurnId("s1")).toBeUndefined();
  });

  it("uses the final text when the provider reported no chunks", async () => {
    const { turns } = store();
    const { turnId, done } = turns.start("s1", async () => ({
      content: "whole reply",
      response: {
        content: "whole reply",
        model: "m1",
        inputTokens: 3,
        outputTokens: 4,
      },
    }));
    await done;
    const snap = turns.read("s1", turnId);
    expect(snap?.text).toBe("whole reply");
    expect(snap?.model).toBe("m1");
    expect(snap?.tokens).toEqual({ input: 3, output: 4 });
  });

  it("records a failure with its message and details", async () => {
    const { turns } = store();
    const { turnId, done } = turns.start("s1", async (append) => {
      append("partial");
      throw new ReplyTurnFailure("Your credit balance is too low", {
        code: "CREDIT_EXHAUSTED",
      });
    });
    await done;
    const snap = turns.read("s1", turnId);
    expect(snap?.status).toBe("failed");
    expect(snap?.done).toBe(true);
    expect(snap?.text).toBe("partial");
    expect(snap?.error).toBe("Your credit balance is too low");
    expect(snap?.errorDetails).toEqual({ code: "CREDIT_EXHAUSTED" });
  });

  it("refuses a second turn in the same session while one runs", async () => {
    const { turns } = store();
    const gate = deferred<void>();
    const first = turns.start("s1", async () => {
      await gate.promise;
      return { content: "a", response: {} };
    });
    expect(() =>
      turns.start("s1", async () => ({ content: "b", response: {} })),
    ).toThrow(ReplyTurnBusyError);
    // Another session is not affected.
    const other = turns.start("s2", async () => ({
      content: "c",
      response: {},
    }));
    await other.done;
    gate.resolve();
    await first.done;
    const again = turns.start("s1", async () => ({
      content: "d",
      response: {},
    }));
    await again.done;
    expect(turns.read("s1", again.turnId)?.text).toBe("d");
  });

  it("finds the running turn, then the newest finished one", async () => {
    const { turns, now } = store();
    const first = turns.start("s1", async () => ({
      content: "one",
      response: {},
    }));
    await first.done;
    now.t += 10;
    const gate = deferred<void>();
    const second = turns.start("s1", async (append) => {
      append("tw");
      await gate.promise;
      return { content: "two", response: {} };
    });
    expect(turns.latest("s1")?.turnId).toBe(second.turnId);
    expect(turns.latest("s1", 1)?.text).toBe("w");
    gate.resolve();
    await second.done;
    expect(turns.latest("s1")?.turnId).toBe(second.turnId);
    expect(turns.latest("nope")).toBeUndefined();
  });

  it("does not show a turn under another session id", async () => {
    const { turns } = store();
    const { turnId, done } = turns.start("s1", async () => ({
      content: "x",
      response: {},
    }));
    await done;
    expect(turns.read("s2", turnId)).toBeUndefined();
  });

  it("drops finished turns after the retention window and on forget", async () => {
    const { turns, now } = store();
    const a = turns.start("s1", async () => ({ content: "a", response: {} }));
    await a.done;
    now.t += 61_000;
    expect(turns.read("s1", a.turnId)).toBeUndefined();

    const b = turns.start("s1", async () => ({ content: "b", response: {} }));
    await b.done;
    turns.forgetSession("s1");
    expect(turns.read("s1", b.turnId)).toBeUndefined();
  });

  it("forgets a running turn of a deleted session as well", async () => {
    const { turns } = store();
    let finish: (() => void) | undefined;
    const running = turns.start(
      "s1",
      (append) =>
        new Promise((resolve) => {
          append("partial");
          finish = () => resolve({ content: "partial and more", response: {} });
        }),
    );
    turns.forgetSession("s1");
    expect(turns.read("s1", running.turnId)).toBeUndefined();
    expect(turns.activeTurnId("s1")).toBeUndefined();
    expect(turns.latest("s1")).toBeUndefined();
    finish?.();
    await running.done;
    expect(turns.read("s1", running.turnId)).toBeUndefined();
  });

  it("clamps offsets outside the reply", async () => {
    const { turns } = store();
    const { turnId, done } = turns.start("s1", async () => ({
      content: "abc",
      response: {},
    }));
    await done;
    expect(turns.read("s1", turnId, 99)?.text).toBe("");
    expect(turns.read("s1", turnId, 99)?.offset).toBe(3);
    expect(turns.read("s1", turnId, -5)?.text).toBe("abc");
  });

  it("keeps at most maxTurns finished turns", async () => {
    let n = 0;
    const turns = new ReplyTurnStore({ maxTurns: 2, newId: () => `t${++n}` });
    for (const session of ["a", "b", "c"]) {
      await turns.start(session, async () => ({
        content: session,
        response: {},
      })).done;
    }
    expect(turns.read("a", "t1")).toBeUndefined();
    expect(turns.read("c", "t3")?.text).toBe("c");
  });
});

describe("providerErrorDetails", () => {
  it("keeps the code and next step a provider plugin puts on its error", async () => {
    const err = Object.assign(new Error("Claude could not answer"), {
      code: "CREDIT_EXHAUSTED",
      nextStep: "  Add credit.  ",
    });
    expect(providerErrorDetails(err)).toEqual({
      code: "CREDIT_EXHAUSTED",
      nextStep: "Add credit.",
    });

    const { turns } = store();
    const { turnId, done } = turns.start("s1", async () => {
      throw err;
    });
    await done;
    expect(turns.read("s1", turnId)?.errorDetails).toEqual({
      code: "CREDIT_EXHAUSTED",
      nextStep: "Add credit.",
    });
  });

  it("ignores errno and Node codes, and errors without details", () => {
    expect(
      providerErrorDetails(Object.assign(new Error("x"), { code: "ENOENT" })),
    ).toBeUndefined();
    expect(
      providerErrorDetails(
        Object.assign(new Error("x"), { code: "ERR_INVALID_ARG_TYPE" }),
      ),
    ).toBeUndefined();
    expect(providerErrorDetails(new Error("plain"))).toBeUndefined();
    expect(providerErrorDetails("text")).toBeUndefined();
    expect(providerErrorDetails(null)).toBeUndefined();
  });

  it("returns the details of a ReplyTurnFailure as they are", () => {
    expect(
      providerErrorDetails(new ReplyTurnFailure("m", { code: "X_Y", a: 1 })),
    ).toEqual({ code: "X_Y", a: 1 });
  });
});

describe("ReplyTurnStore stop and running count (BOFF-37066)", () => {
  type Result = { content: string; response: Record<string, unknown> };

  it("counts running turns over all sessions", async () => {
    const { turns } = store();
    const a = deferred<Result>();
    const b = deferred<Result>();
    const ta = turns.start("s1", () => a.promise);
    turns.start("s2", () => b.promise);
    expect(turns.runningCount()).toBe(2);
    a.resolve({ content: "a", response: {} });
    await ta.done;
    expect(turns.runningCount()).toBe(1);
  });

  it("waitForEnd is true at once without a turn, true when it ends and false on timeout", async () => {
    const { turns } = store();
    expect(await turns.waitForEnd("none", 10)).toBe(true);
    const gate = deferred<Result>();
    turns.start("s1", () => gate.promise);
    expect(await turns.waitForEnd("s1", 5)).toBe(false);
    const waiting = turns.waitForEnd("s1", 1_000);
    gate.resolve({ content: "done", response: {} });
    expect(await waiting).toBe(true);
  });

  it("release ends a running turn with the reason, keeps its text and ignores the late result", async () => {
    const { turns } = store();
    const gate = deferred<Result>();
    let released: boolean | undefined;
    const { turnId, done } = turns.start("s1", (append, turn) => {
      append("partial");
      return gate.promise.then((r) => {
        released = turn.released;
        return r;
      });
    });
    expect(turns.release("s1", "Stopped.")).toBe(true);
    expect(turns.activeTurnId("s1")).toBeUndefined();
    expect(turns.read("s1", turnId)).toMatchObject({
      status: "failed",
      done: true,
      text: "partial",
      error: "Stopped.",
      errorDetails: { code: "TURN_STOPPED" },
    });
    // A new turn may start right away.
    turns.start("s1", () => new Promise<Result>(() => {}));
    gate.resolve({
      content: "late full answer",
      response: { content: "late" },
    });
    await done;
    expect(released).toBe(true);
    expect(turns.read("s1", turnId)).toMatchObject({
      status: "failed",
      text: "partial",
      error: "Stopped.",
    });
    // The new turn is still the running one.
    expect(turns.activeTurnId("s1")).toBe("turn-2");
  });

  it("a released turn that fails late keeps the stop reason", async () => {
    const { turns } = store();
    const gate = deferred<Result>();
    const { turnId, done } = turns.start("s1", () => gate.promise);
    turns.release("s1", "Stopped.");
    gate.reject(new Error("aborted"));
    await done;
    expect(turns.read("s1", turnId)?.error).toBe("Stopped.");
  });

  it("release without a running turn is false", () => {
    const { turns } = store();
    expect(turns.release("s1", "Stopped.")).toBe(false);
  });
});
