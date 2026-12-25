/**
 * MCP Server Management REST API Routes
 *
 * List available MCP servers from config, and attach/detach
 * MCP servers to AI sessions.
 * Mounted at /api/ai by the plugin system.
 */

import { Elysia, t } from "elysia";
import { join } from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import type { SessionDatabase } from "../db/sessions.js";
import { getDataDir } from "../db/data-dir.js";

export interface McpRouteDeps {
  sessionDb: SessionDatabase;
}

interface PublicMcpServerConfig {
  id: string;
  name: string;
  command?: string;
  args?: string[];
  envKeys?: string[];
  url?: string;
  transport?: string;
}

interface McpConfigFile {
  mcpServers?: Record<
    string,
    {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      transport?: string;
    }
  >;
}

function extractEnvKeys(env: unknown): string[] | undefined {
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    return undefined;
  }
  const keys = Object.keys(env as Record<string, unknown>);
  return keys.length > 0 ? keys : undefined;
}

type RawMcpServer = NonNullable<McpConfigFile["mcpServers"]>[string];

/** Paths searched for the agent's MCP server list, first match wins. */
export function mcpConfigPaths(): string[] {
  return [
    join(getDataDir(), "mcp-config.json"),
    join(os.homedir(), ".config", "mcp", "config.json"),
  ];
}

/**
 * Read the agent's MCP server definitions, including `env`. Server side
 * only: never return the result to a client (use `loadMcpConfig`).
 */
export function loadRawMcpServers(): Record<string, RawMcpServer> {
  for (const configPath of mcpConfigPaths()) {
    try {
      const text = readFileSync(configPath, "utf-8");
      if (!text) continue;

      const config = JSON.parse(text) as McpConfigFile;
      if (!config.mcpServers || typeof config.mcpServers !== "object") continue;

      const servers: Record<string, RawMcpServer> = {};
      for (const [name, server] of Object.entries(config.mcpServers)) {
        if (!server || typeof server !== "object") continue;
        servers[name] = server;
      }
      return servers;
    } catch {
      continue;
    }
  }
  return {};
}

function loadMcpConfig(): PublicMcpServerConfig[] {
  return Object.entries(loadRawMcpServers()).map(([name, server]) => {
    const envKeys = extractEnvKeys(server.env);
    return {
      id: name,
      name,
      ...(server.command !== undefined ? { command: server.command } : {}),
      ...(server.args !== undefined ? { args: server.args } : {}),
      ...(envKeys ? { envKeys } : {}),
      ...(server.url !== undefined ? { url: server.url } : {}),
      ...(server.transport !== undefined
        ? { transport: server.transport }
        : {}),
    };
  });
}

/**
 * MCP configuration handed to providers that declare `mcpSupport`.
 * Shape matches the `--mcp-config` file Claude Code reads.
 */
export interface SessionMcpConfig {
  mcpServers: Record<string, RawMcpServer>;
}

/**
 * Resolve a session's stored MCP selection into the server definitions a
 * provider should start. Returns `undefined` when the session never saved
 * a selection, so the provider keeps its own default configuration. An
 * empty selection resolves to an empty server map: the session may use no
 * MCP server at all. Servers removed from the agent config since the
 * selection was saved are skipped.
 */
export function resolveSessionMcpConfig(
  sessionConfig: Record<string, unknown> | undefined,
): SessionMcpConfig | undefined {
  const selection = sessionConfig?.["mcpServers"];
  if (!Array.isArray(selection)) return undefined;
  const raw = loadRawMcpServers();
  const mcpServers: Record<string, RawMcpServer> = {};
  for (const entry of selection) {
    const id =
      entry && typeof entry === "object"
        ? (entry as { serverId?: unknown }).serverId
        : undefined;
    if (typeof id === "string" && raw[id]) {
      mcpServers[id] = raw[id];
    }
  }
  return { mcpServers };
}

export function createMcpRoutes(deps: McpRouteDeps) {
  const { sessionDb } = deps;

  // In-memory MCP-to-session attachment store (persisted in session config)
  function getSessionMcpServers(
    sessionId: string,
  ): Array<{ serverId: string; name: string; attachedAt: string }> {
    const session = sessionDb.getById(sessionId);
    if (!session) return [];
    const mcpServers = session.config?.mcpServers;
    if (!Array.isArray(mcpServers)) return [];
    return mcpServers as Array<{
      serverId: string;
      name: string;
      attachedAt: string;
    }>;
  }

  function setSessionMcpServers(
    sessionId: string,
    servers: Array<{ serverId: string; name: string; attachedAt: string }>,
  ): void {
    const session = sessionDb.getById(sessionId);
    if (!session) return;
    sessionDb.update(sessionId, {
      config: { ...session.config, mcpServers: servers },
    });
  }

  return (
    new Elysia()
      // ── GET /mcp/servers — List available MCP servers ────────────────
      .get("/mcp/servers", () => {
        const servers = loadMcpConfig();
        // Where to add servers when the list is empty (first path searched).
        return { servers, configPath: mcpConfigPaths()[0] };
      })

      // ── POST /sessions/:id/mcp — Attach MCP server(s) to session ────
      .post(
        "/sessions/:id/mcp",
        ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const available = loadMcpConfig();
          const availableIds = new Set(available.map((s) => s.id));
          const current = getSessionMcpServers(params.id);
          const currentIds = new Set(current.map((s) => s.serverId));

          const serverIds = Array.isArray(body.serverIds)
            ? body.serverIds
            : [body.serverIds];

          const attached: string[] = [];
          const skipped: string[] = [];
          const notFound: string[] = [];

          for (const sid of serverIds) {
            if (!availableIds.has(sid)) {
              notFound.push(sid);
            } else if (currentIds.has(sid)) {
              skipped.push(sid);
            } else {
              current.push({
                serverId: sid,
                name: sid,
                attachedAt: new Date().toISOString(),
              });
              attached.push(sid);
            }
          }

          if (attached.length > 0) {
            setSessionMcpServers(params.id, current);
          }

          if (notFound.length > 0) {
            set.status = 400;
            return {
              error: `MCP servers not found: ${notFound.join(", ")}`,
              attached,
              skipped,
              notFound,
            };
          }

          return { attached, skipped };
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            serverIds: t.Union([t.String(), t.Array(t.String())]),
          }),
        },
      )

      // ── POST /sessions/:id/mcp/selection — Replace the selection ─────
      // Sets exactly which configured servers the session may use. An
      // empty list means "no MCP servers". POST (not PUT) because the web
      // app reaches the agent through a GET/POST-only proxy.
      .post(
        "/sessions/:id/mcp/selection",
        ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const availableIds = new Set(loadMcpConfig().map((s) => s.id));
          const requested = [...new Set(body.serverIds)];
          const notFound = requested.filter((id) => !availableIds.has(id));
          if (notFound.length > 0) {
            set.status = 400;
            return {
              error: `MCP servers not found on this agent: ${notFound.join(", ")}`,
              notFound,
            };
          }

          const previous = new Map(
            getSessionMcpServers(params.id).map((s) => [s.serverId, s]),
          );
          const now = new Date().toISOString();
          const servers = requested.map(
            (sid) =>
              previous.get(sid) ?? {
                serverId: sid,
                name: sid,
                attachedAt: now,
              },
          );
          setSessionMcpServers(params.id, servers);
          return { servers };
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            serverIds: t.Array(t.String({ minLength: 1, maxLength: 256 }), {
              maxItems: 100,
            }),
          }),
        },
      )

      // ── GET /sessions/:id/mcp — List MCP servers attached to session ─
      .get(
        "/sessions/:id/mcp",
        ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const servers = getSessionMcpServers(params.id);
          const selected = Array.isArray(session.config?.mcpServers);
          return { servers, selected };
        },
        { params: t.Object({ id: t.String() }) },
      )

      // ── DELETE /sessions/:id/mcp/:serverId — Detach MCP server ───────
      .delete(
        "/sessions/:id/mcp/:serverId",
        ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const current = getSessionMcpServers(params.id);
          const filtered = current.filter(
            (s) => s.serverId !== params.serverId,
          );

          if (filtered.length === current.length) {
            set.status = 404;
            return { error: "MCP server not attached to this session" };
          }

          setSessionMcpServers(params.id, filtered);
          return { success: true };
        },
        {
          params: t.Object({ id: t.String(), serverId: t.String() }),
        },
      )
  );
}
