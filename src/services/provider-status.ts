/**
 * Install and readiness state of the registered AI providers (BOFF-33913).
 *
 * The provider list used to carry only names and modes, so the web picker
 * could not tell an installed, working provider from one whose CLI is
 * missing, and the default provider was simply the first one registered
 * (often a CLI that cannot run on the machine). This tracker asks every
 * provider for its state, caches the answers for a short time and picks a
 * default that can actually run.
 *
 * Providers report their state through the optional `getReadiness()`
 * method (separate `installed` and `ready`, the version and the next step
 * the user should take). Older provider releases only have `healthCheck()`;
 * for those `installed` and `ready` are both its `ok` value.
 */

export interface ProviderReadinessReport {
  installed: boolean;
  ready: boolean;
  version?: string;
  message?: string;
  nextStep?: string;
}

export interface ProviderReadiness extends ProviderReadinessReport {
  checkedAt: string;
  /**
   * True when the newest check ran out of time and this is the last state a
   * provider really reported (BOFF-36504). The next refresh asks again.
   */
  stale?: boolean;
}

export interface ReadinessSource {
  healthCheck?: () => Promise<{ ok: boolean; message?: string }>;
  getReadiness?: () => Promise<ProviderReadinessReport>;
}

export interface ProviderStatusEntry {
  name: string;
  provider: ReadinessSource | undefined;
}

export interface ProviderStatusTrackerOptions {
  /** How long an answer is reused before the provider is asked again. */
  ttlMs?: number;
  /**
   * Longest wait for one provider. A provider that does not answer in time
   * keeps its last known state (or stays unknown); it is never reported as
   * "not installed" for being slow (BOFF-36504).
   */
  timeoutMs?: number;
  /**
   * After this long a check that still has not answered is given up and the
   * next refresh starts a new one. Default: three times `timeoutMs`.
   */
  abandonAfterMs?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 30_000;
// Some CLIs (aider loads its whole Python app) need several seconds for
// `--version` on a busy machine; the provider plugins cache what they find.
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Providers tried, in this order, when the agent's configured default
 * cannot run. The remaining providers follow in registration order.
 */
export const DEFAULT_PROVIDER_PREFERENCE = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "copilot",
  "openai-compat",
] as const;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The code of an error a provider raises when its own status check ran out
 * of time (for example `cursor-agent --version` on a busy machine). It is
 * handled like the tracker's own timeout: the provider is slow, not missing.
 */
export const STATUS_CHECK_TIMEOUT = "STATUS_CHECK_TIMEOUT";

function isStatusTimeout(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === STATUS_CHECK_TIMEOUT
  );
}

type CheckOutcome =
  { kind: "report"; report: ProviderReadinessReport } | { kind: "timeout" };

const TIMED_OUT = Symbol("timed out");

/** The promise's value, or TIMED_OUT when it takes longer than `timeoutMs`. */
function within<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Ask one provider for its state, without a time limit. */
async function checkOne(entry: ProviderStatusEntry): Promise<CheckOutcome> {
  const { provider, name } = entry;
  if (!provider) {
    return {
      kind: "report",
      report: {
        installed: false,
        ready: false,
        message: `Provider '${name}' is registered but did not load.`,
        nextStep: "Restart the agent with `vibe restart`, then check again.",
      },
    };
  }
  try {
    if (typeof provider.getReadiness === "function") {
      const report = await provider.getReadiness();
      return {
        kind: "report",
        report: {
          installed: Boolean(report.installed),
          ready: Boolean(report.ready),
          ...(report.version ? { version: report.version } : {}),
          ...(report.message ? { message: report.message } : {}),
          ...(report.nextStep ? { nextStep: report.nextStep } : {}),
        },
      };
    }
    if (typeof provider.healthCheck === "function") {
      const health = await provider.healthCheck();
      return {
        kind: "report",
        report: {
          installed: health.ok,
          ready: health.ok,
          ...(health.message ? { message: health.message } : {}),
        },
      };
    }
    return {
      kind: "report",
      report: {
        installed: true,
        ready: true,
        message: "This provider does not report its status.",
      },
    };
  } catch (err) {
    if (isStatusTimeout(err)) return { kind: "timeout" };
    return {
      kind: "report",
      report: {
        installed: false,
        ready: false,
        message: errorText(err),
        nextStep: `Open Plugins > ${name} > Prerequisites, or run \`vibe ai install ${name}\`.`,
      },
    };
  }
}

interface RunningCheck {
  startedAt: number;
  done: Promise<void>;
}

export class ProviderStatusTracker {
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly abandonAfterMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<
    string,
    {
      at: number;
      /** When the check that produced this answer started. */
      startedAt: number;
      value: ProviderReadiness;
    }
  >();
  private readonly running = new Map<string, RunningCheck>();

  constructor(options: ProviderStatusTrackerOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.abandonAfterMs = options.abandonAfterMs ?? this.timeoutMs * 3;
    this.now = options.now ?? Date.now;
  }

  /**
   * The last known state of a provider, or undefined while it was never
   * answered (never checked, or every check so far ran out of time).
   */
  get(name: string): ProviderReadiness | undefined {
    return this.cache.get(name)?.value;
  }

  /** Forget cached answers (all, or one provider) so the next refresh asks again. */
  invalidate(name?: string): void {
    if (name === undefined) this.cache.clear();
    else this.cache.delete(name);
  }

  /**
   * Ask every provider whose cached answer is missing, stale or older than
   * the TTL. Providers are checked side by side; one slow provider cannot
   * hold the others up for longer than the timeout.
   *
   * A provider that does not answer in time is not reported as "not
   * installed" (BOFF-36504): it keeps its last known state, marked `stale`,
   * or stays unknown when it never answered. Its check keeps running, and an
   * answer that arrives later is stored; the next refresh asks again.
   */
  async refresh(
    entries: ProviderStatusEntry[],
    options: { force?: boolean; waitMs?: number } = {},
  ): Promise<void> {
    const now = this.now();
    // A caller with a deadline of its own (the web app's provider list goes
    // through a gateway that ends slow requests, BOFF-37032) waits less than
    // the timeout. Its checks keep running: an answer that arrives later is
    // stored, and `isChecking` says the provider is still being checked.
    const waitMs = Math.min(
      Math.max(0, options.waitMs ?? this.timeoutMs),
      this.timeoutMs,
    );
    await Promise.all(
      entries.map(async (entry) => {
        const cached = this.cache.get(entry.name);
        if (
          !options.force &&
          cached &&
          !cached.value.stale &&
          now - cached.at < this.ttlMs
        ) {
          return;
        }
        const check = this.runningCheck(entry, now);
        if ((await within(check.done, waitMs)) !== TIMED_OUT) return;
        if (waitMs >= this.timeoutMs) {
          this.markStale(entry.name);
          return;
        }
        // Mark the state stale once the full timeout has passed, without
        // holding this caller.
        void within(check.done, this.timeoutMs - waitMs).then((result) => {
          if (result === TIMED_OUT && this.running.get(entry.name) === check) {
            this.markStale(entry.name);
          }
        });
      }),
    );
  }

  /**
   * True while a status check of the provider is still running, so a client
   * can say "checking" and ask again instead of treating a missing or old
   * answer as final (BOFF-37032).
   */
  isChecking(name: string): boolean {
    return this.running.has(name);
  }

  /** The check that runs for a provider, started when none is running. */
  private runningCheck(entry: ProviderStatusEntry, now: number): RunningCheck {
    const current = this.running.get(entry.name);
    if (current && now - current.startedAt < this.abandonAfterMs) {
      return current;
    }
    const check: RunningCheck = {
      startedAt: now,
      done: checkOne(entry).then((outcome) => {
        if (this.running.get(entry.name) === check) {
          this.running.delete(entry.name);
        }
        // A check that was given up can still answer, after a newer check
        // has already stored its answer: the older answer must not replace
        // the newer one.
        const stored = this.cache.get(entry.name);
        if (stored && stored.startedAt > check.startedAt) return;
        if (outcome.kind === "report") {
          this.cache.set(entry.name, {
            at: this.now(),
            startedAt: check.startedAt,
            value: {
              ...outcome.report,
              checkedAt: new Date(this.now()).toISOString(),
            },
          });
        } else {
          this.markStale(entry.name);
        }
      }),
    };
    this.running.set(entry.name, check);
    return check;
  }

  /** Keep the last known state, marked as not confirmed by the newest check. */
  private markStale(name: string): void {
    const cached = this.cache.get(name);
    if (cached) {
      this.cache.set(name, {
        ...cached,
        value: { ...cached.value, stale: true },
      });
    }
  }
}

/**
 * Pick the provider to mark as default. The agent's configured default is
 * kept while it can run (or while its state is still unknown); otherwise the
 * first ready provider in {@link DEFAULT_PROVIDER_PREFERENCE}, then in
 * registration order. When nothing is ready the configured default stays.
 */
export function chooseDefaultProvider(
  providers: Array<{ pluginName: string; isDefault: boolean }>,
  readinessOf: (name: string) => ProviderReadiness | undefined,
): string | undefined {
  if (providers.length === 0) return undefined;
  const configured =
    providers.find((p) => p.isDefault)?.pluginName ?? providers[0]?.pluginName;
  const configuredState = configured ? readinessOf(configured) : undefined;
  if (configured && (!configuredState || configuredState.ready)) {
    return configured;
  }
  const isReady = (name: string) => readinessOf(name)?.ready === true;
  for (const preferred of DEFAULT_PROVIDER_PREFERENCE) {
    if (providers.some((p) => p.pluginName === preferred) && isReady(preferred))
      return preferred;
  }
  const firstReady = providers.find((p) => isReady(p.pluginName));
  return firstReady?.pluginName ?? configured;
}
