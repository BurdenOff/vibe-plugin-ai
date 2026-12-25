/**
 * The CLI side of `vibe ai run` and `vibe ai sdk` (BOFF-33909): ask the
 * agent, which has the AI providers and the session manager, through the
 * plugin SDK's agent client, and print its answer.
 */
import type { HostServices } from "@vibecontrols/plugin-sdk";
import {
  AgentRequestError,
  agentRequest,
  resolveAgentBaseUrl,
  resolveApiKey,
  resolveProfile,
  type AgentTarget,
  type TargetFlags,
} from "@vibecontrols/plugin-sdk/agent-client";

import {
  printHarnesses,
  printRunOutcome,
  printSdkOutcome,
  type AiRunOutcome,
  type AiSdkOutcome,
  type CliOutput,
  type HarnessRow,
} from "../services/ai-run.js";

const PLUGIN_PACKAGE = "@vibecontrols/vibe-plugin-ai";

export interface AiRunCliOptions extends TargetFlags {
  session?: string;
  listHarnesses?: boolean;
  json?: boolean;
}

/** The two host services the agent client reads. */
type AgentLookupHost = Pick<HostServices, "getAgentBaseUrl" | "getConfig">;

export interface AiCliDeps extends CliOutput {
  host?: AgentLookupHost;
  fetchImpl?: typeof fetch;
}

/** The agent, its key and the profile, as resolveAgentTarget picks them. */
async function targetFor(
  flags: TargetFlags,
  host: AgentLookupHost | undefined,
): Promise<AgentTarget> {
  const profile = resolveProfile();
  const baseUrl = resolveAgentBaseUrl(flags, host);
  const key = await resolveApiKey(host, baseUrl);
  return {
    baseUrl,
    profile,
    headers: key ? { "x-agent-api-key": key } : {},
  };
}

/** The agent's own outcome inside an error answer, when it sent one. */
function outcomeIn<T extends { ok: boolean }>(err: unknown): T | undefined {
  if (!(err instanceof AgentRequestError)) return undefined;
  const body = err.body;
  if (
    body &&
    typeof body === "object" &&
    (body as { ok?: unknown }).ok === false &&
    typeof (body as { error?: unknown }).error === "string" &&
    typeof (body as { code?: unknown }).code === "string"
  ) {
    // The run routes answer every failure as `{ ok: false, code, error }`.
    return body as T;
  }
  return undefined;
}

function printFailure(err: unknown, json: boolean | undefined, out: CliOutput) {
  const message = err instanceof Error ? err.message : String(err);
  const log = out.err ?? ((s: string) => console.error(s));
  if (json) log(JSON.stringify({ ok: false, error: message }, null, 2));
  else log(`\x1b[31mError:\x1b[0m ${message}`);
  (out.exit ?? ((c: number) => process.exit(c)))(1);
}

/**
 * `vibe ai run [harness] [harnessArgs...]`. Without a harness, or with
 * `--list-harnesses`, lists what the agent can start.
 */
export async function runAiRunViaAgent(
  harness: string | undefined,
  harnessArgs: string[],
  opts: AiRunCliOptions,
  deps: AiCliDeps = {},
): Promise<void> {
  try {
    const target = await targetFor(opts, deps.host);
    const request = {
      pluginPackage: PLUGIN_PACKAGE,
      fetchImpl: deps.fetchImpl,
    };
    if (opts.listHarnesses || !harness) {
      const data = await agentRequest<{ harnesses: HarnessRow[] }>(
        target,
        "GET",
        "/ai/run/harnesses",
        undefined,
        request,
      );
      printHarnesses(data.harnesses, opts, deps);
      if (!harness && !opts.listHarnesses && !opts.json) {
        (deps.log ?? ((s: string) => console.log(s)))(
          "  Usage: vibe ai run <harness> [-s <session>] [-- <harness args>]\n",
        );
      }
      return;
    }
    let outcome: AiRunOutcome;
    try {
      outcome = await agentRequest<AiRunOutcome>(
        target,
        "POST",
        "/ai/run",
        { harness, harnessArgs, session: opts.session },
        request,
      );
    } catch (err) {
      const answered = outcomeIn<AiRunOutcome>(err);
      if (!answered) throw err;
      outcome = answered;
    }
    printRunOutcome(outcome, opts, deps);
  } catch (err) {
    printFailure(err, opts.json, deps);
  }
}

/** `vibe ai sdk <provider> [sdkArgs...]`. */
export async function runAiSdkViaAgent(
  provider: string,
  sdkArgs: string[],
  opts: TargetFlags & { json?: boolean },
  deps: AiCliDeps = {},
): Promise<void> {
  try {
    const target = await targetFor(opts, deps.host);
    let outcome: AiSdkOutcome;
    try {
      outcome = await agentRequest<AiSdkOutcome>(
        target,
        "POST",
        "/ai/run/sdk",
        { provider, sdkArgs },
        { pluginPackage: PLUGIN_PACKAGE, fetchImpl: deps.fetchImpl },
      );
    } catch (err) {
      const answered = outcomeIn<AiSdkOutcome>(err);
      if (!answered) throw err;
      outcome = answered;
    }
    printSdkOutcome(outcome, opts, deps);
  } catch (err) {
    printFailure(err, opts.json, deps);
  }
}
