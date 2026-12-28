/**
 * Instruction-file REST API Routes (BOFF-25847)
 *
 * CRUDL + safe KV-manifest sync of AGENTS.md / CLAUDE.md / GEMINI.md (and safe
 * custom names) inside a session's working directory, so the LLM CLI picks them
 * up.
 *
 * Security & safety invariants:
 *  - Strict filename validation (no `/`, `\`, `..`, null bytes).
 *  - `realpath` containment verification inside `workingDirectory` (and the
 *    session's configured `workingDirectory` when `sessionId` is supplied).
 *  - Refuses dangling symlinks, symlinks escaping `workingDirectory`, and any
 *    write/delete through a symbolic link.
 *  - Rejects oversized payloads (HTTP 413).
 *  - Tracks ONLY VibeControls-written files + SHA-256 hashes in a durable KV
 *    manifest (`InstructionManifestDatabase`) so sync and delete NEVER
 *    unexpectedly overwrite or delete user-authored or locally edited files.
 *
 * Mounted under /api/ai by the plugin system. Deletes are exposed as POST
 * (/instructions/delete) because the backend AI proxy only forwards GET/POST.
 */

import { Elysia, t } from "elysia";
import { readFile, unlink } from "node:fs/promises";
import type { SessionDatabase } from "../db/sessions.js";
import {
  sha256Hex,
  type InstructionManifestDatabase,
  type ManagedInstructionEntry,
} from "../db/instruction-manifest.js";
import {
  resolveContainedInstructionFile,
  resolveSafeWorkingDir,
} from "./safe-fs.js";

/** Max size for a single instruction file payload (256 KiB). */
export const MAX_INSTRUCTION_FILE_BYTES = 256 * 1024;
/** Max number of files accepted in a single /instructions/sync call. */
export const MAX_SYNC_FILES = 50;
/** Max combined UTF-8 payload size across all files in /instructions/sync (1 MiB). */
export const MAX_SYNC_TOTAL_BYTES = 1024 * 1024;

export interface InstructionRouteDeps {
  sessionDb: SessionDatabase;
  manifestDb?: InstructionManifestDatabase;
  /**
   * The folder an AI tool runs in when its session has no working folder
   * (every provider uses `workingDirectory || process.cwd()`). Instruction
   * files of such a session go there, so the tool reads them (BOFF-25847).
   */
  defaultWorkingDirectory?: () => string;
}

/** The 400 answer when no folder can be found for the files. */
export const NO_WORKING_DIRECTORY_ERROR =
  "No working folder for the instruction files: the session is not known on this agent. Open the session again, or send an explicit workingDirectory.";

// Canonical names the LLM CLIs read from cwd, plus a conservative custom allow.
const CANONICAL = new Set(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);

interface ResolvedWorkingDirInput {
  workingDir: string;
  sessionRoot?: string;
  /**
   * Set when the folder is the agent's own folder, used because the session
   * has no working folder: the id of that session. Other such sessions use
   * the same folder, so its files are tracked per session (BOFF-25847).
   */
  sharedSessionId?: string;
}

/** Answer of a sync or write that would replace another session's file. */
export function sharedFolderConflictReason(filename: string): string {
  return `'${filename}' in the agent's folder holds the instructions of another session that has no working folder of its own. Give this session its own working folder, or pass force=true to replace the file for both sessions.`;
}

/**
 * The sessions that keep a file in the agent's shared folder once
 * `sessionId` no longer asks for it.
 *
 * Only sessions that still exist on the agent count (`isLiveSession`): a
 * purged session never blocks another session's sync with
 * SHARED_FOLDER_CONFLICT, and never keeps its files from being pruned
 * (BOFF-25847).
 */
export function remainingSessionIds(
  entry: ManagedInstructionEntry | null,
  sessionId: string,
  isLiveSession: (id: string) => boolean = () => true,
): string[] {
  return (entry?.sessionIds ?? []).filter(
    (id) => id !== sessionId && isLiveSession(id),
  );
}

/**
 * True when a file in the agent's shared folder was asked for only by
 * sessions that no longer exist. Nobody uses such a file any more, so the
 * next prune in that folder removes it.
 */
export function isOrphanedSharedEntry(
  entry: ManagedInstructionEntry,
  isLiveSession: (id: string) => boolean,
): boolean {
  const ids = entry.sessionIds ?? [];
  return ids.length > 0 && !ids.some((id) => isLiveSession(id));
}

/**
 * Resolve the working directory from an explicit value and/or session config.
 * When a session already specifies a workingDirectory, it is returned as
 * `sessionRoot` so any explicit `workingDirectory` override must stay contained
 * within it.
 */
export function resolveWorkingDirInput(
  sessionDb: SessionDatabase,
  sessionId?: string,
  workingDirectory?: string,
  defaultWorkingDirectory: () => string = () => process.cwd(),
): ResolvedWorkingDirInput | null {
  let sessionRoot: string | undefined;
  let sessionKnown = false;
  if (sessionId) {
    const session = sessionDb.getById(sessionId);
    sessionKnown = Boolean(session);
    const wd = (session?.config as Record<string, unknown> | undefined)
      ?.workingDirectory;
    if (typeof wd === "string" && wd.trim()) {
      sessionRoot = wd.trim();
    }
  }

  if (workingDirectory && workingDirectory.trim()) {
    return { workingDir: workingDirectory.trim(), sessionRoot };
  }
  if (sessionRoot) {
    return { workingDir: sessionRoot, sessionRoot };
  }
  // A session started without a working folder (the web app's New Session
  // defaults) runs its AI tool in the agent's own folder: deliver the files
  // there, the place the tool reads them from (BOFF-25847).
  if (sessionKnown && sessionId) {
    const fallback = defaultWorkingDirectory().trim();
    if (fallback) {
      return {
        workingDir: fallback,
        sessionRoot: fallback,
        sharedSessionId: sessionId,
      };
    }
  }
  return null;
}

export interface InstructionSyncConflict {
  filename: string;
  path: string;
  code:
    | "UNMANAGED_FILE_CONFLICT"
    | "LOCAL_MODIFICATION_CONFLICT"
    | "SHARED_FOLDER_CONFLICT"
    | "UNSAFE_PATH";
  reason: string;
  managed: boolean;
}

export interface InstructionSyncFileResult {
  filename: string;
  path: string;
  status:
    | "written"
    | "updated"
    | "overwritten"
    | "unchanged"
    | "removed"
    | "conflict";
  bytes?: number;
  contentHash?: string;
  managed: boolean;
  reason?: string;
}

export function createInstructionRoutes(deps: InstructionRouteDeps) {
  const { sessionDb, manifestDb } = deps;
  const defaultWorkingDirectory =
    deps.defaultWorkingDirectory ?? (() => process.cwd());
  // Purged sessions drop out of the shared-folder bookkeeping (BOFF-25847).
  const isLiveSession = (id: string): boolean => Boolean(sessionDb.getById(id));
  const remaining = (
    entry: ManagedInstructionEntry | null,
    sessionId: string,
  ): string[] => remainingSessionIds(entry, sessionId, isLiveSession);

  return (
    new Elysia()
      // ── POST /instructions — write/update a single instruction file ───
      .post(
        "/instructions",
        async ({ body, set }) => {
          const contentBytes = Buffer.byteLength(body.content, "utf8");
          if (contentBytes > MAX_INSTRUCTION_FILE_BYTES) {
            set.status = 413;
            return {
              error: `Instruction file '${body.filename}' exceeds maximum size of ${MAX_INSTRUCTION_FILE_BYTES} bytes`,
              code: "PAYLOAD_TOO_LARGE",
              bytes: contentBytes,
              maxBytes: MAX_INSTRUCTION_FILE_BYTES,
            };
          }

          const wdInput = resolveWorkingDirInput(
            sessionDb,
            body.sessionId,
            body.workingDirectory,
            defaultWorkingDirectory,
          );
          if (!wdInput) {
            set.status = 400;
            return {
              error: NO_WORKING_DIRECTORY_ERROR,
              code: "NO_WORKING_DIRECTORY",
            };
          }

          let rootRealPath: string;
          let target: { filename: string; filePath: string; exists: boolean };
          try {
            const resolvedDir = await resolveSafeWorkingDir(
              wdInput.workingDir,
              {
                allowCreate: true,
                allowedRoot: wdInput.sessionRoot,
              },
            );
            rootRealPath = resolvedDir.realPath;
            target = await resolveContainedInstructionFile(
              rootRealPath,
              body.filename,
              { forWrite: true },
            );
          } catch (err) {
            set.status = 400;
            return {
              error: err instanceof Error ? err.message : "Invalid path",
            };
          }

          const newHash = sha256Hex(body.content);
          const shared = wdInput.sharedSessionId;
          const manifestEntry =
            manifestDb?.getFile(rootRealPath, target.filename) ?? null;

          if (target.exists) {
            let diskHash: string;
            try {
              const diskBytes = await readFile(target.filePath);
              diskHash = sha256Hex(diskBytes);
            } catch (err) {
              set.status = 500;
              return {
                error:
                  err instanceof Error
                    ? err.message
                    : "Failed to read existing instruction file",
              };
            }

            if (!manifestEntry && !body.force) {
              set.status = 409;
              return {
                error: `Refusing to overwrite unmanaged local file '${target.filename}' without force=true`,
                code: "UNMANAGED_FILE_CONFLICT",
                filename: target.filename,
                path: target.filePath,
                managed: false,
              };
            }

            if (
              manifestEntry &&
              diskHash !== manifestEntry.contentHash &&
              !body.force
            ) {
              set.status = 409;
              return {
                error: `Refusing to overwrite locally modified instruction file '${target.filename}' without force=true`,
                code: "LOCAL_MODIFICATION_CONFLICT",
                filename: target.filename,
                path: target.filePath,
                managed: true,
              };
            }

            if (
              shared &&
              manifestEntry &&
              diskHash !== newHash &&
              remaining(manifestEntry, shared).length > 0 &&
              !body.force
            ) {
              set.status = 409;
              return {
                error: sharedFolderConflictReason(target.filename),
                code: "SHARED_FOLDER_CONFLICT",
                filename: target.filename,
                path: target.filePath,
                managed: true,
              };
            }

            if (manifestEntry && diskHash === newHash) {
              const now = new Date().toISOString();
              const joinsShared =
                shared !== undefined &&
                !(manifestEntry.sessionIds ?? []).includes(shared);
              if (
                manifestDb &&
                (body.sourceId !== manifestEntry.sourceId ||
                  body.sourceScope !== manifestEntry.sourceScope ||
                  joinsShared)
              ) {
                await manifestDb.upsertFileDurable(rootRealPath, {
                  filename: target.filename,
                  contentHash: newHash,
                  bytes: contentBytes,
                  sourceId: body.sourceId ?? manifestEntry.sourceId,
                  sourceScope: body.sourceScope ?? manifestEntry.sourceScope,
                  ...(shared
                    ? {
                        sessionIds: [
                          ...remaining(manifestEntry, shared),
                          shared,
                        ],
                      }
                    : {}),
                  now,
                });
              }
              set.status = 200;
              return {
                path: target.filePath,
                filename: target.filename,
                bytes: contentBytes,
                contentHash: newHash,
                status: "unchanged" as const,
                managed: true,
                deliveredAt: manifestEntry.updatedAt,
              };
            }
          }

          const now = new Date().toISOString();
          try {
            await Bun.write(target.filePath, body.content);
            if (manifestDb) {
              await manifestDb.upsertFileDurable(rootRealPath, {
                filename: target.filename,
                contentHash: newHash,
                bytes: contentBytes,
                sourceId: body.sourceId,
                sourceScope: body.sourceScope,
                ...(shared ? { sessionIds: [shared] } : {}),
                now,
              });
            }
          } catch (err) {
            set.status = 500;
            return {
              error:
                err instanceof Error
                  ? err.message
                  : "Failed to write instruction file",
            };
          }

          const status = !target.exists
            ? "written"
            : body.force && !manifestEntry
              ? "overwritten"
              : "updated";

          set.status = 201;
          return {
            path: target.filePath,
            filename: target.filename,
            bytes: contentBytes,
            contentHash: newHash,
            status,
            managed: true,
            deliveredAt: now,
          };
        },
        {
          body: t.Object({
            filename: t.String({ minLength: 1 }),
            content: t.String(),
            sessionId: t.Optional(t.String()),
            workingDirectory: t.Optional(t.String()),
            force: t.Optional(t.Boolean()),
            sourceId: t.Optional(t.String()),
            sourceScope: t.Optional(t.String()),
          }),
        },
      )

      // ── POST /instructions/sync — safe KV-manifest sync ───────────────
      .post(
        "/instructions/sync",
        async ({ body, set }) => {
          if (body.files.length > MAX_SYNC_FILES) {
            set.status = 413;
            return {
              error: `Too many instruction files (${body.files.length}); maximum is ${MAX_SYNC_FILES}`,
              code: "PAYLOAD_TOO_LARGE",
              maxFiles: MAX_SYNC_FILES,
            };
          }

          let totalBytes = 0;
          for (const file of body.files) {
            const bytes = Buffer.byteLength(file.content, "utf8");
            if (bytes > MAX_INSTRUCTION_FILE_BYTES) {
              set.status = 413;
              return {
                error: `Instruction file '${file.filename}' exceeds maximum size of ${MAX_INSTRUCTION_FILE_BYTES} bytes`,
                code: "PAYLOAD_TOO_LARGE",
                filename: file.filename,
                bytes,
                maxBytes: MAX_INSTRUCTION_FILE_BYTES,
              };
            }
            totalBytes += bytes;
            if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
              set.status = 413;
              return {
                error: `Total instruction sync payload exceeds maximum size of ${MAX_SYNC_TOTAL_BYTES} bytes`,
                code: "PAYLOAD_TOO_LARGE",
                totalBytes,
                maxTotalBytes: MAX_SYNC_TOTAL_BYTES,
              };
            }
          }

          const wdInput = resolveWorkingDirInput(
            sessionDb,
            body.sessionId,
            body.workingDirectory,
            defaultWorkingDirectory,
          );
          if (!wdInput) {
            set.status = 400;
            return {
              error: NO_WORKING_DIRECTORY_ERROR,
              code: "NO_WORKING_DIRECTORY",
            };
          }

          let rootRealPath: string;
          const validatedInputs: Array<{
            filename: string;
            filePath: string;
            exists: boolean;
            content: string;
            bytes: number;
            sourceId?: string;
            sourceScope?: string;
          }> = [];

          // Validate working directory AND every requested filename / symlink
          // BEFORE mutating anything on disk so a single traversal or symlink
          // escape fails the request cleanly with HTTP 400.
          try {
            const resolvedDir = await resolveSafeWorkingDir(
              wdInput.workingDir,
              {
                allowCreate: true,
                allowedRoot: wdInput.sessionRoot,
              },
            );
            rootRealPath = resolvedDir.realPath;

            // Deduplicate by validated filename (later entry wins so callers
            // can pass `[...vibeFiles, ...agentFiles]` with clear precedence).
            const deduped = new Map<
              string,
              {
                filename: string;
                filePath: string;
                exists: boolean;
                content: string;
                bytes: number;
                sourceId?: string;
                sourceScope?: string;
              }
            >();
            for (const file of body.files) {
              const target = await resolveContainedInstructionFile(
                rootRealPath,
                file.filename,
                { forWrite: true },
              );
              deduped.set(target.filename, {
                filename: target.filename,
                filePath: target.filePath,
                exists: target.exists,
                content: file.content,
                bytes: Buffer.byteLength(file.content, "utf8"),
                sourceId: file.sourceId,
                sourceScope: file.sourceScope,
              });
            }
            validatedInputs.push(...deduped.values());
          } catch (err) {
            set.status = 400;
            return {
              error: err instanceof Error ? err.message : "Invalid path",
            };
          }

          const syncedAt = new Date().toISOString();
          const shared = wdInput.sharedSessionId;
          const written: string[] = [];
          const updated: string[] = [];
          const unchanged: string[] = [];
          const removed: string[] = [];
          const conflicts: InstructionSyncConflict[] = [];
          const results: InstructionSyncFileResult[] = [];
          const incomingNames = new Set(
            validatedInputs.map((item) => item.filename),
          );

          for (const item of validatedInputs) {
            const newHash = sha256Hex(item.content);
            const manifestEntry =
              manifestDb?.getFile(rootRealPath, item.filename) ?? null;

            if (item.exists) {
              const diskBytes = await readFile(item.filePath);
              const diskHash = sha256Hex(diskBytes);

              if (!manifestEntry && !body.force) {
                const reason = `Local file '${item.filename}' exists and is not managed by VibeControls; pass force=true to overwrite`;
                conflicts.push({
                  filename: item.filename,
                  path: item.filePath,
                  code: "UNMANAGED_FILE_CONFLICT",
                  reason,
                  managed: false,
                });
                results.push({
                  filename: item.filename,
                  path: item.filePath,
                  status: "conflict",
                  managed: false,
                  reason,
                });
                continue;
              }

              if (
                manifestEntry &&
                diskHash !== manifestEntry.contentHash &&
                !body.force
              ) {
                const reason = `Instruction file '${item.filename}' was modified locally after VibeControls wrote it; pass force=true to overwrite`;
                conflicts.push({
                  filename: item.filename,
                  path: item.filePath,
                  code: "LOCAL_MODIFICATION_CONFLICT",
                  reason,
                  managed: true,
                });
                results.push({
                  filename: item.filename,
                  path: item.filePath,
                  status: "conflict",
                  managed: true,
                  reason,
                });
                continue;
              }

              if (
                shared &&
                manifestEntry &&
                diskHash !== newHash &&
                remaining(manifestEntry, shared).length > 0 &&
                !body.force
              ) {
                const reason = sharedFolderConflictReason(item.filename);
                conflicts.push({
                  filename: item.filename,
                  path: item.filePath,
                  code: "SHARED_FOLDER_CONFLICT",
                  reason,
                  managed: true,
                });
                results.push({
                  filename: item.filename,
                  path: item.filePath,
                  status: "conflict",
                  managed: true,
                  reason,
                });
                continue;
              }

              if (manifestEntry && diskHash === newHash) {
                if (
                  shared &&
                  manifestDb &&
                  !(manifestEntry.sessionIds ?? []).includes(shared)
                ) {
                  await manifestDb.upsertFileDurable(rootRealPath, {
                    filename: item.filename,
                    contentHash: manifestEntry.contentHash,
                    bytes: manifestEntry.bytes,
                    sourceId: manifestEntry.sourceId,
                    sourceScope: manifestEntry.sourceScope,
                    sessionIds: [...remaining(manifestEntry, shared), shared],
                    now: syncedAt,
                  });
                }
                unchanged.push(item.filename);
                results.push({
                  filename: item.filename,
                  path: item.filePath,
                  status: "unchanged",
                  bytes: item.bytes,
                  contentHash: newHash,
                  managed: true,
                });
                continue;
              }
            }

            await Bun.write(item.filePath, item.content);
            if (manifestDb) {
              await manifestDb.upsertFileDurable(rootRealPath, {
                filename: item.filename,
                contentHash: newHash,
                bytes: item.bytes,
                sourceId: item.sourceId,
                sourceScope: item.sourceScope,
                ...(shared
                  ? {
                      sessionIds:
                        manifestEntry?.contentHash === newHash
                          ? [...remaining(manifestEntry, shared), shared]
                          : [shared],
                    }
                  : {}),
                now: syncedAt,
              });
            }

            if (!item.exists) {
              written.push(item.filename);
              results.push({
                filename: item.filename,
                path: item.filePath,
                status: "written",
                bytes: item.bytes,
                contentHash: newHash,
                managed: true,
              });
            } else {
              const status =
                body.force && !manifestEntry ? "overwritten" : "updated";
              updated.push(item.filename);
              results.push({
                filename: item.filename,
                path: item.filePath,
                status,
                bytes: item.bytes,
                contentHash: newHash,
                managed: true,
              });
            }
          }

          // Prune ONLY files previously recorded in the KV manifest that are no
          // longer in the desired set. Never touches user-authored files.
          const shouldPrune = body.prune !== false;
          if (shouldPrune && manifestDb) {
            const tracked = manifestDb.listFiles(rootRealPath);
            for (const entry of tracked) {
              if (incomingNames.has(entry.filename)) continue;

              // In the agent's shared folder, prune only what this session
              // asked for, and keep a file another session still uses.
              if (shared) {
                const mine = (entry.sessionIds ?? []).includes(shared);
                if (!mine && !isOrphanedSharedEntry(entry, isLiveSession)) {
                  continue;
                }
                const others = remaining(entry, shared);
                if (others.length > 0) {
                  await manifestDb.upsertFileDurable(rootRealPath, {
                    filename: entry.filename,
                    contentHash: entry.contentHash,
                    bytes: entry.bytes,
                    sourceId: entry.sourceId,
                    sourceScope: entry.sourceScope,
                    sessionIds: others,
                    now: syncedAt,
                  });
                  continue;
                }
              }

              let target: {
                filename: string;
                filePath: string;
                exists: boolean;
              };
              try {
                target = await resolveContainedInstructionFile(
                  rootRealPath,
                  entry.filename,
                  { forWrite: true },
                );
              } catch (err) {
                const reason =
                  err instanceof Error
                    ? err.message
                    : "Unsafe path during prune";
                conflicts.push({
                  filename: entry.filename,
                  path: entry.filename,
                  code: "UNSAFE_PATH",
                  reason,
                  managed: true,
                });
                continue;
              }

              if (target.exists) {
                const diskBytes = await readFile(target.filePath);
                const diskHash = sha256Hex(diskBytes);
                if (diskHash !== entry.contentHash && !body.force) {
                  const reason = `Refusing to prune '${entry.filename}' because it was modified locally; pass force=true to remove`;
                  conflicts.push({
                    filename: entry.filename,
                    path: target.filePath,
                    code: "LOCAL_MODIFICATION_CONFLICT",
                    reason,
                    managed: true,
                  });
                  results.push({
                    filename: entry.filename,
                    path: target.filePath,
                    status: "conflict",
                    managed: true,
                    reason,
                  });
                  continue;
                }
                await unlink(target.filePath);
              }

              await manifestDb.removeFileDurable(rootRealPath, entry.filename);
              removed.push(entry.filename);
              results.push({
                filename: entry.filename,
                path: target.filePath,
                status: "removed",
                managed: false,
              });
            }
          }

          const managedFiles = manifestDb
            ? manifestDb.listFiles(rootRealPath).map((e) => e.filename)
            : [];

          return {
            workingDirectory: rootRealPath,
            syncedAt,
            written,
            updated,
            unchanged,
            removed,
            conflicts,
            results,
            managedFiles,
          };
        },
        {
          body: t.Object({
            files: t.Array(
              t.Object({
                filename: t.String({ minLength: 1 }),
                content: t.String(),
                sourceId: t.Optional(t.String()),
                sourceScope: t.Optional(t.String()),
              }),
            ),
            sessionId: t.Optional(t.String()),
            workingDirectory: t.Optional(t.String()),
            prune: t.Optional(t.Boolean()),
            force: t.Optional(t.Boolean()),
          }),
        },
      )

      // ── GET /instructions — read instruction files present on disk ────
      .get(
        "/instructions",
        async ({ query, set }) => {
          const wdInput = resolveWorkingDirInput(
            sessionDb,
            query.sessionId,
            query.workingDirectory,
            defaultWorkingDirectory,
          );
          if (!wdInput) {
            set.status = 400;
            return {
              error: NO_WORKING_DIRECTORY_ERROR,
              code: "NO_WORKING_DIRECTORY",
            };
          }

          let rootRealPath: string;
          let dirExists: boolean;
          try {
            const resolvedDir = await resolveSafeWorkingDir(
              wdInput.workingDir,
              {
                allowCreate: false,
                allowedRoot: wdInput.sessionRoot,
              },
            );
            rootRealPath = resolvedDir.realPath;
            dirExists = resolvedDir.exists;
          } catch (err) {
            set.status = 400;
            return {
              error: err instanceof Error ? err.message : "Invalid path",
            };
          }

          // When an explicit filename is requested, reject invalid names or
          // symlink escapes with 400 instead of silently dropping them.
          const manifestEntries = manifestDb
            ? manifestDb.listFiles(rootRealPath)
            : [];
          const manifestByName = new Map(
            manifestEntries.map((e) => [e.filename, e]),
          );

          const names = query.filename
            ? [query.filename]
            : Array.from(new Set([...CANONICAL, ...manifestByName.keys()]));

          const files: Array<{
            filename: string;
            path: string;
            exists: boolean;
            content: string | null;
            managed: boolean;
            contentHash: string | null;
            locallyModified: boolean;
            deliveredAt: string | null;
            sourceId?: string;
            sourceScope?: string;
          }> = [];

          for (const name of names) {
            let target: { filename: string; filePath: string; exists: boolean };
            try {
              target = await resolveContainedInstructionFile(
                rootRealPath,
                name,
                { forWrite: false },
              );
            } catch (err) {
              if (query.filename) {
                set.status = 400;
                return {
                  error:
                    err instanceof Error ? err.message : "Invalid filename",
                };
              }
              continue;
            }

            const entry = manifestByName.get(target.filename) ?? null;
            let content: string | null = null;
            let diskHash: string | null = null;
            const exists = dirExists && target.exists;
            if (exists) {
              try {
                const raw = await readFile(target.filePath);
                content = raw.toString("utf8");
                diskHash = sha256Hex(raw);
              } catch {
                content = null;
              }
            }

            files.push({
              filename: target.filename,
              path: target.filePath,
              exists,
              content,
              managed: Boolean(entry),
              contentHash: diskHash,
              locallyModified: Boolean(
                entry && diskHash !== null && diskHash !== entry.contentHash,
              ),
              deliveredAt: entry?.updatedAt ?? null,
              ...(entry?.sourceId ? { sourceId: entry.sourceId } : {}),
              ...(entry?.sourceScope ? { sourceScope: entry.sourceScope } : {}),
            });
          }

          return { workingDirectory: rootRealPath, files };
        },
        {
          query: t.Object({
            filename: t.Optional(t.String()),
            sessionId: t.Optional(t.String()),
            workingDirectory: t.Optional(t.String()),
          }),
        },
      )

      // ── POST /instructions/delete — remove a managed instruction file ─
      .post(
        "/instructions/delete",
        async ({ body, set }) => {
          const wdInput = resolveWorkingDirInput(
            sessionDb,
            body.sessionId,
            body.workingDirectory,
            defaultWorkingDirectory,
          );
          if (!wdInput) {
            set.status = 400;
            return {
              error: NO_WORKING_DIRECTORY_ERROR,
              code: "NO_WORKING_DIRECTORY",
            };
          }

          let rootRealPath: string;
          let target: { filename: string; filePath: string; exists: boolean };
          try {
            const resolvedDir = await resolveSafeWorkingDir(
              wdInput.workingDir,
              {
                allowCreate: false,
                allowedRoot: wdInput.sessionRoot,
              },
            );
            rootRealPath = resolvedDir.realPath;
            target = await resolveContainedInstructionFile(
              rootRealPath,
              body.filename,
              { forWrite: true },
            );
          } catch (err) {
            set.status = 400;
            return {
              error: err instanceof Error ? err.message : "Invalid path",
            };
          }

          const manifestEntry =
            manifestDb?.getFile(rootRealPath, target.filename) ?? null;

          if (target.exists) {
            if (manifestDb && !manifestEntry && !body.force) {
              set.status = 409;
              return {
                error: `Refusing to delete unmanaged local file '${target.filename}' without force=true`,
                code: "UNMANAGED_FILE_CONFLICT",
                filename: target.filename,
                path: target.filePath,
                managed: false,
              };
            }

            if (manifestEntry && !body.force) {
              const diskBytes = await readFile(target.filePath);
              const diskHash = sha256Hex(diskBytes);
              if (diskHash !== manifestEntry.contentHash) {
                set.status = 409;
                return {
                  error: `Refusing to delete locally modified instruction file '${target.filename}' without force=true`,
                  code: "LOCAL_MODIFICATION_CONFLICT",
                  filename: target.filename,
                  path: target.filePath,
                  managed: true,
                };
              }
            }
          }

          // Another session without a working folder still uses this file
          // in the agent's folder: stop tracking it for this session only.
          const shared = wdInput.sharedSessionId;
          if (shared && manifestDb && manifestEntry && !body.force) {
            const others = remaining(manifestEntry, shared);
            if (others.length > 0) {
              await manifestDb.upsertFileDurable(rootRealPath, {
                filename: manifestEntry.filename,
                contentHash: manifestEntry.contentHash,
                bytes: manifestEntry.bytes,
                sourceId: manifestEntry.sourceId,
                sourceScope: manifestEntry.sourceScope,
                sessionIds: others,
              });
              return {
                success: true,
                filename: target.filename,
                path: target.filePath,
                removed: false,
                keptForOtherSessions: others.length,
              };
            }
          }

          try {
            if (target.exists) await unlink(target.filePath);
            if (manifestDb) {
              await manifestDb.removeFileDurable(rootRealPath, target.filename);
            }
          } catch (err) {
            set.status = 500;
            return {
              error:
                err instanceof Error
                  ? err.message
                  : "Failed to delete instruction file",
            };
          }
          return {
            success: true,
            filename: target.filename,
            path: target.filePath,
            removed: target.exists,
          };
        },
        {
          body: t.Object({
            filename: t.String({ minLength: 1 }),
            sessionId: t.Optional(t.String()),
            workingDirectory: t.Optional(t.String()),
            force: t.Optional(t.Boolean()),
          }),
        },
      )
  );
}
