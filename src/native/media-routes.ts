import { z } from "zod";

import {
  MAX_CHUNK_BYTES,
  MAX_MEDIA_BYTES,
  type MediaKind,
  type MediaRow,
  type MediaStore,
  UploadConflict,
} from "../lib/media-store.ts";
import { ApiError } from "./errors.ts";
import { json, readBytes, readJson, serveFile } from "./http.ts";

export const MAX_SINGLE_UPLOAD_BYTES = 100 * 1024 * 1024;

const MEDIA_KINDS = ["image", "voice", "audio", "video", "pdf", "file"] as const;
const OGG_TYPES = new Set(["audio/ogg", "audio/opus"]);
const kindSchema = z.enum(MEDIA_KINDS);
const durationSchema = z.coerce.number().finite().nonnegative().max(86_400);

const uploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().max(200).optional(),
  sizeBytes: z.number().int().positive().max(MAX_MEDIA_BYTES),
  kind: kindSchema.optional(),
  durationSeconds: durationSchema.nullish(),
  clientUploadId: z.string().min(8).max(100).optional(),
});

function parseKind(value: string | null): MediaKind | undefined {
  if (!value) return undefined;
  const parsed = kindSchema.safeParse(value);
  if (!parsed.success) throw new ApiError("bad_request", "Unknown media kind.");
  return parsed.data;
}

function parseDuration(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = durationSchema.safeParse(value);
  if (!parsed.success) throw new ApiError("bad_request", "Invalid media duration.");
  return parsed.data;
}

function decodeFileName(value: string | null): string {
  if (!value) throw new ApiError("bad_request", "X-Filename is required.");
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const asText = (value: unknown) => (typeof value === "string" ? value : null);

async function uploadMultipart(media: MediaStore, req: Request): Promise<MediaRow> {
  const body = await readBytes(req, MAX_SINGLE_UPLOAD_BYTES);
  const form = await new Response(Buffer.from(body), {
    headers: { "Content-Type": req.headers.get("content-type") ?? "" },
  })
    .formData()
    .catch(() => {
      throw new ApiError("bad_request", "Invalid multipart body.");
    });
  const file = form.get("file");
  if (!(file instanceof Blob)) {
    throw new ApiError("bad_request", "The multipart field 'file' is required.");
  }
  return media.saveStream(
    {
      fileName: file instanceof File && file.name ? file.name : "file",
      mimeType: file.type,
      kind: parseKind(asText(form.get("kind"))),
      durationSeconds: parseDuration(asText(form.get("durationSeconds"))),
    },
    file.stream(),
    MAX_SINGLE_UPLOAD_BYTES,
  );
}

export async function uploadMedia(media: MediaStore, req: Request): Promise<Response> {
  const contentType = req.headers.get("content-type") ?? "";
  if (Number(req.headers.get("content-length") ?? 0) > MAX_SINGLE_UPLOAD_BYTES) {
    throw new ApiError("too_large", "Use a resumable upload for large files.");
  }
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    return json({ media: media.json(await uploadMultipart(media, req)) }, 201);
  }
  if (!req.body) throw new ApiError("bad_request", "The file is empty.");
  const row = await media
    .saveStream(
      {
        fileName: decodeFileName(req.headers.get("x-filename")),
        mimeType: contentType,
        kind: parseKind(req.headers.get("x-media-kind")),
        durationSeconds: parseDuration(req.headers.get("x-duration-seconds")),
      },
      req.body,
      MAX_SINGLE_UPLOAD_BYTES,
    )
    .catch((error: unknown) => {
      if (error instanceof RangeError) {
        throw new ApiError("too_large", "Use a resumable upload for large files.");
      }
      throw error;
    });
  return json({ media: media.json(row) }, 201);
}

function uploadStatus(media: MediaStore, row: MediaRow, status = 200): Response {
  return json(
    {
      uploadId: row.id,
      offset: row.received_bytes,
      sizeBytes: row.size_bytes,
      chunkSize: MAX_CHUNK_BYTES,
      complete: row.state === "ready",
      media: row.state === "ready" ? media.json(row) : null,
    },
    status,
    { "Upload-Offset": String(row.received_bytes) },
  );
}

export async function createUpload(media: MediaStore, req: Request): Promise<Response> {
  const { clientUploadId, sizeBytes, ...descriptor } = await readJson(req, uploadSchema);
  const row = await media.createUpload(descriptor, sizeBytes, clientUploadId);
  return uploadStatus(media, row, row.received_bytes > 0 || row.state === "ready" ? 200 : 201);
}

function requireUpload(media: MediaStore, id: string): MediaRow {
  const row = media.get(id);
  if (!row || (row.state !== "uploading" && row.state !== "ready")) {
    throw new ApiError("not_found", "Upload not found.");
  }
  return row;
}

export function getUpload(media: MediaStore, id: string): Response {
  return uploadStatus(media, requireUpload(media, id));
}

/** The conflict carries the authoritative offset so a client resumes instead of restarting. */
async function withConflicts(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof UploadConflict)) throw error;
    throw new ApiError("conflict", error.message, { offset: error.offset });
  }
}

export function appendUpload(media: MediaStore, id: string, req: Request): Promise<Response> {
  requireUpload(media, id);
  const header = req.headers.get("upload-offset");
  const offset = Number(header);
  if (header === null || !Number.isSafeInteger(offset) || offset < 0) {
    throw new ApiError("bad_request", "Upload-Offset is required.");
  }
  return withConflicts(async () => {
    const chunk = await readBytes(req, MAX_CHUNK_BYTES);
    return uploadStatus(media, await media.appendChunk(id, offset, chunk));
  });
}

export function completeUpload(media: MediaStore, id: string): Promise<Response> {
  requireUpload(media, id);
  return withConflicts(async () => json({ media: media.json(await media.completeUpload(id)) }));
}

export async function downloadMedia(
  media: MediaStore,
  id: string,
  req: Request,
  format: string | null,
): Promise<Response> {
  const row = media.get(id);
  if (row?.state !== "ready" || !row.path || !(await Bun.file(row.path).exists())) {
    throw new ApiError("not_found", "File is not available.");
  }
  if (format === "m4a" && OGG_TYPES.has(row.mime_type)) {
    const path = await media.playablePath(row);
    if (path) {
      return serveFile(req, {
        path,
        name: `${row.file_name}.m4a`,
        mimeType: "audio/mp4",
        etag: `${row.id}-m4a`,
      });
    }
  }
  return serveFile(req, {
    path: row.path,
    name: row.file_name,
    mimeType: row.mime_type,
    etag: row.id,
  });
}
