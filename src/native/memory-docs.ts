import type { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";

import {
  buildAnchoredExcerpt,
  type MemorySource,
  redactSecrets,
  searchMemory,
  syncMemoryIndex,
} from "../lib/memory.ts";
import { extractCanvasTitle } from "../miniapp/data.ts";
import { ApiError } from "./errors.ts";
import { contentEtag, readTextIfExists, replaceFile } from "./files.ts";

export type MemoryItemSource = "core" | "context" | "archive" | "customer" | "daily" | "canvas";

export interface MemoryItem {
  path: string;
  title: string;
  source: MemoryItemSource;
  updatedAt: number;
  sizeBytes: number;
  writable: boolean;
}

export interface MemoryHit {
  title: string;
  source: MemoryItemSource;
  excerpt: string;
  /** Null when the document lives outside rachel-memory and only its excerpt may be shown. */
  path: string | null;
}

export interface MemoryDocument {
  path: string;
  content: string;
  etag: string;
  writable: boolean;
  updatedAt: number;
}

interface AuxFile {
  path: string;
  title: string;
  source: "daily" | "canvas";
  mtimeMs: number;
  size: number;
}

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const CORE_PATH = "MEMORY.md";
const CONTEXT_RE = /^context\/[^/]+\.md$/;
const ARCHIVE_RE = /^context\/_archive\/[^/]+\.md$/;
const DAILY_RE = /^daily-logs\/[^/]+\.md$/;
const CANVAS_RE = /^canvas\/(?:current|saved\/(?:[^/]+\/)?[^/]+)\.html$/;
const HIDDEN_SEGMENT_RE = /(?:^|\/)\./;
const TOKEN_RE = /[\p{L}\p{N}]{2,}/gu;
const SCRIPT_STYLE_RE = /<(script|style)\b[\s\S]*?<\/\1>/gi;
const TAG_RE = /<[^>]*>/g;
const SPACE_RUN_RE = /\s+/g;

const memoryRoot = (sharedDir: string) => join(sharedDir, "rachel-memory");
const htmlText = (html: string) =>
  html.replace(SCRIPT_STYLE_RE, " ").replace(TAG_RE, " ").replace(SPACE_RUN_RE, " ").trim();

function sourceOf(path: string): MemoryItemSource | null {
  if (path === CORE_PATH) return "core";
  if (CONTEXT_RE.test(path)) return "context";
  if (ARCHIVE_RE.test(path)) return "archive";
  if (DAILY_RE.test(path)) return "daily";
  return CANVAS_RE.test(path) ? "canvas" : null;
}

const isWritable = (source: MemoryItemSource) => source === "core" || source === "context";

/**
 * Only known document shapes resolve, and the real path must stay inside rachel-memory, so neither
 * traversal nor a symlink can reach the vault, the database or anything else on disk.
 */
function locate(sharedDir: string, path: string): { file: string; source: MemoryItemSource } {
  const source = sourceOf(path);
  if (!source || path.includes("..") || path.includes("\\") || path.includes("\0")) {
    throw new ApiError("bad_request", "Invalid memory path.");
  }
  if (HIDDEN_SEGMENT_RE.test(path)) throw new ApiError("bad_request", "Invalid memory path.");
  const root = memoryRoot(sharedDir);
  try {
    const file = realpathSync(resolve(root, path));
    if (!file.startsWith(`${realpathSync(root)}${sep}`)) {
      throw new ApiError("bad_request", "Invalid memory path.");
    }
    if (!statSync(file).isFile()) throw new ApiError("not_found", "Document not found.");
    return { file, source };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("not_found", "Document not found.");
  }
}

export function readMemoryDocument(sharedDir: string, path: string): MemoryDocument {
  const { file, source } = locate(sharedDir, path);
  const info = statSync(file);
  if (info.size > MAX_DOCUMENT_BYTES * 8) {
    throw new ApiError("too_large", "This document is too large to open here.");
  }
  const raw = readTextIfExists(file) ?? "";
  const content = redactSecrets(raw);
  return {
    path,
    content,
    etag: contentEtag(raw),
    // Saving a masked copy would destroy the original value, so redacted documents are view-only.
    writable: isWritable(source) && content === raw,
    updatedAt: Math.trunc(info.mtimeMs),
  };
}

export async function writeMemoryDocument(
  sharedDir: string,
  db: Database,
  input: { path: string; content: string; expectedEtag: string },
): Promise<MemoryDocument> {
  const { file, source } = locate(sharedDir, input.path);
  if (!isWritable(source)) throw new ApiError("read_only", "This document is read-only.");
  if (Buffer.byteLength(input.content) > MAX_DOCUMENT_BYTES) {
    throw new ApiError("too_large", "This document is too large to save.");
  }
  const raw = readTextIfExists(file) ?? "";
  const currentEtag = contentEtag(raw);
  if (currentEtag !== input.expectedEtag) {
    throw new ApiError("conflict", "This document changed since you opened it.", { currentEtag });
  }
  if (redactSecrets(raw) !== raw) {
    throw new ApiError("read_only", "This document contains masked credentials and is view-only.");
  }
  replaceFile(file, input.content);
  await syncMemoryIndex(db, sharedDir);
  return readMemoryDocument(sharedDir, input.path);
}

async function scanFiles(
  sharedDir: string,
  directory: string,
  extension: string,
): Promise<{ path: string; mtimeMs: number; size: number }[]> {
  const root = memoryRoot(sharedDir);
  const names = await readdir(join(root, directory), { recursive: true }).catch(() => []);
  const files = await Promise.all(
    names
      .filter((name) => name.endsWith(extension))
      .map(async (name) => {
        const path = join(directory, name).replaceAll(sep, "/");
        const info = await stat(join(root, path)).catch(() => null);
        return info?.isFile() && sourceOf(path) && !HIDDEN_SEGMENT_RE.test(path)
          ? { path, mtimeMs: Math.trunc(info.mtimeMs), size: info.size }
          : null;
      }),
  );
  return files.filter((file) => file !== null);
}

export async function listMemoryItems(sharedDir: string): Promise<MemoryItem[]> {
  const root = memoryRoot(sharedDir);
  const core = await stat(join(root, CORE_PATH)).catch(() => null);
  const [context, daily, canvases] = await Promise.all([
    scanFiles(sharedDir, "context", ".md"),
    scanFiles(sharedDir, "daily-logs", ".md"),
    scanFiles(sharedDir, "canvas/saved", ".html"),
  ]);
  const files = [
    ...(core?.isFile()
      ? [{ path: CORE_PATH, mtimeMs: Math.trunc(core.mtimeMs), size: core.size }]
      : []),
    ...context.sort((a, b) => a.path.localeCompare(b.path)),
    ...daily.sort((a, b) => b.path.localeCompare(a.path)),
    ...canvases.sort((a, b) => b.mtimeMs - a.mtimeMs),
  ];
  return files.map((file) => {
    const source = sourceOf(file.path) ?? "context";
    return {
      path: file.path,
      title: basename(file.path).slice(0, basename(file.path).lastIndexOf(".")),
      source,
      updatedAt: file.mtimeMs,
      sizeBytes: file.size,
      writable: isWritable(source),
    };
  });
}

function ensureAuxSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_aux_files (
      path TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL, size INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_aux_fts USING fts5(
      title, body, path UNINDEXED, tokenize='unicode61 remove_diacritics 2'
    );
  `);
}

/**
 * Logs and canvases use their own FTS tables. Searching them is useful to a person, but mixing them
 * into the main index would change what the assistant retrieves while working.
 */
async function syncAuxIndex(db: Database, sharedDir: string): Promise<void> {
  ensureAuxSchema(db);
  const known = new Map(
    (
      db.query("SELECT path,mtime_ms,size FROM memory_aux_files").all() as {
        path: string;
        mtime_ms: number;
        size: number;
      }[]
    ).map((row) => [row.path, row]),
  );
  const [daily, canvases] = await Promise.all([
    scanFiles(sharedDir, "daily-logs", ".md"),
    scanFiles(sharedDir, "canvas/saved", ".html"),
  ]);
  const files = [
    ...daily.map((file) => ({ ...file, source: "daily" as const })),
    ...canvases.map((file) => ({ ...file, source: "canvas" as const })),
  ];
  const present = new Set(files.map((file) => file.path));
  const removed = [...known.keys()].filter((path) => !present.has(path));
  const changed = files.filter((file) => {
    const row = known.get(file.path);
    return row?.mtime_ms !== file.mtimeMs || row.size !== file.size;
  });
  if (removed.length === 0 && changed.length === 0) return;
  const loaded: (AuxFile & { body: string })[] = await Promise.all(
    changed.map(async (file) => {
      const raw = await readFile(join(memoryRoot(sharedDir), file.path), "utf8").catch(() => "");
      const isCanvas = file.source === "canvas";
      return {
        ...file,
        title: isCanvas ? extractCanvasTitle(raw) : basename(file.path, ".md"),
        body: isCanvas ? htmlText(raw) : raw,
      };
    }),
  );
  db.transaction(() => {
    for (const path of [...removed, ...changed.map((file) => file.path)]) {
      db.run("DELETE FROM memory_aux_fts WHERE path=?", [path]);
      db.run("DELETE FROM memory_aux_files WHERE path=?", [path]);
    }
    for (const file of loaded) {
      db.run("INSERT INTO memory_aux_fts(title,body,path) VALUES(?,?,?)", [
        file.title,
        file.body,
        file.path,
      ]);
      db.run("INSERT INTO memory_aux_files(path,title,source,mtime_ms,size) VALUES(?,?,?,?,?)", [
        file.path,
        file.title,
        file.source,
        file.mtimeMs,
        file.size,
      ]);
    }
  }).immediate();
}

async function searchAux(
  db: Database,
  sharedDir: string,
  tokens: string[],
  limit: number,
): Promise<MemoryHit[]> {
  await syncAuxIndex(db, sharedDir);
  const rows = db
    .query(
      `SELECT f.path, f.title, f.body, m.source FROM memory_aux_fts f
       JOIN memory_aux_files m ON m.path=f.path
       WHERE memory_aux_fts MATCH ? ORDER BY bm25(memory_aux_fts, 4.0, 1.0), m.mtime_ms DESC LIMIT ?`,
    )
    .all(tokens.map((token) => `"${token}"*`).join(" AND "), limit) as {
    path: string;
    title: string;
    body: string;
    source: "daily" | "canvas";
  }[];
  return rows.map((row) => ({
    title: row.title,
    source: row.source,
    path: row.path,
    excerpt: buildAnchoredExcerpt(row.title, row.body, tokens, ""),
  }));
}

function primaryPath(source: MemorySource, topic: string): string | null {
  if (source === "core") return CORE_PATH;
  if (source === "customer") return null;
  return source === "archive" ? `context/_archive/${topic}.md` : `context/${topic}.md`;
}

export async function searchAllMemory(
  sharedDir: string,
  db: Database,
  query: string,
  limit: number,
): Promise<MemoryHit[]> {
  const tokens = [...new Set(query.toLowerCase().match(TOKEN_RE) ?? [])].slice(0, 12);
  if (tokens.length === 0) return [];
  const [primary, aux] = await Promise.all([
    searchMemory(query, { db, sharedDir, limit }),
    searchAux(db, sharedDir, tokens, limit),
  ]);
  // Curated memory ranks first, but logs and canvases always keep some room in the list.
  const reserved = Math.min(aux.length, Math.ceil(limit / 3));
  const curated = primary.slice(0, limit - reserved).map((hit) => ({
    title: hit.topic,
    source: hit.source,
    path: primaryPath(hit.source, hit.topic),
    excerpt: hit.excerpt,
  }));
  return [...curated, ...aux.slice(0, limit - curated.length)];
}
