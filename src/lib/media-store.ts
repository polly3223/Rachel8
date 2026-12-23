import type { Database } from "bun:sqlite";
import { constants, mkdirSync } from "node:fs";
import { chmod, copyFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";

import { logger } from "./logger.ts";

export type MediaKind = "image" | "voice" | "audio" | "video" | "pdf" | "file";
export type MediaState = "uploading" | "pending" | "ready" | "failed";

export interface MediaRow {
  id: string;
  owner_id: string;
  kind: MediaKind;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  received_bytes: number;
  duration_seconds: number | null;
  transcript: string | null;
  path: string | null;
  state: MediaState;
  client_upload_id: string | null;
  external_id: string | null;
  created_at: number;
}

export interface MediaJson {
  id: string;
  kind: MediaKind;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  transcript: string | null;
  state: MediaState;
  url: string;
}

export interface MediaDescriptor {
  fileName: string;
  mimeType?: string;
  kind?: MediaKind;
  durationSeconds?: number | null;
  transcript?: string | null;
  externalId?: string | null;
}

export class UploadConflict extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(message);
    this.offset = offset;
  }
}

export const MAX_MEDIA_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const STALE_UPLOAD_MS = 48 * 60 * 60 * 1000;
const UNSAFE_FILENAME_RE = /[^\p{L}\p{N}._ -]/gu;
const LEADING_DOTS_RE = /^\.+/;
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".aac": "audio/aac",
  ".csv": "text/csv",
  ".flac": "audio/flac",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".htm": "text/html",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".m4a": "audio/mp4",
  ".m4v": "video/mp4",
  ".md": "text/markdown",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
};

export function safeFileName(fileName: string): string {
  const cleaned = basename(fileName.replaceAll("\\", "/"))
    .normalize("NFC")
    .replace(UNSAFE_FILENAME_RE, "_")
    .replace(LEADING_DOTS_RE, "")
    .trim();
  const extension = extname(cleaned).slice(0, 16);
  const stem = cleaned.slice(0, cleaned.length - extname(cleaned).length).slice(0, 80);
  return `${stem}${extension}` || "file";
}

export function inferMimeType(fileName: string, declared?: string): string {
  const normalized = declared?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized !== "application/octet-stream" && MIME_RE.test(normalized)) return normalized;
  return MIME_BY_EXTENSION[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

export function inferMediaKind(mimeType: string): MediaKind {
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "file";
}

/** Opus granule positions always count 48 kHz samples; the last page holds the total. */
export function oggDurationSeconds(bytes: Uint8Array): number | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const page = buffer.lastIndexOf("OggS");
  if (page < 0 || page + 14 > buffer.length) return null;
  const samples = Number(buffer.readBigInt64LE(page + 6));
  return samples > 0 ? Math.round((samples / 48_000) * 10) / 10 : null;
}

function isInside(parent: string, path: string): boolean {
  return resolve(path).startsWith(`${resolve(parent)}${sep}`);
}

export interface MediaStoreOptions {
  db: Database;
  dir: string;
  ownerId: string;
  /** Files in these Rachel-owned directories are immutable, so they are served in place. */
  stableDirs?: string[];
}

/** Every downloadable file has an opaque id; clients never supply or receive a filesystem path. */
export class MediaStore {
  readonly dir: string;
  private readonly db: Database;
  private readonly ownerId: string;
  private readonly stableDirs: string[];
  private readonly busyUploads = new Set<string>();
  private readonly transcodes = new Map<string, Promise<string | null>>();

  constructor(options: MediaStoreOptions) {
    this.db = options.db;
    this.dir = options.dir;
    this.ownerId = options.ownerId;
    this.stableDirs = [options.dir, ...(options.stableDirs ?? [])];
  }

  get(id: string): MediaRow | null {
    return this.db
      .query("SELECT * FROM native_media WHERE id=? AND owner_id=?")
      .get(id, this.ownerId) as MediaRow | null;
  }

  json(row: MediaRow): MediaJson {
    return {
      id: row.id,
      kind: row.kind,
      fileName: row.file_name,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      durationSeconds: row.duration_seconds,
      transcript: row.transcript,
      state: row.state,
      url: `/v1/media/${row.id}`,
    };
  }

  private insert(
    descriptor: MediaDescriptor,
    fields: {
      state: MediaState;
      path?: string | null;
      sizeBytes?: number;
      receivedBytes?: number;
      clientUploadId?: string | null;
      id?: string;
    },
  ): MediaRow {
    const mimeType = inferMimeType(descriptor.fileName, descriptor.mimeType);
    return this.db
      .query(
        `INSERT INTO native_media(id,owner_id,kind,file_name,mime_type,size_bytes,received_bytes,
          duration_seconds,transcript,path,state,client_upload_id,external_id,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      )
      .get(
        fields.id ?? crypto.randomUUID(),
        this.ownerId,
        descriptor.kind ?? inferMediaKind(mimeType),
        safeFileName(descriptor.fileName),
        mimeType,
        fields.sizeBytes ?? 0,
        fields.receivedBytes ?? 0,
        descriptor.durationSeconds ?? null,
        descriptor.transcript ?? null,
        fields.path ?? null,
        fields.state,
        fields.clientUploadId ?? null,
        descriptor.externalId ?? null,
        Date.now(),
      ) as MediaRow;
  }

  /** Reserve a visible attachment before its bytes have arrived (for example, from Telegram). */
  createPending(descriptor: MediaDescriptor, sizeBytes = 0): MediaRow {
    return this.insert(descriptor, { state: "pending", sizeBytes });
  }

  async markReady(id: string, path: string): Promise<void> {
    const info = await stat(path);
    this.db.run("UPDATE native_media SET state='ready',path=?,size_bytes=? WHERE id=?", [
      path,
      info.size,
      id,
    ]);
  }

  markFailed(id: string): void {
    this.db.run("UPDATE native_media SET state='failed' WHERE id=? AND state<>'ready'", [id]);
  }

  byExternalId(externalId: string): MediaRow[] {
    return this.db
      .query("SELECT * FROM native_media WHERE external_id=? AND owner_id=? ORDER BY created_at")
      .all(externalId, this.ownerId) as MediaRow[];
  }

  pendingExternal(since: number): MediaRow[] {
    return this.db
      .query(
        "SELECT * FROM native_media WHERE state='pending' AND external_id IS NOT NULL AND created_at>=?",
      )
      .all(since) as MediaRow[];
  }

  private finalPath(id: string, fileName: string): string {
    return join(this.dir, `${id}-${safeFileName(fileName)}`);
  }

  /** Snapshot an artifact so later edits or deletions never change what was delivered. */
  async importFile(path: string, descriptor: Partial<MediaDescriptor> = {}): Promise<MediaRow> {
    const source = resolve(path);
    const info = await stat(source);
    if (!info.isFile()) throw new Error(`Not a file: ${basename(source)}`);
    const id = crypto.randomUUID();
    const fileName = descriptor.fileName ?? basename(source);
    let stored = source;
    if (!this.stableDirs.some((dir) => isInside(dir, source))) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      stored = this.finalPath(id, fileName);
      await copyFile(source, stored, constants.COPYFILE_FICLONE);
      await chmod(stored, 0o600);
    }
    return this.insert(
      { ...descriptor, fileName },
      { id, state: "ready", path: stored, sizeBytes: info.size },
    );
  }

  /** Stream one request body to disk without buffering it in memory. */
  async saveStream(
    descriptor: MediaDescriptor,
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
  ): Promise<MediaRow> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const path = this.finalPath(id, descriptor.fileName);
    const partial = `${path}.part`;
    let size = 0;
    const file = await open(partial, "wx", 0o600);
    try {
      for await (const chunk of body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new RangeError("File is too large for a single upload");
        await file.writeFile(chunk);
      }
      await file.close();
      await rename(partial, path);
    } catch (error) {
      await file.close().catch(() => undefined);
      await rm(partial, { force: true });
      throw error;
    }
    return this.insert(descriptor, { id, state: "ready", path, sizeBytes: size });
  }

  async createUpload(
    descriptor: MediaDescriptor,
    sizeBytes: number,
    clientUploadId?: string,
  ): Promise<MediaRow> {
    if (clientUploadId) {
      const existing = this.db
        .query("SELECT * FROM native_media WHERE owner_id=? AND client_upload_id=?")
        .get(this.ownerId, clientUploadId) as MediaRow | null;
      if (existing) return existing;
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const path = `${this.finalPath(id, descriptor.fileName)}.part`;
    const row = this.insert(descriptor, {
      id,
      state: "uploading",
      path,
      sizeBytes,
      clientUploadId,
    });
    await (await open(path, "wx", 0o600)).close();
    return row;
  }

  async appendChunk(id: string, offset: number, chunk: Uint8Array): Promise<MediaRow> {
    const row = this.get(id);
    if (row?.state !== "uploading" || !row.path) {
      throw new UploadConflict("Upload is not active", row?.received_bytes ?? 0);
    }
    if (offset !== row.received_bytes || this.busyUploads.has(id)) {
      throw new UploadConflict("Upload offset does not match", row.received_bytes);
    }
    if (offset + chunk.byteLength > row.size_bytes) {
      throw new UploadConflict("Chunk exceeds the declared file size", row.received_bytes);
    }
    this.busyUploads.add(id);
    try {
      const file = await open(row.path, "r+");
      try {
        let written = 0;
        while (written < chunk.byteLength) {
          const result = await file.write(
            chunk,
            written,
            chunk.byteLength - written,
            offset + written,
          );
          written += result.bytesWritten;
        }
      } finally {
        await file.close();
      }
      // The offset advances only after the whole chunk is durable enough to resume from.
      return this.db
        .query("UPDATE native_media SET received_bytes=? WHERE id=? RETURNING *")
        .get(offset + chunk.byteLength, id) as MediaRow;
    } finally {
      this.busyUploads.delete(id);
    }
  }

  async completeUpload(id: string): Promise<MediaRow> {
    const row = this.get(id);
    if (row?.state === "ready") return row;
    if (row?.state !== "uploading" || !row.path) throw new UploadConflict("Unknown upload", 0);
    if (row.received_bytes !== row.size_bytes || this.busyUploads.has(id)) {
      throw new UploadConflict("Upload is incomplete", row.received_bytes);
    }
    const path = this.finalPath(id, row.file_name);
    await rename(row.path, path);
    return this.db
      .query("UPDATE native_media SET state='ready',path=? WHERE id=? RETURNING *")
      .get(path, id) as MediaRow;
  }

  async cleanupStaleUploads(now = Date.now()): Promise<number> {
    const stale = this.db
      .query("SELECT * FROM native_media WHERE state='uploading' AND created_at<?")
      .all(now - STALE_UPLOAD_MS) as MediaRow[];
    for (const row of stale) {
      if (row.path) await rm(row.path, { force: true });
      this.db.run("DELETE FROM native_media WHERE id=?", [row.id]);
    }
    return stale.length;
  }

  /** Apple frameworks do not reliably open Ogg Opus, so offer a cached AAC rendition. */
  playablePath(row: MediaRow): Promise<string | null> {
    if (!row.path) return Promise.resolve(null);
    const running = this.transcodes.get(row.id);
    if (running) return running;
    const job = this.transcodeToAac(row.id, row.path).finally(() => this.transcodes.delete(row.id));
    this.transcodes.set(row.id, job);
    return job;
  }

  private async transcodeToAac(id: string, source: string): Promise<string | null> {
    const target = join(this.dir, "playback", `${id}.m4a`);
    if (await Bun.file(target).exists()) return target;
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const child = Bun.spawn(
        ["ffmpeg", "-y", "-v", "error", "-i", source, "-vn", "-c:a", "aac", "-b:a", "96k"].concat([
          "-movflags",
          "+faststart",
          "-f",
          "ipod",
          temporary,
        ]),
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      if ((await child.exited) !== 0) throw new Error("ffmpeg could not convert the audio");
      await rename(temporary, target);
      return target;
    } catch (error) {
      await rm(temporary, { force: true });
      logger.warn("Playback conversion unavailable", { error: String(error) });
      return null;
    }
  }
}
