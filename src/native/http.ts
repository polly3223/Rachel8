import type { z } from "zod";

import { ApiError } from "./errors.ts";

const JSON_BODY_LIMIT = 2 * 1024 * 1024;
const RANGE_RE = /^bytes=(\d*)-(\d*)$/;

export const API_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
} as const;

// Only passive formats keep their type. Anything a browser could execute is downloaded as bytes.
const PASSIVE_TYPE_RE =
  /^(?:image\/(?:png|jpeg|gif|webp|heic)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf|text\/plain)$/;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...API_HEADERS, ...headers } });
}

export function errorResponse(error: ApiError): Response {
  return json({ error: error.message, code: error.code, ...error.details }, error.status);
}

/** Read a bounded body without trusting Content-Length. */
export async function readBytes(req: Request, limit: number): Promise<Uint8Array> {
  if (Number(req.headers.get("content-length") ?? 0) > limit) {
    throw new ApiError("too_large", "Request body is too large.");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    const bytes = chunk as Uint8Array;
    size += bytes.byteLength;
    if (size > limit) throw new ApiError("too_large", "Request body is too large.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function readJson<Schema extends z.ZodType>(
  req: Request,
  schema: Schema,
): Promise<z.infer<Schema>> {
  const raw = Buffer.from(await readBytes(req, JSON_BODY_LIMIT)).toString("utf8");
  let value: unknown;
  try {
    value = JSON.parse(raw || "{}");
  } catch {
    throw new ApiError("bad_request", "Invalid JSON body.");
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.join(".");
  throw new ApiError("bad_request", `${field ? `${field}: ` : ""}${issue?.message ?? "Invalid"}`);
}

export function integerParam(
  url: URL,
  name: string,
  bounds: { min?: number; max?: number } = {},
): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < (bounds.min ?? 0)) {
    throw new ApiError("bad_request", `${name} must be a non-negative integer.`);
  }
  return bounds.max === undefined ? value : Math.min(value, bounds.max);
}

export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = RANGE_RE.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  const first = match[1] === "" ? null : Number(match[1]);
  const last = match[2] === "" ? null : Number(match[2]);
  const start = first ?? Math.max(0, size - (last ?? 0));
  const end = first === null || last === null ? size - 1 : Math.min(last, size - 1);
  if (start >= size || end < start) {
    throw new ApiError("range_not_satisfiable", "Requested range is not available.");
  }
  return { start, end };
}

export function serveFile(
  req: Request,
  file: { path: string; name: string; mimeType: string; etag: string },
): Response {
  const blob = Bun.file(file.path);
  const { size } = blob;
  const headers: Record<string, string> = {
    ...API_HEADERS,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Type": PASSIVE_TYPE_RE.test(file.mimeType)
      ? file.mimeType
      : "application/octet-stream",
    ETag: `"${file.etag}"`,
  };
  const isHead = req.method === "HEAD";
  const requested = req.headers.get("range");
  const range = requested && size > 0 ? parseRange(requested, size) : null;
  if (!range) {
    headers["Content-Length"] = String(size);
    return new Response(isHead ? null : blob.stream(), { headers });
  }
  headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
  headers["Content-Length"] = String(range.end - range.start + 1);
  return new Response(isHead ? null : blob.slice(range.start, range.end + 1).stream(), {
    status: 206,
    headers,
  });
}
