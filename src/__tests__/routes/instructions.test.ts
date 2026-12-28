/**
 * BOFF-25847: Instruction Files & Safe KV-Manifest Sync Tests
 *
 * Verifies:
 *  - POST /instructions, GET /instructions, POST /instructions/sync, POST /instructions/delete
 *  - Strict filename validation & `realpath` symlink containment
 *  - Rejection of `..`, path separators, symlinks escaping workspace root,
 *    dangling symlinks, internal symlinks on write, and session root escape
 *  - Rejection of oversized single-file and sync payloads (HTTP 413)
 *  - Safe KV manifest tracking ONLY VibeControls-managed instruction files:
 *    - Never overwrites unmanaged user-authored files without `force: true`
 *    - Never overwrites locally edited managed files without `force: true`
 *    - Sync pruning deletes ONLY unmodified VibeControls-managed files
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockStorage } from "../helpers/mock-storage.js";
import { SessionDatabase } from "../../db/sessions.js";
import { InstructionManifestDatabase } from "../../db/instruction-manifest.js";
import {
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_SYNC_FILES,
  NO_WORKING_DIRECTORY_ERROR,
  createInstructionRoutes,
} from "../../routes/instructions.js";

describe("BOFF-25847: /instructions & /instructions/sync safety", () => {
  let workDir: string;
  let outsideDir: string;
  let sessionDb: SessionDatabase;
  let manifestDb: InstructionManifestDatabase;
  let app: ReturnType<typeof createInstructionRoutes>;

  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), "vibe-instr-work-"));
    outsideDir = mkdtempSync(join(tmpdir(), "vibe-instr-outside-"));
    const storage = createMockStorage();
    sessionDb = new SessionDatabase(storage);
    manifestDb = new InstructionManifestDatabase(storage);
    await Promise.all([sessionDb.hydrate(), manifestDb.hydrate()]);
    app = createInstructionRoutes({ sessionDb, manifestDb });
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it("writes, reads, updates, and deletes VibeControls-managed instruction files via KV manifest", async () => {
    // 1. Write AGENTS.md
    const writeRes = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: "# Rules v1\nNever run rm -rf.",
          sourceId: "instr-1",
          sourceScope: "agent",
        }),
      }),
    );
    expect(writeRes.status).toBe(201);
    const writeBody = (await writeRes.json()) as {
      status: string;
      managed: boolean;
      deliveredAt: string;
    };
    expect(writeBody.status).toBe("written");
    expect(writeBody.managed).toBe(true);
    expect(readFileSync(join(workDir, "AGENTS.md"), "utf8")).toBe(
      "# Rules v1\nNever run rm -rf.",
    );

    // 2. GET /instructions reports managed metadata
    const getRes = await app.handle(
      new Request(
        `http://localhost/instructions?workingDirectory=${encodeURIComponent(workDir)}`,
      ),
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      files: Array<{
        filename: string;
        exists: boolean;
        managed: boolean;
        locallyModified: boolean;
        sourceId?: string;
      }>;
    };
    const agents = getBody.files.find((f) => f.filename === "AGENTS.md");
    expect(agents?.exists).toBe(true);
    expect(agents?.managed).toBe(true);
    expect(agents?.locallyModified).toBe(false);
    expect(agents?.sourceId).toBe("instr-1");

    // 3. Updating managed file succeeds cleanly
    const updateRes = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: "# Rules v2\nUpdated rules.",
        }),
      }),
    );
    expect(updateRes.status).toBe(201);
    expect(((await updateRes.json()) as { status: string }).status).toBe(
      "updated",
    );

    // 4. Deleting managed unmodified file succeeds
    const delRes = await app.handle(
      new Request("http://localhost/instructions/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
        }),
      }),
    );
    expect(delRes.status).toBe(200);
    expect(existsSync(join(workDir, "AGENTS.md"))).toBe(false);
  });

  it("refuses to overwrite or delete unmanaged user-authored files or locally edited files without force=true", async () => {
    // User already wrote CLAUDE.md manually
    writeFileSync(join(workDir, "CLAUDE.md"), "# User hand-written rules\n");

    const overwriteRes = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "CLAUDE.md",
          content: "# Overwritten by platform",
        }),
      }),
    );
    expect(overwriteRes.status).toBe(409);
    expect(((await overwriteRes.json()) as { code: string }).code).toBe(
      "UNMANAGED_FILE_CONFLICT",
    );
    expect(readFileSync(join(workDir, "CLAUDE.md"), "utf8")).toBe(
      "# User hand-written rules\n",
    );

    // Delete unmanaged file also refused
    const deleteRes = await app.handle(
      new Request("http://localhost/instructions/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "CLAUDE.md",
        }),
      }),
    );
    expect(deleteRes.status).toBe(409);
    expect(existsSync(join(workDir, "CLAUDE.md"))).toBe(true);

    // Write a managed file then edit it locally
    await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: "# Platform v1",
        }),
      }),
    );
    writeFileSync(join(workDir, "AGENTS.md"), "# Locally customized by user");

    const modConflict = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: "# Platform v2",
        }),
      }),
    );
    expect(modConflict.status).toBe(409);
    expect(((await modConflict.json()) as { code: string }).code).toBe(
      "LOCAL_MODIFICATION_CONFLICT",
    );

    // Explicit force=true succeeds
    const forceRes = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: "# Platform v2",
          force: true,
        }),
      }),
    );
    expect(forceRes.status).toBe(201);
    expect(readFileSync(join(workDir, "AGENTS.md"), "utf8")).toBe(
      "# Platform v2",
    );
  });

  it("POST /instructions/sync writes/updates/prunes ONLY VibeControls-managed files and protects user files", async () => {
    // User-authored files on disk
    writeFileSync(join(workDir, "CLAUDE.md"), "# User CLAUDE.md");
    writeFileSync(join(workDir, "README.md"), "# Repo README");

    // First sync: AGENTS.md (new), GEMINI.md (new), CLAUDE.md (conflict with user file)
    const sync1 = await app.handle(
      new Request("http://localhost/instructions/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          files: [
            { filename: "AGENTS.md", content: "# Managed AGENTS v1" },
            { filename: "GEMINI.md", content: "# Managed GEMINI v1" },
            { filename: "CLAUDE.md", content: "# Platform CLAUDE" },
          ],
        }),
      }),
    );
    expect(sync1.status).toBe(200);
    const body1 = (await sync1.json()) as {
      written: string[];
      conflicts: Array<{ filename: string; code: string }>;
      managedFiles: string[];
    };
    expect(body1.written.sort()).toEqual(["AGENTS.md", "GEMINI.md"]);
    expect(body1.conflicts).toHaveLength(1);
    expect(body1.conflicts[0]?.filename).toBe("CLAUDE.md");
    expect(body1.conflicts[0]?.code).toBe("UNMANAGED_FILE_CONFLICT");
    expect(body1.managedFiles.sort()).toEqual(["AGENTS.md", "GEMINI.md"]);
    // User files untouched!
    expect(readFileSync(join(workDir, "CLAUDE.md"), "utf8")).toBe(
      "# User CLAUDE.md",
    );
    expect(readFileSync(join(workDir, "README.md"), "utf8")).toBe(
      "# Repo README",
    );

    // Second sync: remove GEMINI.md from desired list, update AGENTS.md
    const sync2 = await app.handle(
      new Request("http://localhost/instructions/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          files: [{ filename: "AGENTS.md", content: "# Managed AGENTS v2" }],
        }),
      }),
    );
    expect(sync2.status).toBe(200);
    const body2 = (await sync2.json()) as {
      updated: string[];
      removed: string[];
      managedFiles: string[];
    };
    expect(body2.updated).toEqual(["AGENTS.md"]);
    expect(body2.removed).toEqual(["GEMINI.md"]);
    expect(body2.managedFiles).toEqual(["AGENTS.md"]);
    expect(existsSync(join(workDir, "GEMINI.md"))).toBe(false);
    // User files STILL untouched!
    expect(readFileSync(join(workDir, "CLAUDE.md"), "utf8")).toBe(
      "# User CLAUDE.md",
    );
    expect(readFileSync(join(workDir, "README.md"), "utf8")).toBe(
      "# Repo README",
    );
  });

  it("rejects path traversal, symlinks escaping workspace root, dangling symlinks, and session root escape", async () => {
    const outsideTarget = join(outsideDir, "secret.txt");
    writeFileSync(outsideTarget, "SECRET");

    // 1. Traversal & separators rejected with 400
    for (const badName of [
      "../escape.md",
      "../../etc/passwd",
      "sub/AGENTS.md",
      "sub\\AGENTS.md",
      "..",
      ".",
    ]) {
      const res = await app.handle(
        new Request("http://localhost/instructions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workingDirectory: workDir,
            filename: badName,
            content: "pwned",
          }),
        }),
      );
      expect(res.status).toBe(400);
    }

    // 2. Symlink pointing outside workspace root rejected on POST, sync, GET, delete
    symlinkSync(outsideTarget, join(workDir, "AGENTS.md"));

    const writeSym = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: "OVERWRITTEN",
          force: true,
        }),
      }),
    );
    expect(writeSym.status).toBe(400);
    expect(readFileSync(outsideTarget, "utf8")).toBe("SECRET");

    const syncSym = await app.handle(
      new Request("http://localhost/instructions/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          files: [
            { filename: "CLAUDE.md", content: "should not be written" },
            { filename: "AGENTS.md", content: "OVERWRITTEN" },
          ],
          force: true,
        }),
      }),
    );
    expect(syncSym.status).toBe(400);
    // Pre-validation prevented partial write of CLAUDE.md too
    expect(existsSync(join(workDir, "CLAUDE.md"))).toBe(false);

    const readSym = await app.handle(
      new Request(
        `http://localhost/instructions?workingDirectory=${encodeURIComponent(workDir)}&filename=AGENTS.md`,
      ),
    );
    expect(readSym.status).toBe(400);

    const delSym = await app.handle(
      new Request("http://localhost/instructions/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          force: true,
        }),
      }),
    );
    expect(delSym.status).toBe(400);
    expect(readFileSync(outsideTarget, "utf8")).toBe("SECRET");

    // 3. Dangling symlink pointing outside workspace root rejected on write
    const danglingTarget = join(outsideDir, "does-not-exist-yet.md");
    symlinkSync(danglingTarget, join(workDir, "GEMINI.md"));
    const danglingRes = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "GEMINI.md",
          content: "should never be created outside",
          force: true,
        }),
      }),
    );
    expect(danglingRes.status).toBe(400);
    expect(existsSync(danglingTarget)).toBe(false);

    // 4. Explicit workingDirectory escaping session's workingDirectory rejected
    const session = await sessionDb.create({
      name: "scoped",
      agentType: "claude",
      providerPlugin: "claude",
      config: { workingDirectory: workDir },
    });
    const escapeWd = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          workingDirectory: outsideDir,
          filename: "CLAUDE.md",
          content: "escape",
        }),
      }),
    );
    expect(escapeWd.status).toBe(400);
  });

  it("rejects oversized single-file and sync payloads with HTTP 413", async () => {
    const oversized = "x".repeat(MAX_INSTRUCTION_FILE_BYTES + 1);
    const singleRes = await app.handle(
      new Request("http://localhost/instructions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          filename: "AGENTS.md",
          content: oversized,
        }),
      }),
    );
    expect(singleRes.status).toBe(413);

    const tooManyFiles = Array.from({ length: MAX_SYNC_FILES + 1 }, (_, i) => ({
      filename: `rule-${i}.md`,
      content: "ok",
    }));
    const syncTooMany = await app.handle(
      new Request("http://localhost/instructions/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workingDirectory: workDir,
          files: tooManyFiles,
        }),
      }),
    );
    expect(syncTooMany.status).toBe(413);
  });

  it("delivers the files of a session without a working folder to the folder its AI tool runs in", async () => {
    const agentHome = mkdtempSync(join(tmpdir(), "vibe-instr-home-"));
    try {
      const homeApp = createInstructionRoutes({
        sessionDb,
        manifestDb,
        defaultWorkingDirectory: () => agentHome,
      });
      // The web app's New Session defaults: no workingDirectory.
      const session = await sessionDb.create({
        name: "defaults",
        agentType: "claude",
        providerPlugin: "claude",
        config: {},
      });
      const sync = (files: Array<{ filename: string; content: string }>) =>
        homeApp.handle(
          new Request("http://localhost/instructions/sync", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: session.id, files, prune: true }),
          }),
        );

      const first = await sync([{ filename: "AGENTS.md", content: "# Rules" }]);
      expect(first.status).toBe(200);
      const body = (await first.json()) as {
        workingDirectory: string;
        written: string[];
      };
      expect(body.written).toEqual(["AGENTS.md"]);
      expect(readFileSync(join(agentHome, "AGENTS.md"), "utf8")).toBe(
        "# Rules",
      );

      // Unlinking the file removes the copy VibeControls wrote.
      const pruned = await sync([]);
      expect(pruned.status).toBe(200);
      expect(existsSync(join(agentHome, "AGENTS.md"))).toBe(false);
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  });

  it("keeps the rules of one session without a working folder when another one syncs", async () => {
    const agentHome = mkdtempSync(join(tmpdir(), "vibe-instr-shared-"));
    try {
      const homeApp = createInstructionRoutes({
        sessionDb,
        manifestDb,
        defaultWorkingDirectory: () => agentHome,
      });
      const a = await sessionDb.create({
        name: "a",
        agentType: "claude",
        providerPlugin: "claude",
        config: {},
      });
      const b = await sessionDb.create({
        name: "b",
        agentType: "claude",
        providerPlugin: "claude",
        config: {},
      });
      const post = (path: string, payload: Record<string, unknown>) =>
        homeApp.handle(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
      const agents = join(agentHome, "AGENTS.md");

      expect(
        (
          await post("/instructions/sync", {
            sessionId: a.id,
            files: [{ filename: "AGENTS.md", content: "# A" }],
          })
        ).status,
      ).toBe(200);

      // B asks for other text: refused, A's file stays.
      const clash = await post("/instructions/sync", {
        sessionId: b.id,
        files: [{ filename: "AGENTS.md", content: "# B" }],
      });
      const clashBody = (await clash.json()) as {
        conflicts: Array<{ code: string; reason: string }>;
      };
      expect(clashBody.conflicts[0]?.code).toBe("SHARED_FOLDER_CONFLICT");
      expect(clashBody.conflicts[0]?.reason).toContain(
        "Give this session its own working folder",
      );
      expect(readFileSync(agents, "utf8")).toBe("# A");

      // Single write is refused the same way.
      const single = await post("/instructions", {
        sessionId: b.id,
        filename: "AGENTS.md",
        content: "# B",
      });
      expect(single.status).toBe(409);
      expect(((await single.json()) as { code: string }).code).toBe(
        "SHARED_FOLDER_CONFLICT",
      );

      // B asks for the same text: both sessions now use the file.
      const same = await post("/instructions/sync", {
        sessionId: b.id,
        files: [{ filename: "AGENTS.md", content: "# A" }],
      });
      expect(
        ((await same.json()) as { unchanged: string[] }).unchanged,
      ).toEqual(["AGENTS.md"]);
      const realHome = (await homeApp
        .handle(
          new Request(
            `http://localhost/instructions?sessionId=${encodeURIComponent(a.id)}`,
          ),
        )
        .then((r) => r.json())) as { workingDirectory?: string };
      const dir = realHome.workingDirectory ?? agentHome;
      expect(manifestDb.getFile(dir, "AGENTS.md")?.sessionIds).toEqual(
        [a.id, b.id].sort(),
      );

      // B no longer wants it: the file stays for A.
      expect(
        (await post("/instructions/sync", { sessionId: b.id, files: [] }))
          .status,
      ).toBe(200);
      expect(readFileSync(agents, "utf8")).toBe("# A");
      expect(manifestDb.getFile(dir, "AGENTS.md")?.sessionIds).toEqual([a.id]);

      // B cannot delete the file A still uses; A can.
      const keep = await post("/instructions/delete", {
        sessionId: b.id,
        filename: "AGENTS.md",
      });
      expect(((await keep.json()) as { removed: boolean }).removed).toBe(false);
      expect(readFileSync(agents, "utf8")).toBe("# A");
      const gone = await post("/instructions/delete", {
        sessionId: a.id,
        filename: "AGENTS.md",
      });
      expect(gone.status).toBe(200);
      expect(existsSync(agents)).toBe(false);
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  });

  it("removes a shared file only for the session that deletes it while another still uses it", async () => {
    const agentHome = mkdtempSync(join(tmpdir(), "vibe-instr-shared-del-"));
    try {
      const homeApp = createInstructionRoutes({
        sessionDb,
        manifestDb,
        defaultWorkingDirectory: () => agentHome,
      });
      const ids: string[] = [];
      for (const name of ["a", "b"]) {
        const s = await sessionDb.create({
          name,
          agentType: "claude",
          providerPlugin: "claude",
          config: {},
        });
        ids.push(s.id);
        const res = await homeApp.handle(
          new Request("http://localhost/instructions/sync", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sessionId: s.id,
              files: [{ filename: "AGENTS.md", content: "# Shared" }],
            }),
          }),
        );
        expect(res.status).toBe(200);
      }
      const del = await homeApp.handle(
        new Request("http://localhost/instructions/delete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: ids[0], filename: "AGENTS.md" }),
        }),
      );
      const body = (await del.json()) as {
        removed: boolean;
        keptForOtherSessions?: number;
      };
      expect(body.removed).toBe(false);
      expect(body.keptForOtherSessions).toBe(1);
      expect(readFileSync(join(agentHome, "AGENTS.md"), "utf8")).toBe(
        "# Shared",
      );
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  });

  it("forgets a purged session in the shared folder: no conflict for the next session, and prune removes its files", async () => {
    const agentHome = mkdtempSync(join(tmpdir(), "vibe-instr-shared-purge-"));
    try {
      const homeApp = createInstructionRoutes({
        sessionDb,
        manifestDb,
        defaultWorkingDirectory: () => agentHome,
      });
      const post = (path: string, payload: Record<string, unknown>) =>
        homeApp.handle(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
      const newSession = (name: string) =>
        sessionDb.create({
          name,
          agentType: "claude",
          providerPlugin: "claude",
          config: {},
        });
      const a = await newSession("a");
      const b = await newSession("b");
      const agents = join(agentHome, "AGENTS.md");
      const gemini = join(agentHome, "GEMINI.md");

      const first = await post("/instructions/sync", {
        sessionId: a.id,
        files: [
          { filename: "AGENTS.md", content: "# A" },
          { filename: "GEMINI.md", content: "# A only" },
        ],
      });
      expect(first.status).toBe(200);
      await sessionDb.purge(a.id);

      // B asks for other text: A is gone, so nothing blocks it.
      const synced = await post("/instructions/sync", {
        sessionId: b.id,
        files: [{ filename: "AGENTS.md", content: "# B" }],
      });
      expect(synced.status).toBe(200);
      const body = (await synced.json()) as {
        conflicts: unknown[];
        updated: string[];
      };
      expect(body.conflicts).toEqual([]);
      expect(body.updated).toEqual(["AGENTS.md"]);
      expect(readFileSync(agents, "utf8")).toBe("# B");
      // A's file that nobody asks for any more is pruned in the same call.
      expect(existsSync(gemini)).toBe(false);

      const dir =
        (
          (await homeApp
            .handle(
              new Request(
                `http://localhost/instructions?sessionId=${encodeURIComponent(b.id)}`,
              ),
            )
            .then((r) => r.json())) as { workingDirectory?: string }
        ).workingDirectory ?? agentHome;
      expect(manifestDb.getFile(dir, "AGENTS.md")?.sessionIds).toEqual([b.id]);
      expect(manifestDb.getFile(dir, "GEMINI.md")).toBeNull();

      // B no longer wants the file: prune removes it.
      const pruned = await post("/instructions/sync", {
        sessionId: b.id,
        files: [],
      });
      expect(pruned.status).toBe(200);
      expect(existsSync(agents)).toBe(false);
      expect(manifestDb.getFile(dir, "AGENTS.md")).toBeNull();
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  });

  it("lets a session delete a shared file that only a purged session also used", async () => {
    const agentHome = mkdtempSync(
      join(tmpdir(), "vibe-instr-shared-purge-del-"),
    );
    try {
      const homeApp = createInstructionRoutes({
        sessionDb,
        manifestDb,
        defaultWorkingDirectory: () => agentHome,
      });
      const ids: string[] = [];
      for (const name of ["a", "b"]) {
        const s = await sessionDb.create({
          name,
          agentType: "claude",
          providerPlugin: "claude",
          config: {},
        });
        ids.push(s.id);
        const res = await homeApp.handle(
          new Request("http://localhost/instructions/sync", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sessionId: s.id,
              files: [{ filename: "AGENTS.md", content: "# Shared" }],
            }),
          }),
        );
        expect(res.status).toBe(200);
      }
      await sessionDb.purge(ids[0] as string);
      const del = await homeApp.handle(
        new Request("http://localhost/instructions/delete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: ids[1], filename: "AGENTS.md" }),
        }),
      );
      expect(del.status).toBe(200);
      expect(((await del.json()) as { removed: boolean }).removed).toBe(true);
      expect(existsSync(join(agentHome, "AGENTS.md"))).toBe(false);
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  });

  it("says what to do when the session is not known on the agent", async () => {
    const res = await app.handle(
      new Request("http://localhost/instructions/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "missing", files: [] }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toBe(NO_WORKING_DIRECTORY_ERROR);
    expect(body.code).toBe("NO_WORKING_DIRECTORY");
  });
});
