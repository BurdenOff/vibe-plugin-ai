/**
 * Background chat turns (BOFF-36183).
 *
 * The web app reaches the agent through the VibeControls gateway, which ends
 * a request after about 30 seconds. A reply that takes longer used to be lost
 * in the app although the agent finished it. With `background: true` on
 * `POST /sessions/:id/send` the agent answers at once with a turn id and runs
 * the provider on its own. The text is kept here as it arrives, so a client
 * can follow the turn with `GET /sessions/:id/turns/:turnId?after=<offset>`
 * and continue from the last character it has after a reload or a network
 * break. The reply is saved in the session log when the turn ends, whether
 * anybody is watching or not; that part is done by the caller's `run`.
 *
 * Turns live in memory only: a turn cannot outlive the agent process that
 * runs the provider. Finished turns are kept for `retentionMs` so that a
 * client that was away can still read the end of the reply; after that the
 * session log holds it.
 */

import { randomUUID } from "node:crypto";

export type ReplyTurnStatus = "running" | "completed" | "failed";

export interface ReplyTurnTokens {
  input?: number;
  output?: number;
}

/** What `run` hands back when the provider finished. */
export interface ReplyTurnResult {
  /** Full reply text. Used when the provider reported no chunks. */
  content: string;
  /** The provider's whole answer, returned to a client as `response`. */
  response: Record<string, unknown>;
}

interface ReplyTurnRecord {
  turnId: string;
  sessionId: string;
  status: ReplyTurnStatus;
  text: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  response?: Record<string, unknown>;
  error?: string;
  /** Extra fields for the client, such as a provider error code. */
  errorDetails?: Record<string, unknown>;
}

/** One read of a turn, starting at character `offset` of the reply. */
export interface ReplyTurnSnapshot {
  turnId: string;
  sessionId: string;
  status: ReplyTurnStatus;
  /** Characters of the reply the client already has; `text` starts here. */
  offset: number;
  /** Reply text from `offset` to the current end. */
  text: string;
  /** Length of the whole reply so far; the next read passes it as `after`. */
  length: number;
  done: boolean;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  /** The provider's whole answer, once the turn completed. */
  response?: Record<string, unknown>;
  tokens?: ReplyTurnTokens;
  model?: string;
  error?: string;
  errorDetails?: Record<string, unknown>;
}

export interface ReplyTurnStoreOptions {
  /** How long a finished turn stays readable. Default 15 minutes. */
  retentionMs?: number;
  /** Most turns kept at once (running turns are never dropped). Default 500. */
  maxTurns?: number;
  now?: () => number;
  newId?: () => string;
}

export class ReplyTurnBusyError extends Error {
  constructor(readonly activeTurnId: string) {
    super("A reply is still being written in this session");
    this.name = "ReplyTurnBusyError";
  }
}

/** A provider failure that carries fields for the client (code, nextStep). */
export class ReplyTurnFailure extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ReplyTurnFailure";
  }
}

/**
 * The fields a client can act on from a provider failure: the details of a
 * ReplyTurnFailure, or a string `code` and `nextStep` that provider plugins
 * put on their own errors (for example the Claude plugin's ClaudeApiError).
 * Undefined when there are none.
 */
export function providerErrorDetails(
  err: unknown,
): Record<string, unknown> | undefined {
  if (err instanceof ReplyTurnFailure) return err.details;
  if (err === null || typeof err !== "object") return undefined;
  const e = err as Record<string, unknown>;
  const details: Record<string, unknown> = {};
  // Provider codes look like CREDIT_EXHAUSTED; errno codes (ENOENT) and
  // Node's ERR_* codes are not meant for the person reading the chat.
  if (
    typeof e.code === "string" &&
    e.code.length <= 64 &&
    /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(e.code) &&
    !e.code.startsWith("ERR_")
  ) {
    details.code = e.code;
  }
  if (typeof e.nextStep === "string" && e.nextStep.trim()) {
    details.nextStep = e.nextStep.trim().slice(0, 500);
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function tokensOf(
  response: Record<string, unknown> | undefined,
): ReplyTurnTokens | undefined {
  if (!response) return undefined;
  const nested = response.tokens as Record<string, unknown> | undefined;
  const input =
    typeof nested?.input === "number"
      ? nested.input
      : typeof response.inputTokens === "number"
        ? response.inputTokens
        : undefined;
  const output =
    typeof nested?.output === "number"
      ? nested.output
      : typeof response.outputTokens === "number"
        ? response.outputTokens
        : undefined;
  if (input === undefined && output === undefined) return undefined;
  return { input, output };
}

export class ReplyTurnStore {
  private readonly turns = new Map<string, ReplyTurnRecord>();
  private readonly activeBySession = new Map<string, string>();
  private readonly retentionMs: number;
  private readonly maxTurns: number;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: ReplyTurnStoreOptions = {}) {
    this.retentionMs = options.retentionMs ?? 15 * 60_000;
    this.maxTurns = options.maxTurns ?? 500;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  /** The running turn of a session, if any. */
  activeTurnId(sessionId: string): string | undefined {
    return this.activeBySession.get(sessionId);
  }

  /**
   * Start a turn and run it without waiting. `run` gets an `append` callback
   * for text chunks and resolves with the final result (or rejects). The
   * returned promise settles when the turn has ended; callers normally do not
   * await it.
   */
  start(
    sessionId: string,
    run: (append: (text: string) => void) => Promise<ReplyTurnResult>,
  ): { turnId: string; done: Promise<void> } {
    const active = this.activeBySession.get(sessionId);
    if (active) throw new ReplyTurnBusyError(active);
    this.prune();
    const turnId = this.newId();
    const at = this.now();
    const record: ReplyTurnRecord = {
      turnId,
      sessionId,
      status: "running",
      text: "",
      startedAt: at,
      updatedAt: at,
    };
    this.turns.set(turnId, record);
    this.activeBySession.set(sessionId, turnId);

    const append = (text: string) => {
      if (record.status !== "running" || !text) return;
      record.text += text;
      record.updatedAt = this.now();
    };

    const done = (async () => {
      try {
        const result = await run(append);
        // A provider that reported no chunks (or fewer than its answer) still
        // ends with the full text.
        if (result.content && result.content.length >= record.text.length) {
          record.text = result.content;
        }
        record.response = result.response;
        record.status = "completed";
      } catch (err) {
        record.status = "failed";
        record.error =
          err instanceof Error ? err.message : "The reply could not be written";
        const details = providerErrorDetails(err);
        if (details) record.errorDetails = details;
      } finally {
        const end = this.now();
        record.finishedAt = end;
        record.updatedAt = end;
        if (this.activeBySession.get(sessionId) === turnId) {
          this.activeBySession.delete(sessionId);
        }
      }
    })();
    return { turnId, done };
  }

  /** Read a turn from character `after` on; undefined when unknown. */
  read(
    sessionId: string,
    turnId: string,
    after = 0,
  ): ReplyTurnSnapshot | undefined {
    this.prune();
    const record = this.turns.get(turnId);
    if (!record || record.sessionId !== sessionId) return undefined;
    return this.snapshot(record, after);
  }

  /**
   * The running turn of a session, or the newest one that ended within the
   * retention window; undefined when there is none.
   */
  latest(sessionId: string, after = 0): ReplyTurnSnapshot | undefined {
    this.prune();
    const active = this.activeBySession.get(sessionId);
    if (active) {
      const record = this.turns.get(active);
      if (record) return this.snapshot(record, after);
    }
    let newest: ReplyTurnRecord | undefined;
    for (const record of this.turns.values()) {
      if (record.sessionId !== sessionId) continue;
      if (!newest || record.startedAt >= newest.startedAt) newest = record;
    }
    return newest ? this.snapshot(newest, after) : undefined;
  }

  /**
   * Forget every turn of a session, running ones included (used when a
   * session is deleted). The deletion also cancels the provider request, so a
   * running turn ends soon after; its text must not stay readable by turn id
   * for the retention window once the session and its log are gone.
   */
  forgetSession(sessionId: string): void {
    for (const [id, record] of this.turns) {
      if (record.sessionId === sessionId) this.turns.delete(id);
    }
    this.activeBySession.delete(sessionId);
  }

  private snapshot(record: ReplyTurnRecord, after: number): ReplyTurnSnapshot {
    const length = record.text.length;
    const offset =
      Number.isFinite(after) && after > 0
        ? Math.min(Math.floor(after), length)
        : 0;
    const done = record.status !== "running";
    return {
      turnId: record.turnId,
      sessionId: record.sessionId,
      status: record.status,
      offset,
      text: record.text.slice(offset),
      length,
      done,
      startedAt: new Date(record.startedAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      ...(record.finishedAt
        ? { finishedAt: new Date(record.finishedAt).toISOString() }
        : {}),
      ...(record.response ? { response: record.response } : {}),
      ...(tokensOf(record.response)
        ? { tokens: tokensOf(record.response) }
        : {}),
      ...(typeof record.response?.model === "string"
        ? { model: record.response.model }
        : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.errorDetails ? { errorDetails: record.errorDetails } : {}),
    };
  }

  private prune(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, record] of this.turns) {
      if (record.status !== "running" && (record.finishedAt ?? 0) < cutoff) {
        this.turns.delete(id);
      }
    }
    if (this.turns.size < this.maxTurns) return;
    const finished = [...this.turns.values()]
      .filter((record) => record.status !== "running")
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const record of finished) {
      if (this.turns.size < this.maxTurns) break;
      this.turns.delete(record.turnId);
    }
  }
}
