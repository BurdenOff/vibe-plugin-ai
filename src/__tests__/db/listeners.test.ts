/**
 * BOFF-23756: log append and session purge listeners used by the session
 * git tracker.
 */
import { describe, expect, it } from "bun:test";

import { LogDatabase } from "../../db/logs.js";
import { SessionDatabase } from "../../db/sessions.js";
import { createMockStorage } from "../helpers/mock-storage.js";

describe("LogDatabase.onAppend", () => {
  it("runs listeners after a write and survives a throwing listener", () => {
    const db = new LogDatabase(createMockStorage());
    const seen: string[] = [];
    db.onAppend(() => {
      throw new Error("listener bug");
    });
    db.onAppend((rec) => seen.push(`${rec.sessionId}:${rec.type}`));
    const rec = db.append({ sessionId: "s1", type: "output", content: "x" });
    expect(db.getById(rec.id)).not.toBeNull();
    expect(seen).toEqual(["s1:output"]);
  });

  it("does not run listeners for a purged session", () => {
    const db = new LogDatabase(createMockStorage());
    const seen: string[] = [];
    db.onAppend((rec) => seen.push(rec.sessionId));
    db.markSessionPurged("gone");
    db.append({ sessionId: "gone", type: "output", content: "x" });
    expect(seen).toEqual([]);
  });
});

describe("SessionDatabase.onPurge", () => {
  it("tells listeners which session was purged", async () => {
    const db = new SessionDatabase(createMockStorage());
    const s = await db.create({ name: "n", agentType: "claude" });
    const purged: string[] = [];
    db.onPurge((id) => purged.push(id));
    expect(await db.purge(s.id)).toBe(true);
    expect(purged).toEqual([s.id]);
  });
});
