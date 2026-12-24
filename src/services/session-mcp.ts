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
