/**
 * Session attachments → provider contexts.
 *
 * Files uploaded with POST /sessions/:id/files[/base64] are stored on the
 * agent's disk. When a message names them (`attachmentIds`), the send and
 * stream routes turn each one into a `file` context for the provider:
 * small text files are inlined so every provider can read them, and every
 * file carries its absolute path in `metadata.path` so CLI tools that read
 * from disk (Claude Code, Codex, …) can open images and large files.
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FileDatabase } from "../db/files.js";

/** Text files up to this size are inlined into the prompt context. */
export const INLINE_TEXT_MAX_BYTES = 256 * 1024;

/** Most attachments a single message may reference. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;

export interface AttachmentContext {
  id: string;
  type: "file";
  content: string;
  metadata: {
    fileId: string;
    filename: string;
    mimeType: string;
    size: number;
    path: string;
    directory: string;
    inlined: boolean;
  };
}

export type AttachmentResolution =
  | { ok: true; contexts: AttachmentContext[] }
  | { ok: false; error: string; missing: string[] };

const TEXT_MIME_PREFIXES = ["text/"];
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
  "application/x-sh",
  "application/sql",
  "application/graphql",
  "application/x-ndjson",
]);

export function isTextMimeType(mimeType: string): boolean {
  return (
    TEXT_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix)) ||
    TEXT_MIME_TYPES.has(mimeType)
  );
}

/** Reject bytes that are clearly not UTF-8 text (NUL bytes). */
function looksLikeText(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 8192));
  return !sample.includes(0);
}

/**
 * Resolve the attachment ids of one message into provider contexts.
 * Every id must belong to `sessionId`; an unknown id fails the whole
 * message so a file is never silently dropped.
 */
export function resolveAttachmentContexts(
  fileDb: FileDatabase | undefined,
  sessionId: string,
  attachmentIds: readonly string[] | undefined,
): AttachmentResolution {
  const ids = [...new Set(attachmentIds ?? [])];
  if (ids.length === 0) return { ok: true, contexts: [] };
  if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      error: `A message can reference at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments`,
      missing: [],
    };
  }
  if (!fileDb) {
    return {
      ok: false,
      error: "File attachments are not available on this agent",
      missing: ids,
    };
  }

  const contexts: AttachmentContext[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const record = fileDb.getById(id);
    if (!record || record.sessionId !== sessionId) {
      missing.push(id);
      continue;
    }

    let inlineText: string | null = null;
    if (
      isTextMimeType(record.mimeType) &&
      record.size <= INLINE_TEXT_MAX_BYTES
    ) {
      try {
        const bytes = new Uint8Array(readFileSync(record.path));
        if (looksLikeText(bytes)) {
          inlineText = new TextDecoder("utf-8").decode(bytes);
        }
      } catch {
        missing.push(id);
        continue;
      }
    }

    const header = `Attached file "${record.filename}" (${record.mimeType}, ${record.size} bytes), saved on this machine at: ${record.path}`;
    contexts.push({
      id: record.id,
      type: "file",
      content: inlineText === null ? header : `${header}\n\n${inlineText}`,
      metadata: {
        fileId: record.id,
        filename: record.filename,
        mimeType: record.mimeType,
        size: record.size,
        path: record.path,
        directory: dirname(record.path),
        inlined: inlineText !== null,
      },
    });
  }

  if (missing.length > 0) {
    return {
      ok: false,
      error: `Attachment not found in this session: ${missing.join(", ")}. Attach the file again and resend.`,
      missing,
    };
  }
  return { ok: true, contexts };
}

/**
 * Contexts sent by a client with a message, minus the fields only the agent
 * may set. `metadata.directory` tells a provider CLI which folder it may
 * read (`--add-dir`); it is set by {@link resolveAttachmentContexts} for the
 * agent's own attachment folders and is removed from anything a client
 * sends.
 */
export function sanitizeClientContexts(
  contexts: unknown[] | undefined,
): unknown[] {
  return (contexts ?? []).map((context) => {
    if (!context || typeof context !== "object" || Array.isArray(context)) {
      return context;
    }
    const metadata = (context as { metadata?: unknown }).metadata;
    if (
      !metadata ||
      typeof metadata !== "object" ||
      Array.isArray(metadata) ||
      !("directory" in metadata)
    ) {
      return context;
    }
    const cleanMetadata: Record<string, unknown> = {
      ...(metadata as Record<string, unknown>),
    };
    delete cleanMetadata["directory"];
    return { ...(context as Record<string, unknown>), metadata: cleanMetadata };
  });
}
