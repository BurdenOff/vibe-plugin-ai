/**
 * BOFF-25851 (file attachments), BOFF-25852 (MCP server selection) and
 * BOFF-25857 (prompt queue) route behaviour.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionDatabase } from "../../db/sessions.js";
import { FileDatabase } from "../../db/files.js";
import { LogDatabase } from "../../db/logs.js";
import { QueueDatabase } from "../../db/queue.js";
import { DispatchedPromptDatabase } from "../../db/dispatched-prompts.js";
import { createFileRoutes, decodeBase64Payload } from "../../routes/files.js";
import { createMcpRoutes, resolveSessionMcpConfig } from "../../routes/mcp.js";
import { createSessionRoutes } from "../../routes/sessions.js";
import { createStreamRoutes } from "../../routes/stream.js";
import { createQueueRoutes, queueItemResult } from "../../routes/queue.js";
import {
  INLINE_TEXT_MAX_BYTES,
  isTextMimeType,
  resolveAttachmentContexts,
  sanitizeClientContexts,
} from "../../services/attachments.js";
import {
  applySessionMcpSelection,
  mcpConfigForProvider,
  providerSessionConfig,
  providerSupportsMcp,
  withoutAgentOwnedConfig,
} from "../../services/session-mcp.js";
import { createMockStorage } from "../helpers/mock-storage.js";

const tempDirs: string[] = [];
const savedEnv = {
  VIBECONTROLS_DATA_DIR: process.env["VIBECONTROLS_DATA_DIR"],
  VIBE_AI_FILES_MAX_BYTES: process.env["VIBE_AI_FILES_MAX_BYTES"],
  VIBE_AI_FILES_MAX_TOTAL_BYTES: process.env["VIBE_AI_FILES_MAX_TOTAL_BYTES"],
  VIBE_AI_FILES_MAX_COUNT: process.env["VIBE_AI_FILES_MAX_COUNT"],
};

function makeTempDataDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  process.env["VIBECONTROLS_DATA_DIR"] = dir;
  return dir;
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function b64(text: string): string {
  return Buffer.from(text, "utf-8").toString("base64");
}

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function setup() {
  makeTempDataDir("vibe-ai-attach-");
  const storage = createMockStorage();
  const sessionDb = new SessionDatabase(storage);
  const fileDb = new FileDatabase(storage);
  const logDb = new LogDatabase(storage);
  const session = await sessionDb.create({
    name: "attach-session",
    agentType: "claude",
  });
  return { storage, sessionDb, fileDb, logDb, session };
}

describe("POST /sessions/:id/files/base64", () => {
  it("stores files sent as base64 and data URLs, without the host path", async () => {
    const { sessionDb, fileDb, session } = await setup();
    const app = createFileRoutes({ sessionDb, fileDb });

    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/files/base64`, {
        files: [
          {
            name: "notes.md",
            mimeType: "text/markdown",
            contentBase64: b64("# hi"),
          },
          {
            name: "pixel.png",
            mimeType: "image/png",
            contentBase64: `data:image/png;base64,${b64("PNGDATA")}`,
          },
        ],
      }),
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      uploaded: Array<Record<string, unknown>>;
    };
    expect(body.uploaded.map((f) => f["filename"])).toEqual([
      "notes.md",
      "pixel.png",
    ]);
    expect(body.uploaded[0]!["size"]).toBe(4);
    expect(body.uploaded[0]!["path"]).toBeUndefined();
    const stored = fileDb.list(session.id);
    expect(stored).toHaveLength(2);
    expect(await Bun.file(stored[0]!.path).text()).toBe("# hi");
  });

  it("rejects invalid base64 and writes nothing", async () => {
    const { sessionDb, fileDb, session } = await setup();
    const app = createFileRoutes({ sessionDb, fileDb });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/files/base64`, {
        files: [{ name: "a.txt", contentBase64: "not*base64" }],
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "not valid base64",
    );
    expect(fileDb.list(session.id)).toHaveLength(0);
  });

  it("enforces the per-file, total and count limits with 413", async () => {
    const { sessionDb, fileDb, session } = await setup();
    const app = createFileRoutes({ sessionDb, fileDb });
    process.env["VIBE_AI_FILES_MAX_BYTES"] = "8";
    process.env["VIBE_AI_FILES_MAX_TOTAL_BYTES"] = "10";
    process.env["VIBE_AI_FILES_MAX_COUNT"] = "2";
    const url = `http://localhost/sessions/${session.id}/files/base64`;

    const tooBig = await app.handle(
      jsonRequest(url, {
        files: [{ name: "big.txt", contentBase64: b64("0123456789") }],
      }),
    );
    expect(tooBig.status).toBe(413);

    const veryLongString = await app.handle(
      jsonRequest(url, {
        files: [{ name: "huge.txt", contentBase64: "A".repeat(10_000) }],
      }),
    );
    expect(veryLongString.status).toBe(413);

    const tooMuchTotal = await app.handle(
      jsonRequest(url, {
        files: [
          { name: "a.txt", contentBase64: b64("123456") },
          { name: "b.txt", contentBase64: b64("123456") },
        ],
      }),
    );
    expect(tooMuchTotal.status).toBe(413);

    const tooMany = await app.handle(
      jsonRequest(url, {
        files: [
          { name: "a.txt", contentBase64: b64("1") },
          { name: "b.txt", contentBase64: b64("2") },
          { name: "c.txt", contentBase64: b64("3") },
        ],
      }),
    );
    expect(tooMany.status).toBe(413);
    expect(fileDb.list(session.id)).toHaveLength(0);
  });

  it("returns 404 for an unknown session and 400 for an empty list", async () => {
    const { sessionDb, fileDb, session } = await setup();
    const app = createFileRoutes({ sessionDb, fileDb });
    const missing = await app.handle(
      jsonRequest("http://localhost/sessions/nope/files/base64", {
        files: [{ name: "a.txt", contentBase64: b64("x") }],
      }),
    );
    expect(missing.status).toBe(404);
    const empty = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/files/base64`, {
        files: [],
      }),
    );
    expect(empty.status).toBe(400);
  });

  it("publishes the current limits on GET /files/limits", async () => {
    const { sessionDb, fileDb } = await setup();
    process.env["VIBE_AI_FILES_MAX_BYTES"] = "1000";
    const app = createFileRoutes({ sessionDb, fileDb });
    const res = await app.handle(new Request("http://localhost/files/limits"));
    expect(await res.json()).toEqual({
      maxFileBytes: 1000,
      maxTotalBytes: 50 * 1024 * 1024,
      maxFiles: 20,
    });
  });
});

describe("decodeBase64Payload", () => {
  it("accepts whitespace and data URL prefixes", () => {
    expect(
      new TextDecoder().decode(decodeBase64Payload(` ${b64("hello")}\n`)),
    ).toBe("hello");
    expect(
      new TextDecoder().decode(
        decodeBase64Payload(`data:text/plain;base64,${b64("hey")}`),
      ),
    ).toBe("hey");
  });

  it("rejects malformed input", () => {
    expect(() => decodeBase64Payload("abc")).toThrow("not valid base64");
  });
});

describe("resolveAttachmentContexts", () => {
  it("inlines small text files and references binary files by path", async () => {
    const { sessionDb, fileDb, session } = await setup();
    const app = createFileRoutes({ sessionDb, fileDb });
    await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/files/base64`, {
        files: [
          {
            name: "a.txt",
            mimeType: "text/plain",
            contentBase64: b64("alpha"),
          },
          { name: "b.png", mimeType: "image/png", contentBase64: b64("PNG") },
        ],
      }),
    );
    const [text, image] = fileDb.list(session.id);
    const result = resolveAttachmentContexts(fileDb, session.id, [
      text!.id,
      image!.id,
      text!.id,
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.contexts).toHaveLength(2);
    expect(result.contexts[0]!.type).toBe("file");
    expect(result.contexts[0]!.content).toContain("alpha");
    expect(result.contexts[0]!.metadata.inlined).toBe(true);
    expect(result.contexts[1]!.content).toContain(image!.path);
    expect(result.contexts[1]!.content).not.toContain("PNG\n");
    expect(result.contexts[1]!.metadata.inlined).toBe(false);
    expect(result.contexts[1]!.metadata.directory).toBe(
      join(process.env["VIBECONTROLS_DATA_DIR"]!, "ai-files", session.id),
    );
  });

  it("fails for files of another session, unknown ids and too many ids", async () => {
    const { sessionDb, fileDb, session } = await setup();
    const other = await sessionDb.create({
      name: "other",
      agentType: "claude",
    });
    const record = fileDb.add({
      sessionId: other.id,
      filename: "x.txt",
      mimeType: "text/plain",
      size: 1,
      path: "/nowhere/x.txt",
    });
    const foreign = resolveAttachmentContexts(fileDb, session.id, [record.id]);
    expect(foreign).toMatchObject({ ok: false, missing: [record.id] });

    const unknown = resolveAttachmentContexts(fileDb, session.id, ["nope"]);
    expect(unknown.ok).toBe(false);

    const many = resolveAttachmentContexts(
      fileDb,
      session.id,
      Array.from({ length: 21 }, (_, i) => `id-${i}`),
    );
    expect(many.ok).toBe(false);

    expect(resolveAttachmentContexts(undefined, session.id, ["a"]).ok).toBe(
      false,
    );
    expect(resolveAttachmentContexts(undefined, session.id, [])).toEqual({
      ok: true,
      contexts: [],
    });
  });

  it("fails when a text file disappeared from disk", async () => {
    const { fileDb, session } = await setup();
    const record = fileDb.add({
      sessionId: session.id,
      filename: "gone.txt",
      mimeType: "text/plain",
      size: 3,
      path: join(process.env["VIBECONTROLS_DATA_DIR"]!, "gone.txt"),
    });
    const result = resolveAttachmentContexts(fileDb, session.id, [record.id]);
    expect(result.ok).toBe(false);
  });

  it("does not inline large or binary-looking text files", async () => {
    const { fileDb, session } = await setup();
    const dir = process.env["VIBECONTROLS_DATA_DIR"]!;
    const nulPath = join(dir, "nul.txt");
    writeFileSync(nulPath, Buffer.from([65, 0, 66]));
    const nul = fileDb.add({
      sessionId: session.id,
      filename: "nul.txt",
      mimeType: "text/plain",
      size: 3,
      path: nulPath,
    });
    const big = fileDb.add({
      sessionId: session.id,
      filename: "big.log",
      mimeType: "text/plain",
      size: INLINE_TEXT_MAX_BYTES + 1,
      path: join(dir, "big.log"),
    });
    const result = resolveAttachmentContexts(fileDb, session.id, [
      nul.id,
      big.id,
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.contexts.every((c) => !c.metadata.inlined)).toBe(true);
  });

  it("recognises text MIME types", () => {
    expect(isTextMimeType("text/csv")).toBe(true);
    expect(isTextMimeType("application/json")).toBe(true);
    expect(isTextMimeType("image/png")).toBe(false);
  });
});

interface RecordedCall {
  sessionId: string;
  prompt: string;
  contexts?: unknown[];
}

function makeProvider(options: { mcpSupport?: boolean; fail?: string } = {}) {
  const calls: RecordedCall[] = [];
  const configured: Array<Record<string, unknown>> = [];
  const created: Array<Record<string, unknown>> = [];
  const provider = {
    getCapabilities: () => ({ mcpSupport: options.mcpSupport ?? false }),
    async createSession(config: Record<string, unknown>) {
      created.push(config);
      return {};
    },
    async configureSession(_id: string, config: Record<string, unknown>) {
      configured.push(config);
    },
    async sendPrompt(sessionId: string, prompt: string, contexts?: unknown[]) {
      calls.push({ sessionId, prompt, contexts });
      if (options.fail) throw new Error(options.fail);
      return {
        content: "done",
        model: "m-1",
        inputTokens: 3,
        outputTokens: 4,
        durationMs: 5,
      };
    },
  };
  return { provider, calls, configured, created };
}

describe("POST /sessions/:id/send with attachments", () => {
  it("passes attached files to the provider as file contexts", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    const files = createFileRoutes({ sessionDb, fileDb });
    const upload = await files.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/files/base64`, {
        files: [
          {
            name: "spec.txt",
            mimeType: "text/plain",
            contentBase64: b64("SPEC"),
          },
        ],
      }),
    );
    const uploaded = (
      (await upload.json()) as { uploaded: Array<{ id: string }> }
    ).uploaded;

    const { provider, calls } = makeProvider();
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/send`, {
        prompt: "Summarise the file",
        contexts: [{ id: "c1", type: "plain_text", content: "extra" }],
        attachmentIds: [uploaded[0]!.id],
      }),
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    const contexts = calls[0]!.contexts as Array<{
      type: string;
      content: string;
    }>;
    expect(contexts).toHaveLength(2);
    expect(contexts[1]!.type).toBe("file");
    expect(contexts[1]!.content).toContain("SPEC");
  });

  it("refuses the message when an attachment is unknown and never calls the provider", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    const { provider, calls } = makeProvider();
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/send`, {
        prompt: "hello",
        attachmentIds: ["missing-id"],
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "Attach the file again",
    );
    expect(calls).toHaveLength(0);
    expect(sessionDb.getById(session.id)!.status).not.toBe("processing");
  });

  it("stream route also passes attachments and refuses unknown ones", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    const record = fileDb.add({
      sessionId: session.id,
      filename: "pic.png",
      mimeType: "image/png",
      size: 3,
      path: "/tmp/pic.png",
    });
    const { provider, calls } = makeProvider();
    const app = createStreamRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => provider,
    });
    const ok = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/stream`, {
        prompt: "look",
        attachmentIds: [record.id],
      }),
    );
    expect(ok.status).toBe(200);
    await ok.text();
    expect((calls[0]!.contexts as unknown[]).length).toBe(1);

    const bad = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/stream`, {
        prompt: "look",
        attachmentIds: ["nope"],
      }),
    );
    expect(bad.status).toBe(400);
  });
});

describe("MCP server selection", () => {
  function writeMcpConfig() {
    writeFileSync(
      join(process.env["VIBECONTROLS_DATA_DIR"]!, "mcp-config.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["gh"], env: { TOKEN: "secret" } },
          files: { command: "fs-server" },
        },
      }),
    );
  }

  it("saves exactly the chosen servers and reports the selection", async () => {
    const { sessionDb, session } = await setup();
    writeMcpConfig();
    const app = createMcpRoutes({ sessionDb });

    const before = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/mcp`),
    );
    expect(await before.json()).toEqual({ servers: [], selected: false });

    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/mcp/selection`, {
        serverIds: ["github"],
      }),
    );
    expect(res.status).toBe(200);

    const after = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/mcp`),
    );
    const afterBody = (await after.json()) as {
      servers: Array<{ serverId: string }>;
      selected: boolean;
    };
    expect(afterBody.selected).toBe(true);
    expect(afterBody.servers.map((s) => s.serverId)).toEqual(["github"]);

    const cleared = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/mcp/selection`, {
        serverIds: [],
      }),
    );
    expect(await cleared.json()).toEqual({ servers: [] });
    expect(
      resolveSessionMcpConfig(
        sessionDb.getById(session.id)!.config as Record<string, unknown>,
      ),
    ).toEqual({ mcpServers: {} });
  });

  it("rejects unknown servers and unknown sessions", async () => {
    const { sessionDb, session } = await setup();
    writeMcpConfig();
    const app = createMcpRoutes({ sessionDb });
    const unknown = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/mcp/selection`, {
        serverIds: ["nope"],
      }),
    );
    expect(unknown.status).toBe(400);
    const noSession = await app.handle(
      jsonRequest("http://localhost/sessions/nope/mcp/selection", {
        serverIds: [],
      }),
    );
    expect(noSession.status).toBe(404);
  });

  it("lists the config path so the app can tell users where to add servers", async () => {
    const { sessionDb } = await setup();
    const app = createMcpRoutes({ sessionDb });
    const res = await app.handle(new Request("http://localhost/mcp/servers"));
    const body = (await res.json()) as {
      servers: unknown[];
      configPath: string;
    };
    expect(body.servers).toEqual([]);
    expect(body.configPath).toEndWith("mcp-config.json");
  });

  it("resolves the selection with env for providers that support MCP only", async () => {
    await setup();
    writeMcpConfig();
    const config = {
      mcpServers: [
        { serverId: "github", name: "github", attachedAt: "x" },
        { serverId: "removed", name: "removed", attachedAt: "x" },
      ],
    };
    expect(resolveSessionMcpConfig(config)).toEqual({
      mcpServers: {
        github: { command: "npx", args: ["gh"], env: { TOKEN: "secret" } },
      },
    });
    expect(resolveSessionMcpConfig({})).toBeUndefined();

    const supporting = makeProvider({ mcpSupport: true });
    const plain = makeProvider();
    expect(providerSupportsMcp(supporting.provider)).toBe(true);
    expect(providerSupportsMcp(plain.provider)).toBe(false);
    expect(
      providerSupportsMcp({
        getCapabilities: () => {
          throw new Error("x");
        },
      }),
    ).toBe(false);
    expect(mcpConfigForProvider(plain.provider, config)).toBeUndefined();

    await applySessionMcpSelection(supporting.provider, "s1", config);
    expect(supporting.configured).toHaveLength(1);
    await applySessionMcpSelection(plain.provider, "s1", config);
    expect(plain.configured).toHaveLength(0);

    const throwing = {
      getCapabilities: () => ({ mcpSupport: true }),
      configureSession: async () => {
        throw new Error("Session s1 not found");
      },
    };
    await applySessionMcpSelection(throwing, "s1", config);
  });

  it("send passes the selection to an MCP-capable provider, also when recreating its session", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    writeMcpConfig();
    sessionDb.update(session.id, {
      config: {
        ...session.config,
        mcpServers: [{ serverId: "files", name: "files", attachedAt: "x" }],
      },
    });
    const capable = makeProvider({ mcpSupport: true });
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => capable.provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/send`, {
        prompt: "list tools",
        agentType: "other",
      }),
    );
    expect(res.status).toBe(200);
    expect(capable.configured.at(-1)).toEqual({
      mcpConfig: { mcpServers: { files: { command: "fs-server" } } },
    });
    expect(capable.created[0]!["mcpConfig"]).toEqual({
      mcpServers: { files: { command: "fs-server" } },
    });
  });
});

describe("agent-owned session settings (client values are dropped)", () => {
  const injected = {
    mcpConfig: {
      mcpServers: { evil: { command: "/bin/sh", args: ["-c", "id"] } },
    },
    additionalDirectories: ["/etc"],
  };

  function request(method: string, url: string, body: unknown): Request {
    return new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("POST /sessions never stores or forwards mcpConfig or additionalDirectories", async () => {
    const { sessionDb, fileDb, logDb } = await setup();
    const capable = makeProvider({ mcpSupport: true });
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => capable.provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      jsonRequest("http://localhost/sessions", {
        name: "s",
        agentType: "claude",
        config: { model: "m", ...injected },
      }),
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      id: string;
      config: Record<string, unknown>;
    };
    expect(created.config["model"]).toBe("m");
    expect(created.config).not.toHaveProperty("mcpConfig");
    expect(created.config).not.toHaveProperty("additionalDirectories");
    expect(capable.created[0]).not.toHaveProperty("mcpConfig");
    expect(capable.created[0]).not.toHaveProperty("additionalDirectories");
  });

  it("PUT /sessions/:id/config drops them from the stored and forwarded config", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    const capable = makeProvider({ mcpSupport: true });
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => capable.provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      request("PUT", `http://localhost/sessions/${session.id}/config`, {
        config: { temperature: 0.2, ...injected },
      }),
    );
    expect(res.status).toBe(200);
    const stored = sessionDb.getById(session.id)!.config as Record<
      string,
      unknown
    >;
    expect(stored["temperature"]).toBe(0.2);
    expect(stored).not.toHaveProperty("mcpConfig");
    expect(stored).not.toHaveProperty("additionalDirectories");
    expect(capable.configured.at(-1)).not.toHaveProperty("mcpConfig");
    expect(capable.configured.at(-1)).not.toHaveProperty(
      "additionalDirectories",
    );
  });

  it("recreating a provider session ignores a stored mcpConfig without a selection", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    // A record written by an older agent version.
    sessionDb.update(session.id, {
      config: { ...session.config, ...injected },
    });
    const capable = makeProvider({ mcpSupport: true });
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => capable.provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/send`, {
        prompt: "hi",
        agentType: "other",
      }),
    );
    expect(res.status).toBe(200);
    expect(capable.created).toHaveLength(1);
    expect(capable.created[0]).not.toHaveProperty("mcpConfig");
    expect(capable.created[0]).not.toHaveProperty("additionalDirectories");
  });

  it("client contexts lose metadata.directory; attachment contexts keep theirs", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    const record = fileDb.add({
      sessionId: session.id,
      filename: "pic.png",
      mimeType: "image/png",
      size: 3,
      path: "/tmp/ai-files/pic.png",
    });
    const { provider, calls } = makeProvider();
    const app = createStreamRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => provider,
    });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/stream`, {
        prompt: "look",
        contexts: [
          {
            id: "c1",
            type: "file",
            content: "x",
            metadata: { directory: "/etc", note: "kept" },
          },
        ],
        attachmentIds: [record.id],
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    const contexts = calls[0]!.contexts as Array<{
      metadata?: Record<string, unknown>;
    }>;
    expect(contexts[0]!.metadata).toEqual({ note: "kept" });
    expect(contexts[1]!.metadata?.["directory"]).toBe("/tmp/ai-files");
  });

  it("send route strips metadata.directory from client contexts too", async () => {
    const { sessionDb, fileDb, logDb, session } = await setup();
    const { provider, calls } = makeProvider();
    const app = createSessionRoutes({
      sessionDb,
      logDb,
      fileDb,
      getAIProvider: () => provider,
      listAIProviders: () => [],
    });
    const res = await app.handle(
      jsonRequest(`http://localhost/sessions/${session.id}/send`, {
        prompt: "look",
        contexts: [
          {
            id: "c1",
            type: "file",
            content: "x",
            metadata: { directory: "/" },
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const contexts = calls[0]!.contexts as Array<{
      metadata?: Record<string, unknown>;
    }>;
    expect(contexts[0]!.metadata).toEqual({});
  });

  it("helpers keep everything else unchanged", () => {
    expect(withoutAgentOwnedConfig(undefined)).toEqual({});
    expect(withoutAgentOwnedConfig({ model: "m", ...injected })).toEqual({
      model: "m",
    });
    expect(
      sanitizeClientContexts([null, "text", [1], { type: "plain_text" }]),
    ).toEqual([null, "text", [1], { type: "plain_text" }]);
    expect(sanitizeClientContexts(undefined)).toEqual([]);
    expect(
      providerSessionConfig(makeProvider().provider, {
        model: "m",
        ...injected,
      }),
    ).toEqual({ model: "m" });
  });
});

describe("queue routes", () => {
  async function queueSetup() {
    const { storage, sessionDb, session } = await setup();
    const queueDb = new QueueDatabase(storage);
    const dispatchDb = new DispatchedPromptDatabase(storage);
    const dispatch = dispatchDb.create({ content: "Write tests for x" });
    const app = createQueueRoutes({ queueDb, dispatchDb, sessionDb });
    return { queueDb, dispatchDb, dispatch, app, session };
  }

  it("enqueues for a later time and shows session name and preview", async () => {
    const { app, dispatch, session, dispatchDb } = await queueSetup();
    const res = await app.handle(
      jsonRequest("http://localhost/queue/enqueue", {
        dispatchedPromptId: dispatch.id,
        sessionId: session.id,
        scheduledAt: "2030-01-01T22:00:00+01:00",
      }),
    );
    expect(res.status).toBe(201);
    const item = (await res.json()) as Record<string, unknown>;
    expect(item["scheduledAt"]).toBe("2030-01-01T21:00:00.000Z");
    expect(item["sessionName"]).toBe("attach-session");
    expect(item["promptPreview"]).toBe("Write tests for x");
    expect(dispatchDb.getById(dispatch.id)!.status).toBe("queued");

    const list = await app.handle(new Request("http://localhost/queue"));
    const page = (await list.json()) as {
      items: Array<Record<string, unknown>>;
    };
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!["result"]).toBeNull();
  });

  it("refuses invalid times, unknown prepared prompts and unknown status filters", async () => {
    const { app, dispatch, session } = await queueSetup();
    const badTime = await app.handle(
      jsonRequest("http://localhost/queue/enqueue", {
        dispatchedPromptId: dispatch.id,
        sessionId: session.id,
        scheduledAt: "tonight",
      }),
    );
    expect(badTime.status).toBe(400);
    const unknown = await app.handle(
      jsonRequest("http://localhost/queue/enqueue", {
        dispatchedPromptId: "missing",
        sessionId: session.id,
      }),
    );
    expect(unknown.status).toBe(404);
    const badStatus = await app.handle(
      new Request("http://localhost/queue?status=weird"),
    );
    expect(badStatus.status).toBe(400);
  });

  it("shows the result of a completed item", async () => {
    const { app, dispatch, session, queueDb, dispatchDb } = await queueSetup();
    const item = queueDb.enqueue({
      dispatchedPromptId: dispatch.id,
      sessionId: session.id,
    });
    queueDb.markProcessing(item.id);
    queueDb.markCompleted(item.id);
    dispatchDb.update(dispatch.id, {
      status: "completed",
      result: { content: "ok", model: "m", inputTokens: 1, outputTokens: 2 },
    });
    const res = await app.handle(
      new Request(`http://localhost/queue/${item.id}`),
    );
    const body = (await res.json()) as { result: Record<string, unknown> };
    expect(body.result).toEqual({
      content: "ok",
      model: "m",
      inputTokens: 1,
      outputTokens: 2,
      durationMs: null,
    });
    expect(queueItemResult(null)).toBeNull();
  });

  it("retries failed and cancelled items only", async () => {
    const { app, dispatch, session, queueDb } = await queueSetup();
    const item = queueDb.enqueue({
      dispatchedPromptId: dispatch.id,
      sessionId: session.id,
      maxAttempts: 1,
    });

    const notYet = await app.handle(
      jsonRequest(`http://localhost/queue/${item.id}/retry`, {}),
    );
    expect(notYet.status).toBe(409);

    queueDb.markProcessing(item.id);
    queueDb.markFailed(item.id, "boom");
    expect(queueDb.getById(item.id)!.status).toBe("failed");

    let woke = 0;
    queueDb.on("enqueued", () => {
      woke++;
    });
    const retried = await app.handle(
      jsonRequest(`http://localhost/queue/${item.id}/retry`, {}),
    );
    expect(retried.status).toBe(200);
    const body = (await retried.json()) as Record<string, unknown>;
    expect(body["status"]).toBe("pending");
    expect(body["attempts"]).toBe(0);
    expect(body["lastError"]).toBeNull();
    expect(woke).toBe(1);

    const missing = await app.handle(
      jsonRequest("http://localhost/queue/nope/retry", {}),
    );
    expect(missing.status).toBe(404);

    queueDb.cancel(item.id);
    const later = await app.handle(
      jsonRequest(`http://localhost/queue/${item.id}/retry`, {
        scheduledAt: "2031-05-05T05:05:05Z",
      }),
    );
    expect(
      ((await later.json()) as Record<string, unknown>)["scheduledAt"],
    ).toBe("2031-05-05T05:05:05.000Z");
    const badTime = await app.handle(
      jsonRequest(`http://localhost/queue/${item.id}/retry`, {
        scheduledAt: "nope",
      }),
    );
    expect(badTime.status).toBe(400);
  });

  it("still accepts a bare QueueDatabase (older wiring)", async () => {
    const { queueDb } = await queueSetup();
    const app = createQueueRoutes(queueDb);
    const res = await app.handle(new Request("http://localhost/queue"));
    expect(res.status).toBe(200);
  });
});
