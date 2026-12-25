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
  /** Longest wait for one provider before it is reported as not ready. */
  timeoutMs?: number;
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

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `${label} did not answer its status check within ${Math.round(timeoutMs / 1000)}s`,
          ),
        ),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function checkOne(
  entry: ProviderStatusEntry,
  timeoutMs: number,
): Promise<ProviderReadinessReport> {
  const { provider, name } = entry;
  if (!provider) {
    return {
      installed: false,
      ready: false,
      message: `Provider '${name}' is registered but did not load.`,
      nextStep: "Restart the agent with `vibe restart`, then check again.",
    };
  }
  try {
    if (typeof provider.getReadiness === "function") {
      const report = await withTimeout(
        provider.getReadiness(),
        timeoutMs,
        name,
      );
      return {
        installed: Boolean(report.installed),
        ready: Boolean(report.ready),
        ...(report.version ? { version: report.version } : {}),
        ...(report.message ? { message: report.message } : {}),
        ...(report.nextStep ? { nextStep: report.nextStep } : {}),
      };
    }
    if (typeof provider.healthCheck === "function") {
      const health = await withTimeout(provider.healthCheck(), timeoutMs, name);
      return {
        installed: health.ok,
        ready: health.ok,
        ...(health.message ? { message: health.message } : {}),
      };
    }
    return {
      installed: true,
      ready: true,
      message: "This provider does not report its status.",
    };
  } catch (err) {
    return {
      installed: false,
      ready: false,
      message: errorText(err),
      nextStep: `Open Plugins > ${name} > Prerequisites, or run \`vibe ai install ${name}\`.`,
    };
  }
}

export class ProviderStatusTracker {
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<
    string,
    { at: number; value: ProviderReadiness }
  >();
  private readonly inFlight = new Map<string, Promise<ProviderReadiness>>();

  constructor(options: ProviderStatusTrackerOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** The last known state of a provider, or undefined if never checked. */
  get(name: string): ProviderReadiness | undefined {
    return this.cache.get(name)?.value;
  }

  /** Forget cached answers (all, or one provider) so the next refresh asks again. */
  invalidate(name?: string): void {
    if (name === undefined) this.cache.clear();
    else this.cache.delete(name);
  }

  /**
   * Ask every provider whose cached answer is missing or older than the TTL.
   * Providers are checked side by side; one slow provider cannot hold the
   * others up for longer than the timeout.
   */
  async refresh(
    entries: ProviderStatusEntry[],
    options: { force?: boolean } = {},
  ): Promise<void> {
    const now = this.now();
    await Promise.all(
      entries.map((entry) => {
        const cached = this.cache.get(entry.name);
        if (!options.force && cached && now - cached.at < this.ttlMs) {
          return Promise.resolve(cached.value);
        }
        const running = this.inFlight.get(entry.name);
        if (running) return running;
        const task = checkOne(entry, this.timeoutMs)
          .then((report) => {
            const value: ProviderReadiness = {
              ...report,
              checkedAt: new Date(this.now()).toISOString(),
            };
            this.cache.set(entry.name, { at: this.now(), value });
            return value;
          })
          .finally(() => {
            this.inFlight.delete(entry.name);
          });
        this.inFlight.set(entry.name, task);
        return task;
      }),
    );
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
