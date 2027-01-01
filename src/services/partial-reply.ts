/**
 * Keep the text of a reply that did not finish (BOFF-37032).
 *
 * When the user pressed Stop, or the provider failed part-way, the chat
 * showed the text written so far, but only an error was saved in the session
 * log. After a reload the reply was gone and only the user's message was
 * left. The text written so far is now saved as an output entry marked
 * `incomplete`, with the reason, before the error entry.
 */

import type { CreateLogInput } from "../db/logs.js";

export type IncompleteReason = "cancelled" | "error";

/**
 * When each session was last asked to stop. The cancel route notes it; a
 * turn that ends in an error after it started is a stopped reply, not a
 * failure of the provider.
 */
export class CancelLog {
  private readonly cancelledAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /** The user asked to stop the running request of a session. */
  note(sessionId: string): void {
    this.cancelledAt.set(sessionId, this.now());
  }

  /** Whether the session was asked to stop at or after `since`. */
  since(sessionId: string, since: number): boolean {
    const at = this.cancelledAt.get(sessionId);
    return at !== undefined && at >= since;
  }

  /** Drop what is known about a session (it was deleted). */
  forget(sessionId: string): void {
    this.cancelledAt.delete(sessionId);
  }
}

/**
 * Save the text a reply had when it ended without finishing. Nothing is
 * saved when there is no text (whitespace only counts as none).
 */
export function recordIncompleteReply(
  logDb: { append: (input: CreateLogInput) => unknown },
  input: {
    sessionId: string;
    text: string;
    reason: IncompleteReason;
    model?: string;
  },
): boolean {
  if (!input.text.trim()) return false;
  logDb.append({
    sessionId: input.sessionId,
    type: "output",
    content: input.text,
    ...(input.model ? { model: input.model } : {}),
    agentMetadata: { incomplete: true, stopReason: input.reason },
  });
  return true;
}
