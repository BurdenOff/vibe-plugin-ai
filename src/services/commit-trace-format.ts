/**
 * The Git note written for a traced commit (BOFF-23758).
 *
 * The note follows the shape of Agent Trace (https://agent-trace.dev,
 * version 0.1.0, a request for comments): a trace record with a version,
 * a timestamp, the revision it describes, the tool that wrote it and an AI
 * contributor with its model. The format is a draft, so everything that
 * knows its field names sits in this file: when Agent Trace changes, only
 * {@link formatTraceNote} and {@link parseTraceNote} change.
 *
 * What a note never holds: prompt text, code, file contents, user names,
 * machine names or the remote URL. Only opaque ids, the harness, the model
 * and the time.
 */

/** The Git notes ref traced commits are annotated under. */
export const TRACE_NOTES_REF = "refs/notes/vibecontrols";

/** The trace format and version written, for readers that branch on it. */
export const TRACE_FORMAT_VERSION = "0.1.0";

export interface TraceNoteInput {
  /** The commit the note is attached to. */
  sha: string;
  /** Opaque VibeControls ids; never a name. */
  sessionId: string;
  laneId: string;
  agentId?: string | null;
  vibeId?: string | null;
  /** The harness that ran the session ("claude", "codex", ...). */
  harness: string;
  /** The model the session used, when known. */
  model?: string | null;
  /** When the commit was made (committer date), ISO 8601. */
  committedAt: string;
  /** When the note was written, ISO 8601. */
  tracedAt: string;
  /** Version of this plugin, written as the tool version. */
  toolVersion?: string;
}

/** What a reader needs back from a note. */
export interface ParsedTraceNote {
  version: string;
  sha: string;
  sessionId: string;
  laneId: string | null;
  agentId: string | null;
  vibeId: string | null;
  harness: string | null;
  model: string | null;
  committedAt: string | null;
}

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const LABEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/;

function safeId(v: string | null | undefined): string | null {
  return typeof v === "string" && ID_RE.test(v) ? v : null;
}

/** Harness and model names are labels, never free text. */
function safeLabel(v: string | null | undefined): string | null {
  return typeof v === "string" && LABEL_RE.test(v) ? v : null;
}

/**
 * Build the note text (one JSON object on one line). Fields that are not
 * plain ids or labels are left out rather than written, so free text can
 * never reach a note by accident.
 */
export function formatTraceNote(input: TraceNoteInput): string {
  const record = {
    version: TRACE_FORMAT_VERSION,
    timestamp: input.tracedAt,
    vcs: { type: "git", revision: input.sha },
    tool: {
      name: "vibecontrols",
      ...(input.toolVersion ? { version: input.toolVersion } : {}),
    },
    contributor: {
      type: "ai",
      ...(safeLabel(input.model) ? { model_id: safeLabel(input.model) } : {}),
    },
    metadata: {
      vibecontrols: {
        session_id: safeId(input.sessionId),
        lane_id: safeId(input.laneId),
        ...(safeId(input.agentId) ? { agent_id: safeId(input.agentId) } : {}),
        ...(safeId(input.vibeId) ? { vibe_id: safeId(input.vibeId) } : {}),
        harness: safeLabel(input.harness) ?? "unknown",
        committed_at: input.committedAt,
      },
    },
  };
  return JSON.stringify(record);
}

/** Read a note written by {@link formatTraceNote}; null for anything else. */
export function parseTraceNote(text: string): ParsedTraceNote | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const vcs = rec["vcs"] as Record<string, unknown> | undefined;
  const meta = (rec["metadata"] as Record<string, unknown> | undefined)?.[
    "vibecontrols"
  ] as Record<string, unknown> | undefined;
  const contributor = rec["contributor"] as Record<string, unknown> | undefined;
  const sha = typeof vcs?.["revision"] === "string" ? vcs["revision"] : null;
  const sessionId = safeId(meta?.["session_id"] as string | undefined);
  if (!sha || !sessionId || typeof rec["version"] !== "string") return null;
  return {
    version: rec["version"],
    sha,
    sessionId,
    laneId: safeId(meta?.["lane_id"] as string | undefined),
    agentId: safeId(meta?.["agent_id"] as string | undefined),
    vibeId: safeId(meta?.["vibe_id"] as string | undefined),
    harness: safeLabel(meta?.["harness"] as string | undefined),
    model: safeLabel(contributor?.["model_id"] as string | undefined),
    committedAt:
      typeof meta?.["committed_at"] === "string" ? meta["committed_at"] : null,
  };
}
