import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { extractCanvasTitle, MAX_CANVAS_BYTES } from "../miniapp/data.ts";
import { ApiError } from "./errors.ts";
import { readTextIfExists, replaceFile } from "./files.ts";

export interface CanvasVersion {
  slug: string;
  group: string;
  version: number | null;
  title: string;
  subtitle: string;
  updatedAt: number;
  sizeBytes: number;
  active: boolean;
}

export interface CanvasDocument extends CanvasVersion {
  html: string;
}

// Nested snapshots (saved/<group>/v3.html) are addressed as "<group>@v3" to stay one URL segment.
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}(?:@v\d{1,5})?$/;
const FILE_STEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const VERSION_SUFFIX_RE = /^(?:(.+?)[-_.])?v(\d{1,5})$/i;
const NESTED_VERSION_RE = /^v(\d{1,5})$/i;
const NON_SLUG_RE = /[^a-z0-9]+/g;
const EDGE_DASH_RE = /^-+|-+$/g;
const DIACRITICS_RE = /\p{M}+/gu;
const HTML_EXTENSION = ".html";
const MAX_VERSIONS = 500;

const metaSchema = z.object({ title: z.string().optional(), subtitle: z.string().optional() });

const hash = (content: string) => createHash("sha256").update(content).digest("hex");
const canvasDir = (sharedDir: string) => join(sharedDir, "rachel-memory", "canvas");
const savedDir = (sharedDir: string) => join(canvasDir(sharedDir), "saved");

function parseMeta(raw: string | null): { title: string; subtitle: string } {
  try {
    const parsed = metaSchema.parse(JSON.parse(raw ?? "{}"));
    return {
      title: parsed.title?.trim().slice(0, 120) ?? "",
      subtitle: parsed.subtitle?.trim().slice(0, 160) ?? "",
    };
  } catch {
    return { title: "", subtitle: "" };
  }
}

function describeSlug(slug: string): { group: string; version: number | null; stem: string } {
  const [group = slug, nested] = slug.split("@");
  if (nested) return { group, version: Number(nested.slice(1)), stem: join(group, nested) };
  const match = VERSION_SUFFIX_RE.exec(slug);
  return {
    group: match ? (match[1] ?? "canvas") : slug,
    version: match ? Number(match[2]) : null,
    stem: slug,
  };
}

async function loadVersion(
  sharedDir: string,
  slug: string,
  activeHash: string | null,
): Promise<CanvasDocument | null> {
  const { group, version, stem } = describeSlug(slug);
  const path = join(savedDir(sharedDir), stem);
  const info = await stat(`${path}${HTML_EXTENSION}`).catch(() => null);
  if (!info?.isFile() || info.size > MAX_CANVAS_BYTES) return null;
  const [html, rawMeta] = await Promise.all([
    readFile(`${path}${HTML_EXTENSION}`, "utf8"),
    readFile(`${path}.json`, "utf8").catch(() => null),
  ]);
  const meta = parseMeta(rawMeta);
  return {
    slug,
    group,
    version,
    title: meta.title || extractCanvasTitle(html),
    subtitle: meta.subtitle,
    updatedAt: Math.trunc(info.mtimeMs),
    sizeBytes: Buffer.byteLength(html, "utf8"),
    active: activeHash !== null && hash(html) === activeHash,
    html,
  };
}

async function listSlugs(sharedDir: string): Promise<string[]> {
  const root = savedDir(sharedDir);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const slugs: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(HTML_EXTENSION)) {
      const stem = entry.name.slice(0, -HTML_EXTENSION.length);
      if (FILE_STEM_RE.test(stem)) slugs.push(stem);
    } else if (entry.isDirectory() && FILE_STEM_RE.test(entry.name)) {
      for (const file of await readdir(join(root, entry.name)).catch(() => [])) {
        const stem = file.endsWith(HTML_EXTENSION) ? file.slice(0, -HTML_EXTENSION.length) : "";
        if (NESTED_VERSION_RE.test(stem)) slugs.push(`${entry.name}@${stem.toLowerCase()}`);
      }
    }
  }
  return slugs.slice(0, MAX_VERSIONS);
}

function currentHtml(sharedDir: string): string | null {
  return readTextIfExists(join(canvasDir(sharedDir), "current.html"));
}

export async function listCanvasVersions(sharedDir: string): Promise<CanvasVersion[]> {
  const current = currentHtml(sharedDir);
  const activeHash = current === null ? null : hash(current);
  const loaded = await Promise.all(
    (await listSlugs(sharedDir)).map((slug) => loadVersion(sharedDir, slug, activeHash)),
  );
  return loaded
    .filter((item) => item !== null)
    .map(({ html: _, ...version }) => version)
    .sort((a, b) => b.updatedAt - a.updatedAt || (b.version ?? 0) - (a.version ?? 0));
}

export async function readCanvasVersion(sharedDir: string, slug: string): Promise<CanvasDocument> {
  if (!SLUG_RE.test(slug) || slug.includes("..")) {
    throw new ApiError("bad_request", "Invalid canvas name.");
  }
  const current = currentHtml(sharedDir);
  const saved = await loadVersion(sharedDir, slug, current === null ? null : hash(current));
  if (!saved) throw new ApiError("not_found", "That canvas version does not exist.");
  return saved;
}

/** Activating another version must not lose a current canvas that was never saved. */
function preserveUnsavedCurrent(sharedDir: string, versions: CanvasVersion[]): string | null {
  const current = currentHtml(sharedDir);
  if (!current?.trim() || versions.some((version) => version.active)) return null;
  const rawMeta = readTextIfExists(join(canvasDir(sharedDir), "current.json"));
  const title = parseMeta(rawMeta).title || extractCanvasTitle(current);
  const group =
    title
      .normalize("NFD")
      .replace(DIACRITICS_RE, "")
      .toLowerCase()
      .replace(NON_SLUG_RE, "-")
      .slice(0, 60)
      .replace(EDGE_DASH_RE, "") || "canvas";
  const latest = Math.max(
    0,
    ...versions.filter((version) => version.group === group).map((version) => version.version ?? 1),
  );
  const slug = `${group}-v${latest + 1}`;
  replaceFile(join(savedDir(sharedDir), `${slug}${HTML_EXTENSION}`), current);
  if (rawMeta !== null) replaceFile(join(savedDir(sharedDir), `${slug}.json`), rawMeta);
  return slug;
}

export async function activateCanvas(
  sharedDir: string,
  slug: string,
): Promise<{ activated: CanvasVersion; preservedAs: string | null }> {
  const target = await readCanvasVersion(sharedDir, slug);
  const versions = await listCanvasVersions(sharedDir);
  mkdirSync(savedDir(sharedDir), { recursive: true });
  const preservedAs = preserveUnsavedCurrent(sharedDir, versions);
  const { html, ...version } = target;
  const metadata = JSON.stringify({ title: target.title, subtitle: target.subtitle }, null, 2);
  replaceFile(join(canvasDir(sharedDir), "current.json"), `${metadata}\n`);
  replaceFile(join(canvasDir(sharedDir), "current.html"), html);
  return { activated: { ...version, active: true }, preservedAs };
}
