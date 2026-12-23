import { createHash } from "node:crypto";
import { existsSync, type FSWatcher, mkdirSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { z } from "zod";

import {
  type AntigravityQuotaSnapshot,
  getCachedAntigravityQuota,
} from "../ai/antigravity-quota.ts";
import { logger } from "../lib/logger.ts";
import { setVoiceReplies } from "../lib/reasoning-effort.ts";
import type { WorkStore } from "../lib/work-store.ts";
import { type ElevenLabsQuota, getCachedElevenLabsQuota } from "../telegram/voice.ts";
import { verifyTelegramInitData } from "./auth.ts";
import { getHubSnapshot, type QuotaReadOptions, readCanvas } from "./data.ts";
import type { HubSnapshot } from "./types.ts";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

const SSE_HEADERS = {
  ...SECURITY_HEADERS,
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

const encoder = new TextEncoder();
const PING_CHUNK = encoder.encode(": ping\n\n");
const MAX_SETTING_BODY_BYTES = 4_096;
const voiceRepliesBodySchema = z.object({ enabled: z.boolean() });

export interface MiniAppServerOptions {
  port: number;
  hostname?: string;
  botToken: string;
  ownerId: number;
  todosPath: string;
  sharedDir: string;
  store: WorkStore;
  model: string;
  defaultEffort?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  readVoiceQuota?: (options?: QuotaReadOptions) => Promise<ElevenLabsQuota | null>;
  readAntigravityQuota?: (options?: QuotaReadOptions) => Promise<AntigravityQuotaSnapshot | null>;
  nonBlockingQuotas?: boolean;
}

export interface MiniAppServerHandle {
  port: number;
  close(): Promise<void>;
}

interface StaticFileAsset {
  body: string | Uint8Array;
  contentType: string;
}

interface StaticBundle {
  html: string;
  htmlEtag: string;
  css: string;
  cssEtag: string;
  js: string;
  jsEtag: string;
  assets: Map<string, StaticFileAsset>;
}

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  lastDeliveredSeq: number;
  closed: boolean;
  cleanupAbort: () => void;
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function formatEtag(content: string | Uint8Array): string {
  return `"${sha256Hex(content).slice(0, 16)}"`;
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  for (const part of trimmed.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") return true;
    const normalized = candidate.startsWith("W/") ? candidate.slice(2) : candidate;
    if (normalized === etag) return true;
  }
  return false;
}

function serveConditionalAsset(
  req: Request,
  body: string,
  contentType: string,
  etag: string,
  extraHeaders?: Record<string, string>,
): Response {
  const baseHeaders = {
    ...SECURITY_HEADERS,
    "Cache-Control": "no-cache",
    ETag: etag,
  };
  if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }
  return new Response(body, {
    headers: {
      ...baseHeaders,
      ...extraHeaders,
      "Content-Type": contentType,
    },
  });
}

function resolveWebDir(): string {
  const local = join(import.meta.dir, "web");
  if (existsSync(local)) return local;
  return join(process.cwd(), "src", "miniapp", "web");
}

async function buildStaticAssets(): Promise<StaticBundle> {
  const webDir = resolveWebDir();
  const assetsDir = join(webDir, "assets");
  const [rawHtml, css, compiled, geistWoff2, geistMonoWoff2, logoSvg, faviconSvg, appleTouchIcon] =
    await Promise.all([
      readFile(join(webDir, "index.html"), "utf8"),
      readFile(join(webDir, "styles.css"), "utf8"),
      Bun.build({
        entrypoints: [join(webDir, "app.ts")],
        target: "browser",
        minify: true,
      }),
      readFile(join(assetsDir, "geist-latin.woff2")),
      readFile(join(assetsDir, "geist-mono-latin.woff2")),
      readFile(join(assetsDir, "logo.svg"), "utf8"),
      readFile(join(assetsDir, "favicon.svg"), "utf8"),
      readFile(join(assetsDir, "apple-touch-icon.png")),
    ]);

  if (!(compiled.success && compiled.outputs[0])) {
    const details = compiled.logs.map((entry) => entry.message).join("; ");
    throw new Error(`Mini App client build failed: ${details || "no bundle output"}`);
  }

  const js = await compiled.outputs[0].text();
  const stylesHash = sha256Hex(css).slice(0, 8);
  const jsHash = sha256Hex(js).slice(0, 8);
  const stylesPath = `/styles.${stylesHash}.css`;
  const jsPath = `/app.${jsHash}.js`;
  const html = rawHtml
    .replaceAll('href="/styles.css"', `href="${stylesPath}"`)
    .replaceAll('src="/app.js"', `src="${jsPath}"`);

  const assets = new Map<string, StaticFileAsset>([
    [stylesPath, { body: css, contentType: "text/css; charset=utf-8" }],
    [jsPath, { body: js, contentType: "application/javascript; charset=utf-8" }],
    ["/fonts/geist-latin.woff2", { body: geistWoff2, contentType: "font/woff2" }],
    ["/fonts/geist-mono-latin.woff2", { body: geistMonoWoff2, contentType: "font/woff2" }],
    ["/logo.svg", { body: logoSvg, contentType: "image/svg+xml; charset=utf-8" }],
    ["/favicon.svg", { body: faviconSvg, contentType: "image/svg+xml; charset=utf-8" }],
    ["/apple-touch-icon.png", { body: appleTouchIcon, contentType: "image/png" }],
  ]);

  return {
    html,
    htmlEtag: formatEtag(html),
    css,
    cssEtag: formatEtag(css),
    js,
    jsEtag: formatEtag(js),
    assets,
  };
}

function formatSseEvent(eventName: string, payload: HubSnapshot): Uint8Array {
  return encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export async function createMiniAppServer(
  options: MiniAppServerOptions,
): Promise<MiniAppServerHandle> {
  const assets = await buildStaticAssets();
  const hostname = options.hostname ?? "127.0.0.1";
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
  const nonBlockingQuotas =
    options.nonBlockingQuotas ?? !(options.readVoiceQuota || options.readAntigravityQuota);

  const clients = new Set<SseClient>();
  let closed = false;
  let nextSnapshotSeq = 0;
  let lastAppliedSeq = 0;
  let lastFingerprint = "";
  let refreshRunning = false;
  let refreshPending = false;
  const watchers: FSWatcher[] = [];
  let watchDebounce: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const triggerRefresh = () => {
    refreshAndBroadcast().catch(() => undefined);
  };

  const readSnapshot = () =>
    getHubSnapshot({
      todosPath: options.todosPath,
      sharedDir: options.sharedDir,
      store: options.store,
      ownerId: options.ownerId,
      model: options.model,
      defaultEffort: options.defaultEffort,
      readVoiceQuota: options.readVoiceQuota,
      readAntigravityQuota: options.readAntigravityQuota,
      nonBlockingQuotas,
      onQuotaRefreshed: nonBlockingQuotas ? triggerRefresh : undefined,
    });

  async function readSequencedSnapshot(): Promise<{
    seq: number;
    snapshot: HubSnapshot;
    fingerprint: string;
  }> {
    const seq = ++nextSnapshotSeq;
    const result = await readSnapshot();
    return { seq, ...result };
  }

  function closeClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    client.cleanupAbort();
    clients.delete(client);
    if (clients.size === 0) stopLiveLoop();
    try {
      client.controller.close();
    } catch {
      /* Already closed. */
    }
  }

  function sendToClient(client: SseClient, chunk: Uint8Array, seq: number): void {
    if (client.closed || seq <= client.lastDeliveredSeq) return;
    try {
      client.controller.enqueue(chunk);
      client.lastDeliveredSeq = seq;
    } catch {
      closeClient(client);
    }
  }

  function broadcastPing(): void {
    for (const client of [...clients]) {
      if (client.closed) continue;
      try {
        client.controller.enqueue(PING_CHUNK);
      } catch {
        closeClient(client);
      }
    }
  }

  function publishSnapshot(seq: number, snapshot: HubSnapshot, fingerprint: string): void {
    if (closed || seq < lastAppliedSeq) return;
    const changed = lastFingerprint === "" || fingerprint !== lastFingerprint;
    lastAppliedSeq = seq;
    lastFingerprint = fingerprint;

    let chunk: Uint8Array | null = null;
    const getChunk = () => {
      chunk ??= formatSseEvent("hub", snapshot);
      return chunk;
    };

    if (changed) {
      for (const client of [...clients]) sendToClient(client, getChunk(), seq);
      return;
    }

    for (const client of [...clients]) {
      if (client.lastDeliveredSeq === 0) sendToClient(client, getChunk(), seq);
    }
  }

  async function refreshAndBroadcast(): Promise<void> {
    if (closed || clients.size === 0) return;
    if (refreshRunning) {
      refreshPending = true;
      return;
    }
    refreshRunning = true;
    try {
      const { seq, snapshot, fingerprint } = await readSequencedSnapshot();
      if (!closed && clients.size > 0) publishSnapshot(seq, snapshot, fingerprint);
    } catch (error) {
      logger.warn("Mini App live refresh failed", { error: String(error) });
    } finally {
      refreshRunning = false;
      if (refreshPending && !closed && clients.size > 0) {
        refreshPending = false;
        triggerRefresh();
      }
    }
  }

  function scheduleWatchRefresh(): void {
    if (closed || clients.size === 0) return;
    if (watchDebounce) clearTimeout(watchDebounce);
    watchDebounce = setTimeout(() => {
      watchDebounce = null;
      triggerRefresh();
    }, 80);
  }

  function collectWatchTargets(): Map<string, Set<string> | null> {
    const targets = new Map<string, Set<string> | null>();
    const addFiles = (dir: string, files: string[] | null) => {
      if (!existsSync(dir)) return;
      const existing = targets.get(dir);
      if (files === null || existing === null) {
        targets.set(dir, null);
        return;
      }
      const set = existing ?? new Set<string>();
      for (const file of files) set.add(file);
      targets.set(dir, set);
    };

    addFiles(dirname(options.todosPath), [basename(options.todosPath)]);

    const dbFile = options.store.db.filename;
    if (dbFile && dbFile !== ":memory:") {
      const dbName = basename(dbFile);
      addFiles(dirname(dbFile), [dbName, `${dbName}-wal`, `${dbName}-shm`]);
    }

    const memDir = join(options.sharedDir, "rachel-memory");
    addFiles(memDir, [
      "rachel.db",
      "rachel.db-wal",
      "rachel.db-shm",
      "antigravity-settings.json",
      "canvas",
    ]);
    const canvasDir = join(memDir, "canvas");
    if (!existsSync(canvasDir) && existsSync(memDir)) {
      try {
        mkdirSync(canvasDir, { recursive: true });
      } catch {
        /* Fallback polling remains active. */
      }
    }
    addFiles(canvasDir, ["current.html", "current.json"]);
    addFiles(join(options.sharedDir, "vault", "mcp"), ["connectors.json", "fluso.json"]);
    addFiles(join(options.sharedDir, "vault", "mcp", "oauth"), null);

    return targets;
  }

  function startLiveLoop(): void {
    if (closed || pollTimer) return;

    for (const [dir, allowedFiles] of collectWatchTargets()) {
      try {
        const w = watch(dir, (_eventType, filename) => {
          if (allowedFiles && filename && !allowedFiles.has(String(filename))) return;
          scheduleWatchRefresh();
        });
        w.on("error", () => {
          w.close();
          const idx = watchers.indexOf(w);
          if (idx !== -1) watchers.splice(idx, 1);
        });
        watchers.push(w);
      } catch {
        /* Fallback polling remains active. */
      }
    }

    pollTimer = setInterval(triggerRefresh, pollIntervalMs);

    heartbeatTimer = setInterval(() => {
      if (clients.size > 0) broadcastPing();
    }, heartbeatIntervalMs);
  }

  function stopLiveLoop(): void {
    if (watchDebounce) {
      clearTimeout(watchDebounce);
      watchDebounce = null;
    }
    while (watchers.length > 0) {
      watchers.pop()?.close();
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    lastFingerprint = "";
    lastAppliedSeq = ++nextSnapshotSeq;
  }

  function authorize(req: Request): Response | null {
    const initData = req.headers.get("x-telegram-init-data") ?? "";
    const check = verifyTelegramInitData(initData, options.botToken, options.ownerId);
    if (check.ok) return null;
    return Response.json(
      { error: "Open Rachel Hub directly from Telegram." },
      { status: 401, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
    );
  }

  function serveStaticAsset(pathname: string, req: Request): Response | null {
    if (pathname === "/health") {
      return Response.json(
        { ok: true },
        { headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    if (pathname === "/") {
      return serveConditionalAsset(req, assets.html, "text/html; charset=utf-8", assets.htmlEtag, {
        "Content-Security-Policy": HTML_CSP,
      });
    }
    if (pathname === "/styles.css") {
      return serveConditionalAsset(req, assets.css, "text/css; charset=utf-8", assets.cssEtag);
    }
    if (pathname === "/app.js") {
      return serveConditionalAsset(
        req,
        assets.js,
        "application/javascript; charset=utf-8",
        assets.jsEtag,
      );
    }
    const staticFile = assets.assets.get(pathname);
    if (staticFile) {
      return new Response(staticFile.body, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": staticFile.contentType,
          "Cache-Control": IMMUTABLE_CACHE_CONTROL,
        },
      });
    }
    return null;
  }

  function createEventsResponse(req: Request): Response {
    let activeClient: SseClient | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (closed || req.signal.aborted) {
          try {
            controller.close();
          } catch {
            /* Already closed. */
          }
          return;
        }
        const onAbort = () => {
          if (activeClient) closeClient(activeClient);
        };
        const client: SseClient = {
          controller,
          lastDeliveredSeq: 0,
          closed: false,
          cleanupAbort: () => req.signal.removeEventListener("abort", onAbort),
        };
        activeClient = client;
        req.signal.addEventListener("abort", onAbort, { once: true });
        clients.add(client);
        startLiveLoop();

        readSequencedSnapshot()
          .then(({ seq, snapshot, fingerprint }) => {
            if (closed || client.closed || !clients.has(client)) return;
            publishSnapshot(seq, snapshot, fingerprint);
          })
          .catch((error) => {
            logger.warn("Mini App initial snapshot failed", { error: String(error) });
            closeClient(client);
          });
      },
      cancel() {
        if (activeClient) closeClient(activeClient);
      },
    });
    return new Response(stream, { headers: SSE_HEADERS });
  }

  async function handleVoiceRepliesPost(req: Request): Promise<Response> {
    const denied = authorize(req);
    if (denied) return denied;
    const rawBody = await req.text();
    if (rawBody.length > MAX_SETTING_BODY_BYTES) {
      return Response.json(
        { error: "Request body too large." },
        { status: 400, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return Response.json(
        { error: "Invalid JSON body." },
        { status: 400, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    const parsed = voiceRepliesBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return Response.json(
        { error: "Expected { enabled: boolean }." },
        { status: 400, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    await setVoiceReplies(options.sharedDir, parsed.data.enabled);
    lastAppliedSeq = ++nextSnapshotSeq;
    await refreshAndBroadcast();
    return Response.json(
      { voiceReplies: parsed.data.enabled },
      { headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
    );
  }

  async function handleApiRequest(pathname: string, req: Request): Promise<Response | null> {
    if (pathname !== "/api/hub" && pathname !== "/api/canvas" && pathname !== "/api/events") {
      return null;
    }
    const denied = authorize(req);
    if (denied) return denied;
    if (pathname === "/api/events") return createEventsResponse(req);
    const body =
      pathname === "/api/canvas"
        ? await readCanvas(options.sharedDir)
        : (await readSnapshot()).snapshot;
    return Response.json(body, {
      headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" },
    });
  }

  const server = Bun.serve({
    hostname,
    port: options.port,
    idleTimeout: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === "POST" && pathname === "/api/voice-replies") {
        return handleVoiceRepliesPost(req);
      }
      if (req.method !== "GET") {
        return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
      }
      const staticResponse = serveStaticAsset(pathname, req);
      if (staticResponse) return staticResponse;

      const apiResponse = await handleApiRequest(pathname, req);
      if (apiResponse) return apiResponse;

      return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
    },
  });

  if (nonBlockingQuotas) {
    const warmOpts: QuotaReadOptions = { staleWhileRevalidate: true, onRefresh: triggerRefresh };
    const warmAgy = options.readAntigravityQuota
      ? options.readAntigravityQuota(warmOpts)
      : getCachedAntigravityQuota(warmOpts);
    const warmVoice = options.readVoiceQuota
      ? options.readVoiceQuota(warmOpts)
      : getCachedElevenLabsQuota({ sharedDir: options.sharedDir, ...warmOpts });
    warmAgy.catch(() => undefined);
    warmVoice.catch(() => undefined);
  }

  return {
    port: server.port ?? options.port,
    async close() {
      if (closed) return;
      closed = true;
      refreshPending = false;
      stopLiveLoop();
      for (const client of [...clients]) closeClient(client);
      await server.stop(true);
    },
  };
}
