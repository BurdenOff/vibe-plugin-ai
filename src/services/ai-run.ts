/**
 * `vibe ai run` and `vibe ai sdk`: the logic, shared by the agent route that
 * runs it and the CLI that prints it (BOFF-33909).
 *
 * The CLI used to run this logic in its own process. There the plugin has no
 * service registry (only the agent does), so every harness was unknown, and
 * on hosts without positional options commander refused to register the
 * commands at all, so `vibe ai run claude` printed nothing and exited 0.
 * Now the agent runs it (`/api/ai/run/*`, see routes/run.ts) and the CLI
 * calls that route through the plugin SDK's agent client.
 *
 * Every function here returns an outcome instead of printing, so the route
 * can answer with a status code and the CLI can print it as text or JSON.
 */

export interface CliLaunchSpec {
  binary: string;
  baseArgs?: string[];
  env?: Record<string, string>;
}

export interface SdkOneShotResult {
  text: string;
  usage?: unknown;
}

export interface AIProviderRunCapable {
  readonly name: string;
  getDisplayName?: () => string;
  getCliLaunchSpec?: () => CliLaunchSpec | null;
  sdkOneShot?: (opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }) => Promise<SdkOneShotResult>;
}

export interface SessionProviderLike {
  readonly name: string;
  list: () => Promise<
    Array<{
      id: string;
      name: string;
      status: string;
      metadata?: Record<string, unknown>;
    }>
  >;
  get?: (sessionId: string) => Promise<{
    id: string;
    name: string;
    status: string;
    metadata?: Record<string, unknown>;
  } | null>;
  create: (config: {
    name: string;
    command?: string;
    environment?: Record<string, string>;
    workingDirectory?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<{ id: string; name: string }>;
  sendCommand?: (sessionId: string, command: string) => Promise<void>;
}

/** What the run logic reads from the agent. */
export interface AiRunLookups {
  getAiProvider: (name: string) => AIProviderRunCapable | undefined;
  listAiProviders: () => Array<{ pluginName: string }>;
  getSessionProvider: () => SessionProviderLike | undefined;
}

/** A harness that `vibe ai run` can start. */
export interface HarnessRow {
  name: string;
  displayName: string;
  binary: string;
}

export type AiRunErrorCode =
  "UNKNOWN_HARNESS" | "NO_CLI_MODE" | "NO_SESSION_PROVIDER" | "SESSION_BUSY";

export type AiRunOutcome =
  | {
      ok: true;
      action: "create" | "attach";
      session: { id: string; name: string };
      harness: string;
      command: string;
    }
  | {
      ok: false;
      code: AiRunErrorCode;
      error: string;
      /** The harnesses this agent can start, for UNKNOWN_HARNESS. */
      harnesses?: HarnessRow[];
    };

export type AiSdkErrorCode =
  "UNKNOWN_PROVIDER" | "NO_SDK_MODE" | "MISSING_PROMPT" | "PROVIDER_FAILED";

export type AiSdkOutcome =
  | {
      ok: true;
      provider: string;
      model: string | null;
      text: string;
      usage: unknown;
    }
  | { ok: false; code: AiSdkErrorCode; error: string };

/** The HTTP status an agent route answers for each error code. */
export const AI_RUN_ERROR_STATUS: Record<
  AiRunErrorCode | AiSdkErrorCode,
  number
> = {
  UNKNOWN_HARNESS: 404,
  UNKNOWN_PROVIDER: 404,
  NO_CLI_MODE: 422,
  NO_SDK_MODE: 422,
  MISSING_PROMPT: 400,
  NO_SESSION_PROVIDER: 503,
  SESSION_BUSY: 409,
  PROVIDER_FAILED: 502,
};

function shortUuid(): string {
  return crypto.randomUUID().split("-")[0] ?? "anon";
}

function defaultSessionNameFor(harness: string): string {
  return `vibe-ai-${harness}-${shortUuid()}`;
}

function formatRunCommand(spec: CliLaunchSpec, extraArgs: string[]): string {
  const parts = [spec.binary, ...(spec.baseArgs ?? []), ...extraArgs];
  return parts
    .map((p) => (/[\s"']/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p))
    .join(" ");
}

/** The installed AI providers that have a CLI mode. */
export function listRunHarnesses(
  deps: Pick<AiRunLookups, "getAiProvider" | "listAiProviders">,
): HarnessRow[] {
  return deps
    .listAiProviders()
    .map((entry) => {
      const provider = deps.getAiProvider(entry.pluginName);
      if (!provider) return null;
      const spec = provider.getCliLaunchSpec?.() ?? null;
      if (!spec) return null;
      return {
        name: provider.name ?? entry.pluginName,
        displayName: provider.getDisplayName?.() ?? entry.pluginName,
        binary: spec.binary,
      };
    })
    .filter((r): r is HarnessRow => r !== null);
}

/**
 * Start a harness in a session manager session, or attach to the named
 * session when it already runs the same harness.
 */
export async function startAiRun(
  request: { harness: string; harnessArgs: string[]; session?: string },
  deps: AiRunLookups,
): Promise<AiRunOutcome> {
  const { harness, harnessArgs } = request;
  const aiProvider = deps.getAiProvider(harness);
  if (!aiProvider) {
    const harnesses = listRunHarnesses(deps);
    const known = harnesses.map((h) => h.name).join(", ");
    return {
      ok: false,
      code: "UNKNOWN_HARNESS",
      error: known
        ? `unknown harness '${harness}'. This agent can run: ${known}.`
        : `unknown harness '${harness}'. This agent has no AI harness installed; install one with \`vibe plugin install @vibecontrols/vibe-plugin-ai-claude\` (or another AI plugin).`,
      harnesses,
    };
  }
  const spec = aiProvider.getCliLaunchSpec?.() ?? null;
  if (!spec) {
    return {
      ok: false,
      code: "NO_CLI_MODE",
      error: `provider '${harness}' has no CLI mode (sdkOneShot only). Use 'vibe ai sdk ${harness}' instead.`,
    };
  }

  const sessionProvider = deps.getSessionProvider();
  if (!sessionProvider) {
    return {
      ok: false,
      code: "NO_SESSION_PROVIDER",
      error:
        "no session provider registered (install vibe-plugin-session-tmux or similar)",
    };
  }

  const sessionName = request.session ?? defaultSessionNameFor(harness);
  const launchArgs = [...(spec.baseArgs ?? []), ...harnessArgs];
  const launchCmd = formatRunCommand(spec, harnessArgs);
  const env: Record<string, string> = { ...(spec.env ?? {}) };

  if (request.session) {
    const all = await sessionProvider.list();
    const existing = all.find((s) => s.name === sessionName) ?? null;
    if (existing) {
      const recordedHarness =
        typeof existing.metadata?.["harness"] === "string"
          ? (existing.metadata["harness"] as string)
          : null;
      if (recordedHarness && recordedHarness !== harness) {
        return {
          ok: false,
          code: "SESSION_BUSY",
          error: `session ${sessionName} is currently running ${recordedHarness}; kill it first with 'vibe session kill ${sessionName}' or pick a different -s name`,
        };
      }
      return {
        ok: true,
        action: "attach",
        session: { id: existing.id, name: existing.name },
        harness,
        command: launchCmd,
      };
    }
  }

  const created = await sessionProvider.create({
    name: sessionName,
    command: spec.binary,
    environment: env,
    metadata: {
      harness,
      ai: true,
      cliArgs: launchArgs,
    },
  });

  // Send the launch line so harness picks up the args we collected.
  if (sessionProvider.sendCommand && launchArgs.length > 0) {
    try {
      await sessionProvider.sendCommand(created.id, launchCmd);
    } catch {
      // Non-fatal — harness already running with `command: spec.binary`.
    }
  }

  return {
    ok: true,
    action: "create",
    session: { id: created.id, name: created.name },
    harness,
    command: launchCmd,
  };
}

interface ParsedSdkArgs {
  prompt: string | null;
  model?: string;
  maxTokens?: number;
  extras: Record<string, unknown>;
}

export function parseSdkArgs(rawArgs: string[]): ParsedSdkArgs {
  const out: ParsedSdkArgs = { prompt: null, extras: {} };
  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i];
    if (tok === undefined) continue;
    if (tok === "--prompt" || tok === "-p") {
      out.prompt = rawArgs[++i] ?? "";
      continue;
    }
    if (tok === "--model" || tok === "-m") {
      out.model = rawArgs[++i] ?? undefined;
      continue;
    }
    if (tok === "--max-tokens") {
      const v = rawArgs[++i];
      const n = v === undefined ? NaN : Number.parseInt(v, 10);
      if (!Number.isNaN(n)) out.maxTokens = n;
      continue;
    }
    if (tok.startsWith("--")) {
      const key = tok.replace(/^--/, "");
      const next = rawArgs[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out.extras[key] = next;
        i++;
      } else {
        out.extras[key] = true;
      }
      continue;
    }
    // Positional after the parsed flags becomes the prompt if not already set
    if (out.prompt === null) {
      out.prompt = tok;
    } else {
      const arr = (out.extras["_"] as unknown[] | undefined) ?? [];
      arr.push(tok);
      out.extras["_"] = arr;
    }
  }
  return out;
}

/** One non-interactive prompt against a provider's SDK mode. */
export async function runSdkOneShot(
  request: { provider: string; sdkArgs: string[] },
  deps: Pick<AiRunLookups, "getAiProvider">,
): Promise<AiSdkOutcome> {
  const providerName = request.provider;
  const provider = deps.getAiProvider(providerName);
  if (!provider) {
    return {
      ok: false,
      code: "UNKNOWN_PROVIDER",
      error: `unknown provider '${providerName}'`,
    };
  }
  if (typeof provider.sdkOneShot !== "function") {
    return {
      ok: false,
      code: "NO_SDK_MODE",
      error: `provider '${providerName}' does not implement sdkOneShot()`,
    };
  }
  const parsed = parseSdkArgs(request.sdkArgs);
  if (parsed.prompt === null || parsed.prompt === "") {
    return {
      ok: false,
      code: "MISSING_PROMPT",
      error:
        "missing --prompt <text> (pass after `--`, e.g. `vibe ai sdk claude -- --prompt 'hello'`)",
    };
  }
  try {
    const result = await provider.sdkOneShot({
      prompt: parsed.prompt,
      model: parsed.model,
      maxTokens: parsed.maxTokens,
      extras: parsed.extras,
    });
    return {
      ok: true,
      provider: providerName,
      model: parsed.model ?? null,
      text: result.text,
      usage: result.usage ?? null,
    };
  } catch (caught) {
    return {
      ok: false,
      code: "PROVIDER_FAILED",
      error: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

// ── Printing (CLI) ───────────────────────────────────────────────────────

export interface CliOutput {
  log?: (line: string) => void;
  err?: (line: string) => void;
  exit?: (code: number) => void;
  write?: (chunk: string) => void;
}

function outputOf(out: CliOutput) {
  return {
    log: out.log ?? ((s: string) => console.log(s)),
    err: out.err ?? ((s: string) => console.error(s)),
    exit: out.exit ?? ((c: number) => process.exit(c)),
    write: out.write ?? ((s: string) => process.stdout.write(s)),
  };
}

function printError(
  message: string,
  json: boolean | undefined,
  out: ReturnType<typeof outputOf>,
): void {
  if (json) out.err(JSON.stringify({ ok: false, error: message }, null, 2));
  else out.err(`\x1b[31mError:\x1b[0m ${message}`);
}

export function printHarnesses(
  rows: HarnessRow[],
  opts: { json?: boolean },
  output: CliOutput = {},
): void {
  const out = outputOf(output);
  if (opts.json) {
    out.log(JSON.stringify({ ok: true, harnesses: rows }, null, 2));
  } else if (rows.length === 0) {
    out.log(
      "\n  No AI harnesses available for `vibe ai run`. Install one with `vibe plugin install @vibecontrols/vibe-plugin-ai-claude` (or another AI plugin), then restart the agent.\n",
    );
  } else {
    out.log("\n  \x1b[1m── AI Harnesses ──\x1b[0m\n");
    for (const row of rows) {
      out.log(
        `  \x1b[1m${row.name.padEnd(16)}\x1b[0m ${row.displayName.padEnd(22)} \x1b[90m(${row.binary})\x1b[0m`,
      );
    }
    out.log("\n  Start one with `vibe ai run <name> [-s <session>]`.\n");
  }
}

/** Print a run outcome; a failure exits 2 for a busy session, else 1. */
export function printRunOutcome(
  outcome: AiRunOutcome,
  opts: { json?: boolean },
  output: CliOutput = {},
): void {
  const out = outputOf(output);
  if (!outcome.ok) {
    printError(outcome.error, opts.json, out);
    out.exit(outcome.code === "SESSION_BUSY" ? 2 : 1);
    return;
  }
  if (opts.json) {
    out.log(
      JSON.stringify(
        {
          ok: true,
          action: outcome.action,
          session: outcome.session,
          harness: outcome.harness,
          command: outcome.command,
        },
        null,
        2,
      ),
    );
  } else if (outcome.action === "attach") {
    out.log(
      `\n  \x1b[32mAttached\x1b[0m to session \x1b[1m${outcome.session.name}\x1b[0m (${outcome.harness}).\n  Use 'vibe session attach ${outcome.session.name}' to reach the terminal.\n`,
    );
  } else {
    out.log(
      `\n  \x1b[32mStarted\x1b[0m \x1b[1m${outcome.harness}\x1b[0m in session \x1b[1m${outcome.session.name}\x1b[0m.\n  Command: ${outcome.command}\n  Use 'vibe session attach ${outcome.session.name}' to reach the terminal.\n`,
    );
  }
}

/** Print an SDK outcome; a failure exits 1. */
export function printSdkOutcome(
  outcome: AiSdkOutcome,
  opts: { json?: boolean },
  output: CliOutput = {},
): void {
  const out = outputOf(output);
  if (!outcome.ok) {
    printError(outcome.error, opts.json, out);
    out.exit(1);
    return;
  }
  if (opts.json) {
    out.log(
      JSON.stringify(
        {
          ok: true,
          provider: outcome.provider,
          model: outcome.model,
          text: outcome.text,
          usage: outcome.usage,
        },
        null,
        2,
      ),
    );
  } else {
    out.write(outcome.text);
    if (!outcome.text.endsWith("\n")) out.write("\n");
  }
}

// ── In-process entry points (tests, and hosts that run the CLI in the
// agent process) ─────────────────────────────────────────────────────────

export interface AiRunDeps extends AiRunLookups, CliOutput {}

export async function runAiRunCore(
  harness: string,
  harnessArgs: string[],
  opts: { session?: string; listHarnesses?: boolean; json?: boolean },
  deps: AiRunDeps,
): Promise<{ ok: boolean; action?: "create" | "attach"; error?: string }> {
  if (opts.listHarnesses) {
    printHarnesses(listRunHarnesses(deps), opts, deps);
    return { ok: true };
  }
  const outcome = await startAiRun(
    { harness, harnessArgs, session: opts.session },
    deps,
  );
  printRunOutcome(outcome, opts, deps);
  return outcome.ok
    ? { ok: true, action: outcome.action }
    : { ok: false, error: outcome.error };
}

export interface AiSdkDeps
  extends Pick<AiRunLookups, "getAiProvider">, CliOutput {}

export async function runAiSdkCore(
  providerName: string,
  rawArgs: string[],
  opts: { json?: boolean },
  deps: AiSdkDeps,
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const outcome = await runSdkOneShot(
    { provider: providerName, sdkArgs: rawArgs },
    deps,
  );
  printSdkOutcome(outcome, opts, deps);
  return outcome.ok
    ? { ok: true, text: outcome.text }
    : { ok: false, error: outcome.error };
}
