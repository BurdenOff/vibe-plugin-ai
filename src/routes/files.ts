/**
 * AI File Management REST API Routes
 *
 * Upload, list, and delete file attachments for AI sessions. Files live
 * under `{VIBECONTROLS_DATA_DIR}/ai-files/<sessionId>/` — the host agent
 * sets that env var to `.boff/vibecontrols/agents/{profile}/` so
 * uploaded files stay per-agent and survive or disappear with the
 * agent's local state.
 * Mounted at /api/ai/sessions by the plugin system.
 */

import { Elysia, t } from "elysia";
import { join } from "node:path";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import type { SessionDatabase } from "../db/sessions.js";
import type { FileDatabase } from "../db/files.js";
import { getDataDir } from "../db/data-dir.js";
import { isPathInside, safeBasename, safeJoinWithin } from "./safe-fs.js";

export interface FileRouteDeps {
  sessionDb: SessionDatabase;
  fileDb: FileDatabase;
}

const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per file
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB per request
const DEFAULT_MAX_FILE_COUNT = 20;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function maxFileBytes(): number {
  return readPositiveIntEnv("VIBE_AI_FILES_MAX_BYTES", DEFAULT_MAX_FILE_BYTES);
}

function maxTotalBytes(): number {
  return readPositiveIntEnv(
    "VIBE_AI_FILES_MAX_TOTAL_BYTES",
    DEFAULT_MAX_TOTAL_BYTES,
  );
}

function maxFileCount(): number {
  return readPositiveIntEnv("VIBE_AI_FILES_MAX_COUNT", DEFAULT_MAX_FILE_COUNT);
}

function filesBaseDir(): string {
  return join(getDataDir(), "ai-files");
}

function sanitizeDisplayFilename(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new Error(`Unsafe filename: ${rawName}`);
  }
  const base = rawName
    .trim()
    .replace(/^.*[\\/]/, "")
    .trim();
  if (!base || base === "." || base === ".." || base.length > 255) {
    throw new Error(`Unsafe filename: ${rawName}`);
  }
  return base;
}

function safeStorageBasename(displayFilename: string): string {
  try {
    return safeBasename(displayFilename);
  } catch {
    const ascii = displayFilename
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 120);
    const candidate = ascii && ascii !== "." && ascii !== ".." ? ascii : "file";
    return safeBasename(candidate);
  }
}

function resolveSessionDir(sessionId: string): string {
  const safeId = safeBasename(sessionId);
  if (safeId !== sessionId) {
    throw new Error(`Unsafe sessionId: ${sessionId}`);
  }
  return safeJoinWithin(filesBaseDir(), safeId);
}

function ensureSessionDir(sessionId: string): string {
  const dir = resolveSessionDir(sessionId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function createFileRoutes(deps: FileRouteDeps) {
  const { sessionDb, fileDb } = deps;

  return (
    new Elysia()
      // ── POST /sessions/:id/files — Upload file(s) ────────────────────
      .post(
        "/sessions/:id/files",
        async ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const files = Array.isArray(body.files) ? body.files : [body.files];

          if (files.length === 0) {
            set.status = 400;
            return { error: "No files provided" };
          }

          const countCap = maxFileCount();
          if (files.length > countCap) {
            set.status = 413;
            return {
              error: `Too many files; maximum is ${countCap} per request`,
            };
          }

          let sessionDir: string;
          try {
            sessionDir = resolveSessionDir(params.id);
          } catch (err) {
            set.status = 400;
            return {
              error: err instanceof Error ? err.message : "Invalid sessionId",
            };
          }

          const singleCap = maxFileBytes();
          const totalCap = maxTotalBytes();
          const staged: Array<{
            filename: string;
            mimeType: string;
            filePath: string;
            buffer: ArrayBuffer;
          }> = [];
          let declaredTotal = 0;
          let actualTotal = 0;

          for (const file of files) {
            if (!file || typeof file !== "object") continue;

            const f = file as {
              name?: string;
              type?: string;
              size?: number;
              arrayBuffer?: () => Promise<ArrayBuffer>;
            };

            let filename: string;
            let filePath: string;
            try {
              const rawName = f.name || `file-${crypto.randomUUID()}`;
              filename = sanitizeDisplayFilename(rawName);
              const storageName = safeStorageBasename(filename);
              filePath = safeJoinWithin(
                sessionDir,
                `${crypto.randomUUID()}-${storageName}`,
              );
            } catch (err) {
              set.status = 400;
              return {
                error: err instanceof Error ? err.message : "Invalid filename",
              };
            }

            if (typeof f.size === "number" && Number.isFinite(f.size)) {
              if (f.size > singleCap) {
                set.status = 413;
                return {
                  error: `File "${filename}" exceeds the ${singleCap}-byte limit`,
                };
              }
              declaredTotal += f.size;
              if (declaredTotal > totalCap) {
                set.status = 413;
                return {
                  error: `Total upload size exceeds the ${totalCap}-byte limit`,
                };
              }
            }

            if (!f.arrayBuffer) continue;

            const buffer = await f.arrayBuffer();
            if (buffer.byteLength > singleCap) {
              set.status = 413;
              return {
                error: `File "${filename}" exceeds the ${singleCap}-byte limit`,
              };
            }
            actualTotal += buffer.byteLength;
            if (actualTotal > totalCap) {
              set.status = 413;
              return {
                error: `Total upload size exceeds the ${totalCap}-byte limit`,
              };
            }

            staged.push({
              filename,
              mimeType: f.type || "application/octet-stream",
              filePath,
              buffer,
            });
          }

          if (staged.length > 0) {
            ensureSessionDir(params.id);
          }

          const results: Array<{
            id: string;
            filename: string;
            mimeType: string;
            size: number;
          }> = [];

          for (const item of staged) {
            await Bun.write(item.filePath, item.buffer);

            const record = fileDb.add({
              sessionId: params.id,
              filename: item.filename,
              mimeType: item.mimeType,
              size: item.buffer.byteLength,
              path: item.filePath,
            });

            results.push({
              id: record.id,
              filename: record.filename,
              mimeType: record.mimeType,
              size: record.size,
            });
          }

          set.status = 201;
          return { uploaded: results };
        },
        {
          params: t.Object({ id: t.String() }),
          type: "multipart/form-data",
          body: t.Object({
            files: t.Union([t.File(), t.Array(t.File())]),
          }),
        },
      )

      // ── GET /sessions/:id/files — List attached files ────────────────
      .get(
        "/sessions/:id/files",
        ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const files = fileDb.list(params.id);
          return {
            files: files.map((f) => ({
              id: f.id,
              filename: f.filename,
              mimeType: f.mimeType,
              size: f.size,
              createdAt: f.createdAt,
            })),
          };
        },
        { params: t.Object({ id: t.String() }) },
      )

      // ── DELETE /sessions/:id/files/:fileId — Remove attachment ───────
      .delete(
        "/sessions/:id/files/:fileId",
        async ({ params, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const file = fileDb.getById(params.fileId);
          if (!file) {
            set.status = 404;
            return { error: "File not found" };
          }
          if (file.sessionId !== params.id) {
            set.status = 404;
            return { error: "File not found in this session" };
          }

          let expectedSessionDir: string;
          try {
            expectedSessionDir = resolveSessionDir(params.id);
          } catch (err) {
            set.status = 400;
            return {
              success: false,
              error: err instanceof Error ? err.message : "Invalid sessionId",
            };
          }

          if (!isPathInside(file.path, expectedSessionDir)) {
            set.status = 400;
            return {
              success: false,
              error: "Stored file path escapes the session directory",
            };
          }

          // Delete file from disk first; propagate I/O errors (other than ENOENT)
          // while retaining metadata so the caller can safely retry deletion.
          try {
            if (existsSync(file.path)) {
              unlinkSync(file.path);
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT") {
              set.status = 500;
              return {
                success: false,
                error:
                  err instanceof Error
                    ? `Failed to delete file from disk: ${err.message}`
                    : "Failed to delete file from disk",
              };
            }
          }

          try {
            await fileDb.deleteDurable(params.fileId);
            return { success: true };
          } catch (err) {
            set.status = 500;
            return {
              success: false,
              error:
                err instanceof Error
                  ? `Failed to delete file record: ${err.message}`
                  : "Failed to delete file record",
            };
          }
        },
        {
          params: t.Object({ id: t.String(), fileId: t.String() }),
        },
      )
  );
}
