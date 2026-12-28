/**
 * Instruction File Manifest Database (KV-backed) — BOFF-25847
 *
 * Tracks ONLY instruction files written by VibeControls per working directory
 * (keyed by canonical realpath), along with their SHA-256 content hash.
 *
 * This guarantees:
 *  - Sync never overwrites a user-authored file without explicit `force=true`.
 *  - Sync never overwrites a previously managed file that the user edited
 *    locally without explicit `force=true`.
 *  - Sync pruning and `/instructions/delete` only remove files VibeControls
 *    actually wrote (and that have not been modified locally).
 */

import { createHash } from "node:crypto";
import { KVStore, type KVLogger } from "./kv-store.js";
import type { StorageProvider } from "./storage-provider-types.js";

export interface ManagedInstructionEntry {
  filename: string;
  /** SHA-256 hex digest of the exact content last written by VibeControls. */
  contentHash: string;
  /** UTF-8 byte length last written by VibeControls. */
  bytes: number;
  /** Optional upstream instruction file ID (from VibeControls backend). */
  sourceId?: string;
  /** Optional scope label (e.g. "agent" | "vibe" | "manual"). */
  sourceScope?: string;
  /**
   * Sessions without a working folder of their own share the agent's folder
   * (BOFF-25847). For a file there, the ids of the sessions that asked for
   * it, so one session never replaces or prunes another session's rules.
   * Absent for files in a session's own working folder.
   */
  sessionIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface InstructionManifestRecord {
  /** Canonical realpath of the working directory (KV idField). */
  workingDirectory: string;
  /** Managed files keyed by validated filename. */
  files: Record<string, ManagedInstructionEntry>;
  updatedAt: string;
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export class InstructionManifestDatabase {
  private store: KVStore<InstructionManifestRecord>;

  constructor(storage: StorageProvider, logger?: KVLogger) {
    this.store = new KVStore<InstructionManifestRecord>(
      storage,
      "ai:instruction_manifests",
      "workingDirectory",
      logger,
    );
  }

  async hydrate(): Promise<void> {
    await this.store.hydrate();
  }

  close(): void {
    /* StorageProvider lifecycle is owned by the agent */
  }

  get(workingDirRealPath: string): InstructionManifestRecord | null {
    return this.store.get(workingDirRealPath);
  }

  getFile(
    workingDirRealPath: string,
    filename: string,
  ): ManagedInstructionEntry | null {
    return this.store.get(workingDirRealPath)?.files[filename] ?? null;
  }

  listFiles(workingDirRealPath: string): ManagedInstructionEntry[] {
    const rec = this.store.get(workingDirRealPath);
    if (!rec) return [];
    return Object.values(rec.files);
  }

  async upsertFileDurable(
    workingDirRealPath: string,
    entry: Omit<ManagedInstructionEntry, "createdAt" | "updatedAt"> & {
      now?: string;
    },
  ): Promise<ManagedInstructionEntry> {
    const now = entry.now ?? new Date().toISOString();
    const existingRec = this.store.get(workingDirRealPath);
    const prevEntry = existingRec?.files[entry.filename];
    const nextEntry: ManagedInstructionEntry = {
      filename: entry.filename,
      contentHash: entry.contentHash,
      bytes: entry.bytes,
      ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
      ...(entry.sourceScope !== undefined
        ? { sourceScope: entry.sourceScope }
        : {}),
      ...(entry.sessionIds !== undefined && entry.sessionIds.length > 0
        ? { sessionIds: [...new Set(entry.sessionIds)].sort() }
        : {}),
      createdAt: prevEntry?.createdAt ?? now,
      updatedAt: now,
    };

    const nextRec: InstructionManifestRecord = {
      workingDirectory: workingDirRealPath,
      files: {
        ...(existingRec?.files ?? {}),
        [entry.filename]: nextEntry,
      },
      updatedAt: now,
    };

    await this.store.putDurable(nextRec);
    return nextEntry;
  }

  async removeFileDurable(
    workingDirRealPath: string,
    filename: string,
  ): Promise<boolean> {
    const existingRec = this.store.get(workingDirRealPath);
    if (!existingRec || !(filename in existingRec.files)) {
      return false;
    }

    const nextFiles = { ...existingRec.files };
    delete nextFiles[filename];

    if (Object.keys(nextFiles).length === 0) {
      await this.store.deleteDurable(workingDirRealPath);
      return true;
    }

    await this.store.putDurable({
      workingDirectory: workingDirRealPath,
      files: nextFiles,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }
}
