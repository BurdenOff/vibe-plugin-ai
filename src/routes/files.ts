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

/** One file as received by either upload route, before it is written. */
interface IncomingFile {
  name?: string;
  type?: string;
  /** Size the client declared; checked before any bytes are read. */
  size?: number;
  read: () => Promise<Uint8Array>;
}

/** Public shape of an uploaded attachment (no host path). */
export interface UploadedFile {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

type StoreResult =
  | { ok: true; uploaded: UploadedFile[] }
  | { ok: false; status: number; error: string };

/**
 * Current upload limits. Exposed on GET /files/limits so clients can show
 * them before the user picks a file.
 */
export function currentFileLimits(): {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
} {
  return {
    maxFileBytes: maxFileBytes(),
    maxTotalBytes: maxTotalBytes(),
    maxFiles: maxFileCount(),
  };
}

/**
 * Validate every file against the count and size limits, then write them.
 * Nothing is written unless every file passes, so a rejected request never
 * leaves partial uploads behind.
 */
async function storeSessionFiles(
  sessionId: string,
  files: IncomingFile[],
  fileDb: FileDatabase,
): Promise<StoreResult> {
  if (files.length === 0) {
    return { ok: false, status: 400, error: "No files provided" };
  }

  const countCap = maxFileCount();
  if (files.length > countCap) {
    return {
      ok: false,
      status: 413,
      error: `Too many files; maximum is ${countCap} per request`,
    };
  }

  let sessionDir: string;
  try {
    sessionDir = resolveSessionDir(sessionId);
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: err instanceof Error ? err.message : "Invalid sessionId",
    };
  }

  const singleCap = maxFileBytes();
  const totalCap = maxTotalBytes();
  const staged: Array<{
    filename: string;
    mimeType: string;
    filePath: string;
    bytes: Uint8Array;
  }> = [];
  let declaredTotal = 0;
  let actualTotal = 0;

  for (const f of files) {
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
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : "Invalid filename",
      };
    }

    if (typeof f.size === "number" && Number.isFinite(f.size)) {
      if (f.size > singleCap) {
        return {
          ok: false,
          status: 413,
          error: `File "${filename}" exceeds the ${singleCap}-byte limit`,
        };
      }
      declaredTotal += f.size;
      if (declaredTotal > totalCap) {
        return {
          ok: false,
          status: 413,
          error: `Total upload size exceeds the ${totalCap}-byte limit`,
        };
      }
    }

    let bytes: Uint8Array;
    try {
      bytes = await f.read();
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error:
          err instanceof Error
            ? `Could not read "${filename}": ${err.message}`
            : `Could not read "${filename}"`,
      };
    }
    if (bytes.byteLength > singleCap) {
      return {
        ok: false,
        status: 413,
        error: `File "${filename}" exceeds the ${singleCap}-byte limit`,
      };
    }
    actualTotal += bytes.byteLength;
    if (actualTotal > totalCap) {
      return {
        ok: false,
        status: 413,
        error: `Total upload size exceeds the ${totalCap}-byte limit`,
      };
    }

    staged.push({
      filename,
      mimeType: normalizeMimeType(f.type),
      filePath,
      bytes,
    });
  }

  if (staged.length > 0) {
    ensureSessionDir(sessionId);
  }

  const uploaded: UploadedFile[] = [];
  for (const item of staged) {
    await Bun.write(item.filePath, item.bytes);

    const record = fileDb.add({
      sessionId,
      filename: item.filename,
      mimeType: item.mimeType,
      size: item.bytes.byteLength,
      path: item.filePath,
    });

    uploaded.push({
      id: record.id,
      filename: record.filename,
      mimeType: record.mimeType,
      size: record.size,
    });
  }

  return { ok: true, uploaded };
}

const MIME_TYPE_PATTERN =
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

function normalizeMimeType(raw: string | undefined): string {
  const value = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return value && value.length <= 127 && MIME_TYPE_PATTERN.test(value)
    ? value
    : "application/octet-stream";
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Decode standard base64, accepting an optional `data:<mime>;base64,` prefix
 * (what `FileReader.readAsDataURL` produces in the browser).
 */
export function decodeBase64Payload(input: string): Uint8Array {
  const comma = input.startsWith("data:") ? input.indexOf(",") : -1;
  const raw = (comma >= 0 ? input.slice(comma + 1) : input).replace(/\s+/g, "");
  if (raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw)) {
    throw new Error("content is not valid base64");
  }
  return Uint8Array.from(Buffer.from(raw, "base64"));
}

/** Upper bound for one base64 string, derived from the per-file limit. */
function maxBase64Length(): number {
  // 4 chars per 3 bytes, plus room for a data-URL prefix.
  return Math.ceil(maxFileBytes() / 3) * 4 + 256;
}

export function createFileRoutes(deps: FileRouteDeps) {
  const { sessionDb, fileDb } = deps;

  return (
    new Elysia()
      // ── GET /files/limits — Upload limits for clients ────────────────
      .get("/files/limits", () => currentFileLimits())

      // ── POST /sessions/:id/files — Upload file(s), multipart ────────
      .post(
        "/sessions/:id/files",
        async ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const raw = Array.isArray(body.files) ? body.files : [body.files];
          const files: IncomingFile[] = raw
            .filter((file): file is File => !!file && typeof file === "object")
            .map((file) => ({
              name: file.name,
              type: file.type,
              size: file.size,
              read: async () => new Uint8Array(await file.arrayBuffer()),
            }));

          const result = await storeSessionFiles(params.id, files, fileDb);
          if (!result.ok) {
            set.status = result.status;
            return { error: result.error };
          }
          set.status = 201;
          return { uploaded: result.uploaded };
        },
        {
          params: t.Object({ id: t.String() }),
          type: "multipart/form-data",
          body: t.Object({
            files: t.Union([t.File(), t.Array(t.File())]),
          }),
        },
      )

      // ── POST /sessions/:id/files/base64 — Upload file(s), JSON ───────
      // The web app reaches the agent through a JSON-only GraphQL proxy,
      // so it cannot send multipart bodies. Same limits and path rules as
      // the multipart route.
      .post(
        "/sessions/:id/files/base64",
        async ({ params, body, set }) => {
          const session = sessionDb.getById(params.id);
          if (!session) {
            set.status = 404;
            return { error: "Session not found" };
          }

          const lengthCap = maxBase64Length();
          for (const file of body.files) {
            if (file.contentBase64.length > lengthCap) {
              set.status = 413;
              return {
                error: `File "${file.name}" exceeds the ${maxFileBytes()}-byte limit`,
              };
            }
          }

          const files: IncomingFile[] = body.files.map((file) => ({
            name: file.name,
            type: file.mimeType,
            size: file.size,
            read: async () => decodeBase64Payload(file.contentBase64),
          }));

          const result = await storeSessionFiles(params.id, files, fileDb);
          if (!result.ok) {
            set.status = result.status;
            return { error: result.error };
          }
          set.status = 201;
          return { uploaded: result.uploaded };
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            files: t.Array(
              t.Object({
                name: t.String({ minLength: 1, maxLength: 1024 }),
                mimeType: t.Optional(t.String({ maxLength: 255 })),
                size: t.Optional(t.Number({ minimum: 0 })),
                contentBase64: t.String(),
              }),
            ),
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
