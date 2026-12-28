/**
 * BOFF-23758: the Agent Trace-shaped Git note.
 */
import { describe, expect, it } from "bun:test";
import {
  TRACE_FORMAT_VERSION,
  formatTraceNote,
  parseTraceNote,
} from "../../services/commit-trace-format.js";

const base = {
  sha: "a".repeat(40),
  sessionId: "sess-1",
  laneId: "lane-1",
  agentId: "agent-9",
  vibeId: "vibe-3",
  harness: "claude",
  model: "claude-sonnet-4.5",
  committedAt: "2026-12-27T10:00:00+00:00",
  tracedAt: "2026-12-27T10:00:05.000Z",
  toolVersion: "2026.1227.1",
};

describe("formatTraceNote", () => {
  it("writes one JSON line in the Agent Trace shape", () => {
    const text = formatTraceNote(base);
    expect(text).not.toContain("\n");
    const rec = JSON.parse(text);
    expect(rec.version).toBe(TRACE_FORMAT_VERSION);
    expect(rec.vcs).toEqual({ type: "git", revision: base.sha });
    expect(rec.tool).toEqual({ name: "vibecontrols", version: "2026.1227.1" });
    expect(rec.contributor).toEqual({
      type: "ai",
      model_id: "claude-sonnet-4.5",
    });
    expect(rec.metadata.vibecontrols).toEqual({
      session_id: "sess-1",
      lane_id: "lane-1",
      agent_id: "agent-9",
      vibe_id: "vibe-3",
      harness: "claude",
      committed_at: base.committedAt,
    });
  });

  it("never writes free text: odd harness, model or ids are left out", () => {
    const text = formatTraceNote({
      ...base,
      harness: "my harness; rm -rf /",
      model: "fix the login bug please",
      agentId: "Alice's laptop",
      vibeId: null,
      toolVersion: undefined,
    });
    const rec = JSON.parse(text);
    expect(rec.contributor).toEqual({ type: "ai" });
    expect(rec.metadata.vibecontrols.harness).toBe("unknown");
    expect(rec.metadata.vibecontrols.agent_id).toBeUndefined();
    expect(rec.metadata.vibecontrols.vibe_id).toBeUndefined();
    expect(rec.tool).toEqual({ name: "vibecontrols" });
    expect(text).not.toContain("login");
    expect(text).not.toContain("Alice");
  });
});

describe("parseTraceNote", () => {
  it("reads back what was written", () => {
    expect(parseTraceNote(formatTraceNote(base))).toEqual({
      version: TRACE_FORMAT_VERSION,
      sha: base.sha,
      sessionId: "sess-1",
      laneId: "lane-1",
      agentId: "agent-9",
      vibeId: "vibe-3",
      harness: "claude",
      model: "claude-sonnet-4.5",
      committedAt: base.committedAt,
    });
  });

  it("returns null for notes it did not write", () => {
    expect(parseTraceNote("not json")).toBeNull();
    expect(parseTraceNote("null")).toBeNull();
    expect(parseTraceNote("{}")).toBeNull();
    expect(
      parseTraceNote(JSON.stringify({ version: "1", vcs: { revision: "x" } })),
    ).toBeNull();
    expect(
      parseTraceNote(
        JSON.stringify({
          version: "1",
          vcs: { revision: "x" },
          metadata: { vibecontrols: { session_id: "s" } },
        }),
      ),
    ).toEqual({
      version: "1",
      sha: "x",
      sessionId: "s",
      laneId: null,
      agentId: null,
      vibeId: null,
      harness: null,
      model: null,
      committedAt: null,
    });
  });
});
