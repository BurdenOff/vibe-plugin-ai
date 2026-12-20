/**
 * Unit tests for security hardening in vibe-plugin-ai routes:
 * - GET /mcp/servers strips sensitive `env` values and exposes only `envKeys`.
 * - POST /sessions/:id/files & DELETE /sessions/:id/files/:fileId enforce
 *   safe path construction (safeBasename / safeJoinWithin / isPathInside) and
 *   file count/size caps returning 413 without partial writes.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionDatabase } from "../../db/sessions.js";
import { FileDatabase } from "../../db/files.js";
import { createMcpRoutes } from "../../routes/mcp.js";
import { createFileRoutes } from "../../routes/files.js";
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
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("GET /mcp/servers secret stripping", () => {
  it("omits raw env values and exposes only envKeys while keeping attach working", async () => {
    const dataDir = makeTempDataDir("vibe-ai-mcp-");
    const secretToken = "sk-super-secret-value-987654";
    const secondSecret = "ghp_another_secret_123456";

    writeFileSync(
      join(dataDir, "mcp-config.json"),
      JSON.stringify({
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: {
              API_KEY: secretToken,
              GITHUB_TOKEN: secondSecret,
            },
          },
          local: {
            url: "http://127.0.0.1:8080/mcp",
            transport: "sse",
            env: {},
          },
          broken: null,
        },
      }),
      "utf-8",
    );

    const sessionDb = new SessionDatabase(createMockStorage());
    const session = await sessionDb.create({
      name: "mcp-session",
      agentType: "claude",
    });
    const app = createMcpRoutes({ sessionDb });

    const res = await app.handle(new Request("http://localhost/mcp/servers"));
    expect(res.status).toBe(200);
    const rawBody = await res.text();
    expect(rawBody).not.toContain(secretToken);
    expect(rawBody).not.toContain(secondSecret);

    const json = JSON.parse(rawBody) as {
      servers: Array<Record<string, unknown>>;
    };
    expect(json.servers).toHaveLength(2);

    const github = json.servers.find((s) => s["id"] === "github");
    expect(github).toBeDefined();
    expect(github!["env"]).toBeUndefined();
    expect(github!["envKeys"]).toEqual(["API_KEY", "GITHUB_TOKEN"]);
    expect(github!["command"]).toBe("npx");
    expect(github!["args"]).toEqual([
      "-y",
      "@modelcontextprotocol/server-github",
    ]);

    const local = json.servers.find((s) => s["id"] === "local");
    expect(local).toBeDefined();
    expect(local!["env"]).toBeUndefined();
    expect(local!["envKeys"]).toBeUndefined();
    expect(local!["url"]).toBe("http://127.0.0.1:8080/mcp");

    const attachRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ serverIds: ["github"] }),
      }),
    );
    expect(attachRes.status).toBe(200);
    expect(await attachRes.json()).toEqual({
      attached: ["github"],
      skipped: [],
    });
  });
});

describe("File route traversal protection and upload caps", () => {
  it("sanitizes traversal filenames strictly inside session dir and omits host path", async () => {
    const dataDir = makeTempDataDir("vibe-ai-files-");
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const fileDb = new FileDatabase(storage);
    const session = await sessionDb.create({
      name: "upload-session",
      agentType: "claude",
    });
    const app = createFileRoutes({ sessionDb, fileDb });

    const form = new FormData();
    form.append(
      "files",
      new File(["safe payload"], "../../escaped.txt", { type: "text/plain" }),
    );

    const res = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/files`, {
        method: "POST",
        body: form,
      }),
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      uploaded: Array<Record<string, unknown>>;
    };
    expect(body.uploaded).toHaveLength(1);
    expect(body.uploaded[0]!["filename"]).toBe("escaped.txt");
    expect(body.uploaded[0]!["path"]).toBeUndefined();
    expect(body.uploaded[0]!["size"]).toBe(12);

    expect(existsSync(join(dataDir, "escaped.txt"))).toBe(false);
    expect(existsSync(join(dataDir, "ai-files", "escaped.txt"))).toBe(false);

    const sessionDir = join(dataDir, "ai-files", session.id);
    const entries = readdirSync(sessionDir);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEndWith("-escaped.txt");
  });

  it("preserves ordinary filenames with spaces, parentheses, and Unicode while keeping storage paths safe", async () => {
    const dataDir = makeTempDataDir("vibe-ai-files-unicode-");
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const fileDb = new FileDatabase(storage);
    const session = await sessionDb.create({
      name: "ordinary-session",
      agentType: "claude",
    });
    const app = createFileRoutes({ sessionDb, fileDb });

    const names = ["quarterly report.pdf", "résumé.pdf", "screenshot (1).png"];
    const form = new FormData();
    for (const name of names) {
      form.append(
        "files",
        new File(["ok"], name, { type: "application/octet-stream" }),
      );
    }

    const res = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/files`, {
        method: "POST",
        body: form,
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      uploaded: Array<{ filename: string; path?: string }>;
    };
    expect(body.uploaded.map((u) => u.filename)).toEqual(names);
    expect(body.uploaded.every((u) => u.path === undefined)).toBe(true);

    const sessionDir = join(dataDir, "ai-files", session.id);
    const entries = readdirSync(sessionDir);
    expect(entries).toHaveLength(3);
    for (const entry of entries) {
      expect(entry).toMatch(/^[A-Za-z0-9._-]+$/);
    }
  });

  it("rejects unsafe filenames with 400 and leaves no files on disk", async () => {
    const dataDir = makeTempDataDir("vibe-ai-files-badname-");
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const fileDb = new FileDatabase(storage);
    const session = await sessionDb.create({
      name: "badname-session",
      agentType: "claude",
    });
    const app = createFileRoutes({ sessionDb, fileDb });

    for (const badName of [
      "..",
      ".",
      "bad\0name.txt",
      `${"a".repeat(256)}.txt`,
    ]) {
      const form = new FormData();
      form.append("files", new File(["nope"], badName, { type: "text/plain" }));
      const res = await app.handle(
        new Request(`http://localhost/sessions/${session.id}/files`, {
          method: "POST",
          body: form,
        }),
      );
      expect(res.status).toBe(400);
    }

    expect(fileDb.list(session.id)).toHaveLength(0);
    expect(existsSync(join(dataDir, "ai-files", session.id))).toBe(false);
  });

  it("rejects unsafe sessionId on upload and delete with 400", async () => {
    const dataDir = makeTempDataDir("vibe-ai-files-badsess-");
    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const fileDb = new FileDatabase(storage);
    const badSessionId = "bad\\session";
    sessionDb.store.put({
      id: badSessionId,
      name: "bad-id",
      agentType: "claude",
      providerPlugin: "ai",
      status: "active",
      config: {},
      stats: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      terminatedAt: null,
    });
    const app = createFileRoutes({ sessionDb, fileDb });

    const form = new FormData();
    form.append("files", new File(["x"], "ok.txt", { type: "text/plain" }));
    const uploadRes = await app.handle(
      new Request(
        `http://localhost/sessions/${encodeURIComponent(badSessionId)}/files`,
        {
          method: "POST",
          body: form,
        },
      ),
    );
    expect(uploadRes.status).toBe(400);

    const outsideFile = join(dataDir, "keep-me.txt");
    writeFileSync(outsideFile, "do not delete");
    const goodSession = await sessionDb.create({
      name: "good-session",
      agentType: "claude",
    });
    const evilRec = fileDb.add({
      sessionId: goodSession.id,
      filename: "keep-me.txt",
      mimeType: "text/plain",
      size: 13,
      path: outsideFile,
    });
    const delRes = await app.handle(
      new Request(
        `http://localhost/sessions/${goodSession.id}/files/${evilRec.id}`,
        { method: "DELETE" },
      ),
    );
    expect(delRes.status).toBe(400);
    expect(existsSync(outsideFile)).toBe(true);
  });

  it("returns 413 when file count, single file size, or total size exceeds caps without partial writes", async () => {
    const dataDir = makeTempDataDir("vibe-ai-files-caps-");
    process.env["VIBE_AI_FILES_MAX_COUNT"] = "2";
    process.env["VIBE_AI_FILES_MAX_BYTES"] = "10";
    process.env["VIBE_AI_FILES_MAX_TOTAL_BYTES"] = "14";

    const storage = createMockStorage();
    const sessionDb = new SessionDatabase(storage);
    const fileDb = new FileDatabase(storage);
    const session = await sessionDb.create({
      name: "caps-session",
      agentType: "claude",
    });
    const app = createFileRoutes({ sessionDb, fileDb });

    // Exceeds count cap (3 > 2)
    const tooMany = new FormData();
    tooMany.append("files", new File(["a"], "1.txt"));
    tooMany.append("files", new File(["b"], "2.txt"));
    tooMany.append("files", new File(["c"], "3.txt"));
    const countRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/files`, {
        method: "POST",
        body: tooMany,
      }),
    );
    expect(countRes.status).toBe(413);

    // Exceeds single file cap (11 > 10)
    const tooBig = new FormData();
    tooBig.append("files", new File(["ok"], "ok.txt"));
    tooBig.append("files", new File(["01234567890"], "big.txt"));
    const sizeRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/files`, {
        method: "POST",
        body: tooBig,
      }),
    );
    expect(sizeRes.status).toBe(413);

    // Exceeds total cap (8 + 8 = 16 > 14)
    const totalTooBig = new FormData();
    totalTooBig.append("files", new File(["12345678"], "a.txt"));
    totalTooBig.append("files", new File(["12345678"], "b.txt"));
    const totalRes = await app.handle(
      new Request(`http://localhost/sessions/${session.id}/files`, {
        method: "POST",
        body: totalTooBig,
      }),
    );
    expect(totalRes.status).toBe(413);

    expect(fileDb.list(session.id)).toHaveLength(0);
    expect(existsSync(join(dataDir, "ai-files", session.id))).toBe(false);
  });
});
