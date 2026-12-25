/**
 * Hand a session's MCP server selection to its provider (BOFF-25852).
 *
 * Providers that declare `capabilities.mcpSupport` receive the resolved
 * server definitions as `mcpConfig` on their session config, both when the
 * provider session is (re)created and through `configureSession` before
 * every prompt, so a selection saved while the session was idle applies to
 * the next message. Providers without MCP support never receive it.
 */

import {
  resolveSessionMcpConfig,
  type SessionMcpConfig,
} from "../routes/mcp.js";

interface McpCapableProvider {
  getCapabilities?: () => { mcpSupport?: boolean } | undefined;
  configureSession?: (
    sessionId: string,
    config: Record<string, unknown>,
  ) => Promise<void>;
}

export function providerSupportsMcp(provider: unknown): boolean {
  const p = provider as McpCapableProvider | undefined;
  try {
    return p?.getCapabilities?.()?.mcpSupport === true;
  } catch {
    return false;
  }
}

/**
 * The `mcpConfig` to put on a provider session config, or `undefined` when
 * the provider has no MCP support or the session never saved a selection.
 */
export function mcpConfigForProvider(
  provider: unknown,
  sessionConfig: Record<string, unknown> | undefined,
): SessionMcpConfig | undefined {
  if (!providerSupportsMcp(provider)) return undefined;
  return resolveSessionMcpConfig(sessionConfig);
}

/**
 * Session config keys only the agent itself sets. `mcpConfig` is resolved
 * from the session's server selection against the agent's own
 * `mcp-config.json`, and `additionalDirectories` from the files attached to
 * one prompt. A value for either that arrives in a client request (POST
 * /sessions, PUT /sessions/:id/config) or sits in a stored config is
 * dropped, so a web user can never make the agent start an arbitrary MCP
 * command or widen the folders the provider CLI may read.
 */
export const AGENT_OWNED_SESSION_CONFIG_KEYS = [
  "mcpConfig",
  "additionalDirectories",
] as const;

/** A copy of a session config without the agent-owned keys. */
export function withoutAgentOwnedConfig(
  config: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...(config ?? {}) };
  for (const key of AGENT_OWNED_SESSION_CONFIG_KEYS) delete copy[key];
  return copy;
}

/**
 * The config to give `provider.createSession` when a stored session is
 * (re)created: the stored config without agent-owned keys, plus the MCP
 * servers resolved from the session's selection when the provider supports
 * MCP.
 */
export function providerSessionConfig(
  provider: unknown,
  sessionConfig: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const mcpConfig = mcpConfigForProvider(provider, sessionConfig);
  return {
    ...withoutAgentOwnedConfig(sessionConfig),
    ...(mcpConfig ? { mcpConfig } : {}),
  };
}

/**
 * Push the current selection to an existing provider session. A provider
 * session that does not exist yet (agent restart) is fine: the caller's
 * recreate path passes `mcpConfig` to `createSession` instead.
 */
export async function applySessionMcpSelection(
  provider: unknown,
  sessionId: string,
  sessionConfig: Record<string, unknown> | undefined,
): Promise<void> {
  const mcpConfig = mcpConfigForProvider(provider, sessionConfig);
  if (!mcpConfig) return;
  const p = provider as McpCapableProvider;
  if (!p.configureSession) return;
  try {
    await p.configureSession.call(provider, sessionId, { mcpConfig });
  } catch {
    // Provider session not created yet; createSession carries mcpConfig.
  }
}
