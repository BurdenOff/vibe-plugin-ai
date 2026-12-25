/**
 * Provider usage limits (BOFF-23759).
 *
 * Claude Code, Codex and Gemini plans have rolling usage windows. When one
 * is used up the CLI or API answers with a limit message instead of a
 * result. The queue must treat that as "wait for the reset", not as a
 * failed run, so a night of queued work is not thrown away.
 *
 * A provider plugin can report a limit precisely by throwing a
 * {@link ProviderLimitError} (or any error whose `code` is
 * `PROVIDER_LIMIT`, with an optional `resetAt`). For providers that do not
 * yet, {@link detectProviderLimit} recognises the limit messages that
 * provider's harness prints, matched per provider family from these recorded
 * formats:
 *
 * - Claude Code CLI: `Claude AI usage limit reached|<unix seconds>` and the
 *   newer `5-hour limit reached ∙ resets 2am` / `You've hit your limit ·
 *   resets 3pm (Europe/Paris)`; Anthropic API: `rate_limit_error`.
 * - Codex CLI: `You've hit your usage limit. … Try again in 2 hours 13
 *   minutes.` / `… try again at 3:05 PM`; OpenAI API: `Rate limit reached
 *   for gpt-5 … Please try again in 20s`, `insufficient_quota`,
 *   `You exceeded your current quota`.
 * - Gemini CLI / API: `Quota exceeded for quota metric …`,
 *   `RESOURCE_EXHAUSTED`, `Please retry in 34.5s`.
 * - Every provider: an HTTP 429 stated as such (`HTTP 429`, `status 429`,
 *   `429 Too Many Requests`, `Too Many Requests`). A bare 429 elsewhere in a
 *   message (a line number, a port) is not a limit.
 *
 * A false match parks the item for hours and pauses every queued prompt of
 * that provider, so detection is narrow: only wording a provider uses for
 * its own usage or rate limit counts, and errors about the context window,
 * prompt length, output tokens or turn limits are never a usage limit, even
 * when they say "limit". The reset time is unknown unless the message
 * states it; a clock time is read in the time zone the message names.
 */

/** Error a provider throws when its usage limit stops a prompt. */
export class ProviderLimitError extends Error {
  readonly code = "PROVIDER_LIMIT";
  readonly provider: string;
  /** When the limit resets, if the provider said so. */
  readonly resetAt: Date | null;

  constructor(provider: string, message: string, resetAt: Date | null = null) {
    super(message);
    this.name = "ProviderLimitError";
    this.provider = provider;
    this.resetAt = resetAt;
  }
}

export interface ProviderLimit {
  /** When the limit resets, or null when the provider did not say. */
  resetAt: Date | null;
  /** The provider's message, shortened, for the person to read. */
  message: string;
}

/** Which family of limit wording a provider's harness prints. */
type ProviderFamily = "anthropic" | "openai" | "google" | "other";

/** The provider family of an agent type (`claude`, `claude-code`, `codex`, `gemini-cli`, …). */
export function providerFamily(agentType: string | undefined): ProviderFamily {
  const name = (agentType ?? "").toLowerCase();
  if (name.startsWith("claude") || name.startsWith("anthropic"))
    return "anthropic";
  if (name.startsWith("codex") || name.startsWith("openai")) return "openai";
  if (name.startsWith("gemini") || name.startsWith("google")) return "google";
  return "other";
}

/** An HTTP 429 stated as such, which every provider uses for a rate limit. */
const HTTP_429_PATTERNS: readonly RegExp[] = [
  /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[ _]?code)?|status_code)\s*[:=]?\s*429\b/i,
  /\b429\b\s*[:\-–]?\s*(?:Too Many Requests|RESOURCE_EXHAUSTED|rate[ _-]?limit)/i,
  /\btoo many requests\b/i,
];

/** The limit wording each provider family prints, from recorded examples. */
const FAMILY_PATTERNS: Record<ProviderFamily, readonly RegExp[]> = {
  anthropic: [
    /\bclaude(?: ai)? usage limit reached\b/i,
    /\b(?:5-hour|five-hour|weekly|session|opus|sonnet) limit reached\b/i,
    /\byou(?:'|’)ve hit your (?:usage )?limit\b/i,
    /\busage limit reached\s*\|\s*\d{10,13}\b/i,
    /\brate_limit_error\b/,
  ],
  openai: [
    /\byou(?:'|’)ve hit your usage limit\b/i,
    /\brate limit reached for\b/i,
    /\brate_limit_exceeded\b/,
    /\binsufficient_quota\b/,
    /\bexceeded your current quota\b/i,
  ],
  google: [
    /\bquota exceeded for quota metric\b/i,
    /\bRESOURCE_EXHAUSTED\b/,
    /\bresource has been exhausted\b/i,
    /\bexceeded your current quota\b/i,
  ],
  other: [],
};

/**
 * Errors that say "limit" but are about the request, not the plan: the
 * context window, the prompt length, output tokens or the turn count.
 * Waiting does not fix them, so they fail as before.
 */
const NOT_A_USAGE_LIMIT: readonly RegExp[] = [
  /context[ _-]?(?:window|length)/i,
  /\bmaximum context\b/i,
  /\bprompt is too long\b/i,
  /\binput is too long\b/i,
  /\bmax(?:imum)?[ _-]?(?:output[ _-]?)?tokens\b/i,
  /\bmaximum number of tokens\b/i,
  /\btoken limit exceeded\b/i,
  /\bmax(?:imum)?[ _-]?turns?\b/i,
  /\bturn limit\b/i,
];

/** Whether `message` is the given provider's usage or rate limit wording. */
export function isLimitMessage(message: string, agentType?: string): boolean {
  if (!message) return false;
  if (NOT_A_USAGE_LIMIT.some((pattern) => pattern.test(message))) return false;
  const patterns = [
    ...FAMILY_PATTERNS[providerFamily(agentType)],
    ...HTTP_429_PATTERNS,
  ];
  return patterns.some((pattern) => pattern.test(message));
}

const MAX_MESSAGE = 300;

function shorten(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_MESSAGE
    ? `${oneLine.slice(0, MAX_MESSAGE - 1)}…`
    : oneLine;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>)["message"];
    if (typeof message === "string") return message;
  }
  return "";
}

const UNIT_MS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
};

/** "2 hours 13 minutes", "20s", "34.5s", "1h30m" → milliseconds. */
function parseDuration(text: string): number | null {
  let total = 0;
  let found = false;
  for (const match of text.matchAll(
    /(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/gi,
  )) {
    const unit = UNIT_MS[(match[2] ?? "").toLowerCase()];
    if (!unit) continue;
    total += Number(match[1]) * unit;
    found = true;
  }
  return found ? Math.round(total) : null;
}

/** Hours and minutes of "3:05 PM", "2am" or "15:30", or null when it is not a clock time. */
function parseClock(text: string): { hours: number; minutes: number } | null {
  const match = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = match[2] ? Number(match[2]) : 0;
  const meridiem = match[3]?.toLowerCase();
  if (!meridiem && !match[2]) return null; // a bare number is not a time
  if (minutes > 59 || hours > 23 || (meridiem && (hours < 1 || hours > 12)))
    return null;
  if (meridiem === "pm" && hours < 12) hours += 12;
  if (meridiem === "am" && hours === 12) hours = 0;
  return { hours, minutes };
}

/** Whether `zone` is an IANA time zone (or UTC) this runtime knows. */
function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of `instant` in `zone`. */
function wallClock(
  instant: number,
  zone: string,
): {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(new Date(instant));
  const field = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hours: field("hour"),
    minutes: field("minute"),
  };
}

/** Offset of `zone` from UTC at `instant`, in milliseconds. */
function zoneOffsetMs(instant: number, zone: string): number {
  const wall = wallClock(instant, zone);
  const asUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hours,
    wall.minutes,
  );
  return asUtc - Math.floor(instant / 60_000) * 60_000;
}

/** The instant a wall-clock time on a calendar day in `zone` names. */
function instantInZone(
  day: { year: number; month: number; day: number },
  clock: { hours: number; minutes: number },
  zone: string,
): number {
  const guess = Date.UTC(
    day.year,
    day.month - 1,
    day.day,
    clock.hours,
    clock.minutes,
  );
  // Two passes settle the offset across a daylight-saving change.
  let instant = guess - zoneOffsetMs(guess, zone);
  instant = guess - zoneOffsetMs(instant, zone);
  return instant;
}

/**
 * The next time after `now` that the clock reads `text`: in `zone` when the
 * message names one, else in the agent's local time zone (the CLI that
 * printed it runs on the same machine).
 */
function parseClockTime(
  text: string,
  now: Date,
  zone: string | null = null,
): Date | null {
  const clock = parseClock(text);
  if (!clock) return null;
  if (zone) {
    const today = wallClock(now.getTime(), zone);
    let at = instantInZone(today, clock, zone);
    if (at <= now.getTime()) {
      const tomorrow = new Date(
        Date.UTC(today.year, today.month - 1, today.day + 1),
      );
      at = instantInZone(
        {
          year: tomorrow.getUTCFullYear(),
          month: tomorrow.getUTCMonth() + 1,
          day: tomorrow.getUTCDate(),
        },
        clock,
        zone,
      );
    }
    return new Date(at);
  }
  const at = new Date(now);
  at.setHours(clock.hours, clock.minutes, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/** The reset time a limit message states, or null. */
export function parseResetTime(
  message: string,
  now: Date = new Date(),
): Date | null {
  // Claude Code: "Claude AI usage limit reached|1735000000"
  const epoch = /limit reached\s*\|\s*(\d{10,13})\b/i.exec(message);
  if (epoch?.[1]) {
    const value = Number(epoch[1]);
    const at = new Date(epoch[1].length > 10 ? value : value * 1000);
    if (at.getTime() > now.getTime()) return at;
  }
  // "try again in 2 hours 13 minutes", "retry in 34.5s", "resets in 40 min"
  const relative =
    /(?:try again|retry|resets?|available again)\s+in\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i.exec(
      message,
    );
  if (relative?.[1]) {
    const ms = parseDuration(relative[1]);
    if (ms !== null && ms > 0) return new Date(now.getTime() + ms);
  }
  // "resets 2am", "resets at 3:05 PM", "try again at 15:30",
  // "resets 3pm (Europe/Paris)", "resets 9am UTC"
  const clock =
    /(?:resets?|try again|available again)\s+(?:at\s+)?([0-9:\s]+(?:am|pm)?)(?:\s*\(([^)]{1,64})\)|\s+(UTC|GMT)\b)?/i.exec(
      message,
    );
  if (clock?.[1]) {
    const stated = (clock[2] ?? clock[3] ?? "").trim();
    // A zone we cannot read leaves the reset unknown, so the queue backs
    // off instead of firing at the wrong hour.
    if (stated && !isTimeZone(stated)) return null;
    const at = parseClockTime(clock[1], now, stated || null);
    if (at) return at;
  }
  return null;
}

/**
 * The usage limit an error reports, or null when the error is something
 * else. Typed errors (`code: "PROVIDER_LIMIT"`) win; otherwise the message
 * is matched against the limit wordings of the provider that ran the prompt
 * (`agentType`, for example `claude` or `codex`) and stated HTTP 429s.
 */
export function detectProviderLimit(
  error: unknown,
  agentType?: string,
  now: Date = new Date(),
): ProviderLimit | null {
  const message = messageOf(error);
  if (
    error &&
    typeof error === "object" &&
    (error as Record<string, unknown>)["code"] === "PROVIDER_LIMIT"
  ) {
    const reset = (error as Record<string, unknown>)["resetAt"];
    const resetAt =
      reset instanceof Date && !Number.isNaN(reset.getTime())
        ? reset
        : typeof reset === "string" && Number.isFinite(Date.parse(reset))
          ? new Date(reset)
          : parseResetTime(message, now);
    return { resetAt, message: shorten(message || "Usage limit reached") };
  }
  if (!isLimitMessage(message, agentType)) return null;
  return { resetAt: parseResetTime(message, now), message: shorten(message) };
}

/** How long to wait when the reset time is unknown, by how often the limit was hit. */
export function backoffMs(limitHits: number): number {
  const steps = [15, 30, 60, 120, 240];
  const minutes =
    steps[Math.min(Math.max(limitHits, 1), steps.length) - 1] ?? 240;
  return minutes * 60_000;
}

/** Extra wait after a stated reset, so the first try lands after the window opens. */
export const RESET_MARGIN_MS = 60_000;

/** Most limit waits for one item before it fails with a clear reason. */
export const MAX_LIMIT_WAITS = 6;

/** Longest a stated reset is trusted for (weekly plan windows plus a day). */
export const MAX_RESET_WAIT_MS = 8 * 24 * 3_600_000;

/** When to try again after a limit, given what the provider said. */
export function resumeTimeFor(
  limit: ProviderLimit,
  limitHits: number,
  now: Date = new Date(),
): Date {
  const stated = limit.resetAt?.getTime();
  if (stated !== undefined && stated > now.getTime()) {
    const wait = Math.min(stated - now.getTime(), MAX_RESET_WAIT_MS);
    return new Date(now.getTime() + wait + RESET_MARGIN_MS);
  }
  return new Date(now.getTime() + backoffMs(limitHits));
}

/** A provider whose queued work is paused until its limit resets. */
export interface ProviderPause {
  provider: string;
  /** When queued work for this provider runs again (ISO time). */
  until: string;
  /** The provider's limit message, shortened. */
  message: string;
  /** When the limit was hit (ISO time). */
  since: string;
}

/**
 * In-memory record of providers whose usage limit is used up. Shared by
 * the queue processor (which skips their items) and the queue routes
 * (which show the pause and let a person resume early). It is not
 * persisted: after an agent restart the parked items still carry their
 * own scheduled time, so nothing runs before the reset.
 */
export class ProviderPauses {
  private readonly pauses = new Map<string, ProviderPause>();

  constructor(private readonly now: () => number = Date.now) {}

  pause(provider: string, until: Date, message: string): ProviderPause {
    const existing = this.get(provider);
    const pause: ProviderPause = {
      provider,
      // Never shorten a pause another item already set further out.
      until:
        existing && Date.parse(existing.until) > until.getTime()
          ? existing.until
          : until.toISOString(),
      message,
      since: existing?.since ?? new Date(this.now()).toISOString(),
    };
    this.pauses.set(provider, pause);
    return pause;
  }

  /** The active pause for a provider; an expired one is dropped. */
  get(provider: string): ProviderPause | null {
    const pause = this.pauses.get(provider);
    if (!pause) return null;
    if (Date.parse(pause.until) <= this.now()) {
      this.pauses.delete(provider);
      return null;
    }
    return pause;
  }

  /** Every active pause, soonest reset first. */
  list(): ProviderPause[] {
    return [...this.pauses.keys()]
      .map((provider) => this.get(provider))
      .filter((pause): pause is ProviderPause => pause !== null)
      .sort((a, b) => a.until.localeCompare(b.until));
  }

  /** End a pause early. Returns whether one was active. */
  resume(provider: string): boolean {
    const active = this.get(provider) !== null;
    this.pauses.delete(provider);
    return active;
  }
}
