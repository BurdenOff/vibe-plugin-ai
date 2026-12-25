/**
 * AI tool activity events (BOFF-25859).
 *
 * Every prompt that runs through VibeControls on this agent (chat send,
 * stream, prompt dispatch and the queue) reports `task.started` with the
 * `createAiToolEvent` mutation and then `task.completed` or `task.failed`
 * with `finishAiToolEvent`, which names the started event. The web app
 * lists them on AI → Activity.
 *
 * Plan limits: a run counts once against `vibecontrols.ai.tool_sessions`
 * (the started event). The finishing event is not metered, because the
 * workspace accepts exactly one finish per started event. When the started
 * event was not recorded (gateway briefly unreachable), the finish falls
 * back to `createAiToolEvent`, which is metered like any other event.
 *
 * Privacy: events carry no prompt or response text. They carry the
 * provider, session id and name, model, duration, token counts and, for
 * failures, a shortened error message.
 *
 * "Needs you" (BOFF-23749): the events also carry the session's permission
 * mode (a turn run in `plan` mode ends with a plan waiting for review) and
 * the id of the person who created the session, so the workspace can tell
 * that person when a long turn finishes, fails or leaves a plan. The
 * workspace checks that person may reach this agent and falls back to the
 * agent's owner otherwise.
 *
 * Delivery is fire-and-forget: a slow or failing gateway never delays or
 * fails the prompt. Pending reports are bounded; when the workspace
 * refuses events (quota reached, no permission) the reporter pauses for a
 * while instead of retrying every prompt. Set `VIBE_AI_ACTIVITY_EVENTS=off`
 * on the agent to stop sending them.
 */

export const CREATE_AI_TOOL_EVENT_MUTATION = `mutation VibePluginAiCreateAiToolEvent($input: CreateAiToolEventInput!) {
  createAiToolEvent(input: $input) { id }
}`;

export const FINISH_AI_TOOL_EVENT_MUTATION = `mutation VibePluginAiFinishAiToolEvent($input: FinishAiToolEventInput!) {
  finishAiToolEvent(input: $input) { id }
}`;

export type ActivityEventType =
  "task.started" | "task.completed" | "task.failed";

/** Where the prompt came from inside VibeControls. */
export type ActivityOrigin = "chat" | "stream" | "dispatch" | "queue";

export interface ActivityEventInput {
  eventType: ActivityEventType;
  /** Provider plugin / AI tool, e.g. "claude", "codex". */
  agentType: string;
  sessionId: string;
  sessionName?: string;
  origin: ActivityOrigin;
  /** Correlates the started and finished events of one prompt. */
  runId: string;
  model?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
  queueItemId?: string;
  /** Permission mode the turn ran in ("plan" ends with a plan for review). */
  permissionMode?: string;
  /** Id of the person who created the session (session config `createdByUserId`). */
  sessionOwnerId?: string;
}

const PERMISSION_MODES = new Set(["plan", "acceptEdits", "fullAuto"]);
const MAX_ID_LENGTH = 255;

/**
 * The "Needs you" fields of a session (BOFF-23749): its permission mode (an
 * override for this turn wins over the stored one) and its creator.
 */
export function sessionAttentionFields(
  config: Record<string, unknown> | undefined,
  permissionModeOverride?: string,
): Pick<ActivityEventInput, "permissionMode" | "sessionOwnerId"> {
  const fields: Pick<ActivityEventInput, "permissionMode" | "sessionOwnerId"> =
    {};
  const mode = permissionModeOverride ?? config?.["permissionMode"];
  if (typeof mode === "string" && PERMISSION_MODES.has(mode)) {
    fields.permissionMode = mode;
  }
  const owner = config?.["createdByUserId"];
  if (
    typeof owner === "string" &&
    owner.trim() &&
    owner.length <= MAX_ID_LENGTH
  ) {
    fields.sessionOwnerId = owner.trim();
  }
  return fields;
}

/** The slice of the host surface the reporter needs. */
export interface ActivityHostServices {
  workspaceQuery?<T = Record<string, unknown>>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<{ data?: T; errors?: Array<{ message: string }> }>;
  isGatewayConfigured?(): boolean;
  getAgentRecordId?(): Promise<string | null>;
  logger?: {
    warn?: (source: string, msg: string) => void;
    debug?: (source: string, msg: string) => void;
  };
}

export interface ActivityReporterOptions {
  /** Most reports waiting for delivery; newer ones are dropped beyond it. */
  maxPending?: number;
  /** How long to stop reporting after the workspace refuses an event. */
  pauseMs?: number;
  /** Clock, for tests. */
  now?: () => number;
  /** Environment, for tests. */
  env?: Record<string, string | undefined>;
}

const SOURCE = "ai-activity";
const MAX_ERROR_LENGTH = 300;
const DEFAULT_MAX_PENDING = 100;
const DEFAULT_PAUSE_MS = 10 * 60 * 1000;

/** Errors that will not go away by retrying the next prompt. */
const REFUSAL_PATTERNS = [
  /quota/i,
  /limit/i,
  /forbidden/i,
  /not authori[sz]ed/i,
  /permission/i,
  /unauthenticated/i,
  /not found/i,
];

function isDisabled(env: Record<string, string | undefined>): boolean {
  const value = env["VIBE_AI_ACTIVITY_EVENTS"]?.trim().toLowerCase();
  return value === "off" || value === "false" || value === "0";
}

function shorten(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_ERROR_LENGTH
    ? `${oneLine.slice(0, MAX_ERROR_LENGTH - 1)}…`
    : oneLine;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Build the GraphQL input for one event. Exported for tests. */
export function buildEventInput(
  agentRecordId: string,
  event: ActivityEventInput,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    sessionId: event.sessionId,
    origin: event.origin,
    runId: event.runId,
  };
  if (event.sessionName) payload["sessionName"] = event.sessionName;
  if (event.model) payload["model"] = event.model;
  const durationMs = finiteNumber(event.durationMs);
  if (durationMs !== undefined) payload["durationMs"] = Math.round(durationMs);
  const inputTokens = finiteNumber(event.inputTokens);
  if (inputTokens !== undefined) payload["inputTokens"] = inputTokens;
  const outputTokens = finiteNumber(event.outputTokens);
  if (outputTokens !== undefined) payload["outputTokens"] = outputTokens;
  if (event.error) payload["error"] = shorten(event.error);
  if (event.queueItemId) payload["queueItemId"] = event.queueItemId;
  if (event.permissionMode) payload["permissionMode"] = event.permissionMode;
  if (event.sessionOwnerId) payload["sessionOwnerId"] = event.sessionOwnerId;

  return {
    agentId: agentRecordId,
    source: event.agentType,
    eventType: event.eventType,
    payload,
  };
}

export class ActivityReporter {
  private pending = 0;
  private pausedUntil = 0;
  private readonly maxPending: number;
  private readonly pauseMs: number;
  private readonly now: () => number;
  private readonly env: Record<string, string | undefined>;

  constructor(
    private readonly getHost: () => ActivityHostServices | null | undefined,
    options: ActivityReporterOptions = {},
  ) {
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
  }

  /**
   * Queue one event for delivery. Never throws and never waits for the
   * gateway: callers ignore the promise. It resolves to the id of the
   * recorded event, or `null` when nothing was recorded.
   */
  report(event: ActivityEventInput): Promise<string | null> {
    const host = this.readyHost();
    if (!host) return Promise.resolve(null);
    this.pending++;
    return this.deliver(host, event).finally(() => {
      this.pending--;
    });
  }

  /**
   * Report the end of a run. `startedEventId` resolves to the id returned
   * for its `task.started` event; when there is one the workspace links the
   * two with `finishAiToolEvent`, otherwise the end is recorded on its own.
   */
  async finish(
    startedEventId: Promise<string | null>,
    event: ActivityEventInput,
  ): Promise<string | null> {
    const startedId = await startedEventId;
    if (!startedId) return this.report(event);
    const host = this.readyHost();
    if (!host) return null;
    this.pending++;
    try {
      const outcome = await this.deliverFinish(host, startedId, event);
      // An older workspace service has no finishAiToolEvent yet: record the
      // end as its own event instead of losing it.
      return outcome === "unsupported" ? this.report(event) : outcome;
    } finally {
      this.pending--;
    }
  }

  private async deliverFinish(
    host: ActivityHostServices,
    startedId: string,
    event: ActivityEventInput,
  ): Promise<string | null | "unsupported"> {
    try {
      const agentRecordId = await host.getAgentRecordId?.();
      if (!agentRecordId) return null;
      const input = buildEventInput(agentRecordId, event);
      const result = await host.workspaceQuery?.<{
        finishAiToolEvent?: { id?: string } | null;
      }>(FINISH_AI_TOOL_EVENT_MUTATION, {
        input: {
          startedEventId: startedId,
          agentId: input["agentId"],
          eventType: input["eventType"],
          payload: input["payload"],
        },
      });
      const message = result?.errors?.[0]?.message;
      if (!message) return result?.data?.finishAiToolEvent?.id ?? null;
      if (/cannot query field|unknown type/i.test(message)) {
        return "unsupported";
      }
      this.handleFailure(host, message);
      return null;
    } catch (err) {
      this.handleFailure(
        host,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  /** The host when an event may be sent now, otherwise `null`. */
  private readyHost(): ActivityHostServices | null {
    if (isDisabled(this.env)) return null;
    const host = this.getHost();
    if (!host?.workspaceQuery || !host.getAgentRecordId) return null;
    if (host.isGatewayConfigured && !host.isGatewayConfigured()) return null;
    if (this.now() < this.pausedUntil) return null;
    if (this.pending >= this.maxPending) {
      host.logger?.debug?.(SOURCE, "Activity event dropped: too many pending");
      return null;
    }
    return host;
  }

  private async deliver(
    host: ActivityHostServices,
    event: ActivityEventInput,
  ): Promise<string | null> {
    try {
      const agentRecordId = await host.getAgentRecordId?.();
      if (!agentRecordId) return null;
      const result = await host.workspaceQuery?.<{
        createAiToolEvent?: { id?: string } | null;
      }>(CREATE_AI_TOOL_EVENT_MUTATION, {
        input: buildEventInput(agentRecordId, event),
      });
      const message = result?.errors?.[0]?.message;
      if (message) {
        this.handleFailure(host, message);
        return null;
      }
      return result?.data?.createAiToolEvent?.id ?? null;
    } catch (err) {
      this.handleFailure(
        host,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  private handleFailure(host: ActivityHostServices, message: string): void {
    const refused = REFUSAL_PATTERNS.some((p) => p.test(message));
    if (refused) {
      this.pausedUntil = this.now() + this.pauseMs;
      host.logger?.warn?.(
        SOURCE,
        `The workspace refused an AI activity event (${shorten(message)}). Activity reporting is paused for ${Math.round(this.pauseMs / 60000)} minutes.`,
      );
      return;
    }
    host.logger?.debug?.(
      SOURCE,
      `AI activity event not delivered: ${shorten(message)}`,
    );
  }
}

/** Token and model fields a provider response may carry. */
export function responseUsage(response: unknown): {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
} {
  if (!response || typeof response !== "object") return {};
  const r = response as Record<string, unknown>;
  return {
    model: typeof r["model"] === "string" ? r["model"] : undefined,
    inputTokens: finiteNumber(r["inputTokens"]),
    outputTokens: finiteNumber(r["outputTokens"]),
    durationMs: finiteNumber(r["durationMs"]),
  };
}

/**
 * Report the start of a prompt and return a function that reports its end.
 * Call the returned function exactly once with the response or the error.
 */
export function trackActivity(
  reporter: ActivityReporter | undefined,
  base: Omit<ActivityEventInput, "eventType" | "runId">,
  now: () => number = Date.now,
): (outcome: { response?: unknown; error?: unknown }) => void {
  if (!reporter) return () => {};
  const runId = crypto.randomUUID();
  const startedAt = now();
  const startedEventId = reporter.report({
    ...base,
    runId,
    eventType: "task.started",
  });
  let finished = false;
  return ({ response, error }) => {
    if (finished) return;
    finished = true;
    const usage = responseUsage(response);
    const durationMs = usage.durationMs ?? now() - startedAt;
    if (error !== undefined) {
      void reporter.finish(startedEventId, {
        ...base,
        runId,
        eventType: "task.failed",
        durationMs,
        model: base.model,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    void reporter.finish(startedEventId, {
      ...base,
      runId,
      eventType: "task.completed",
      durationMs,
      model: usage.model ?? base.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    });
  };
}
