import { existsSync, type FSWatcher, mkdirSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { z } from "zod";

import type { AntigravityQuotaSnapshot } from "../ai/antigravity-quota.ts";
import { logger } from "../lib/logger.ts";
import { setVoiceReplies } from "../lib/reasoning-effort.ts";
import type { WorkStore } from "../lib/work-store.ts";
import { NativeApi, type NativeApiOptions } from "../native/api.ts";
import type { SocketData } from "../native/realtime.ts";
import type { ElevenLabsQuota } from "../telegram/voice.ts";
import { verifyTelegramInitData } from "./auth.ts";
import { getHubSnapshot, readCanvas } from "./data.ts";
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
  readVoiceQuota?: () => Promise<ElevenLabsQuota | null>;
  readAntigravityQuota?: () => Promise<AntigravityQuotaSnapshot | null>;
  /** Enables the versioned /v1 API and WebSocket for native apps on the same server. */
  native?: NativeApiOptions;
}

export interface MiniAppServerHandle {
  port: number;
  native: NativeApi | null;
  close(): Promise<void>;
}

interface StaticBundle {
  html: string;
  css: string;
  js: string;
}

function resolveWebDir(): string {
  const local = join(import.meta.dir, "web");
  if (existsSync(local)) return local;
  return join(process.cwd(), "src", "miniapp", "web");
}

async function buildStaticAssets(): Promise<StaticBundle> {
  const webDir = resolveWebDir();
  const [html, css, compiled] = await Promise.all([
    readFile(join(webDir, "index.html"), "utf8"),
    readFile(join(webDir, "styles.css"), "utf8"),
    Bun.build({
      entrypoints: [join(webDir, "app.ts")],
      target: "browser",
      minify: true,
    }),
  ]);

  if (!(compiled.success && compiled.outputs[0])) {
    const details = compiled.logs.map((entry) => entry.message).join("; ");
    throw new Error(`Mini App client build failed: ${details || "no bundle output"}`);
  }

  return { html, css, js: await compiled.outputs[0].text() };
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

  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let closed = false;
  let lastFingerprint = "";
  let lastCanvasRevision: string | null | undefined;
  let refreshRunning = false;
  let refreshPending = false;
  const watchers: FSWatcher[] = [];
  let watchDebounce: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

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
    });

  const audience = () => clients.size + (native?.realtime.audience ?? 0);

  function removeClient(controller: ReadableStreamDefaultController<Uint8Array>): void {
    clients.delete(controller);
    if (audience() === 0) stopLiveLoop();
  }

  function broadcastChunk(chunk: Uint8Array): void {
    for (const controller of [...clients]) {
      try {
        controller.enqueue(chunk);
      } catch {
        removeClient(controller);
      }
    }
  }

  function broadcastSnapshot(snapshot: HubSnapshot): void {
    broadcastChunk(formatSseEvent("hub", snapshot));
    if (!native) return;
    native.publishHub(snapshot);
    const revision = snapshot.canvas?.revision ?? null;
    if (lastCanvasRevision !== undefined && revision !== lastCanvasRevision) {
      native.publishCanvas(snapshot.canvas);
    }
    lastCanvasRevision = revision;
  }

  const triggerRefresh = () => {
    refreshAndBroadcast().catch(() => undefined);
  };

  async function refreshAndBroadcast(): Promise<void> {
    if (closed || audience() === 0) return;
    if (refreshRunning) {
      refreshPending = true;
      return;
    }
    refreshRunning = true;
    try {
      const { snapshot, fingerprint } = await readSnapshot();
      if (fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint;
        broadcastSnapshot(snapshot);
      }
    } catch (error) {
      logger.warn("Mini App live refresh failed", { error: String(error) });
    } finally {
      refreshRunning = false;
      if (refreshPending && !closed && audience() > 0) {
        refreshPending = false;
        triggerRefresh();
      }
    }
  }

  function scheduleWatchRefresh(): void {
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
      if (clients.size > 0) broadcastChunk(PING_CHUNK);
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
    lastCanvasRevision = undefined;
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

  function serveStaticAsset(pathname: string): Response | null {
    if (pathname === "/health") {
      return Response.json(
        { ok: true },
        { headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store" } },
      );
    }
    if (pathname === "/") {
      return new Response(assets.html, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Security-Policy": HTML_CSP,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (pathname === "/styles.css") {
      return new Response(assets.css, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (pathname === "/app.js") {
      return new Response(assets.js, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    return null;
  }

  function createEventsResponse(req: Request): Response {
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        activeController = controller;
        clients.add(controller);
        startLiveLoop();

        const cleanup = () => {
          removeClient(controller);
          try {
            controller.close();
          } catch {
            /* Already closed. */
          }
        };
        req.signal.addEventListener("abort", cleanup, { once: true });

        readSnapshot()
          .then(({ snapshot, fingerprint }) => {
            if (closed || !clients.has(controller)) return;
            const changedForOthers = lastFingerprint !== "" && fingerprint !== lastFingerprint;
            lastFingerprint = fingerprint;
            if (changedForOthers) {
              broadcastSnapshot(snapshot);
            } else {
              controller.enqueue(formatSseEvent("hub", snapshot));
            }
          })
          .catch((error) => {
            logger.warn("Mini App initial snapshot failed", { error: String(error) });
            cleanup();
          });
      },
      cancel() {
        if (activeController) removeClient(activeController);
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

  const native: NativeApi | null = options.native
    ? new NativeApi({
        ...options.native,
        ownerId: options.ownerId,
        store: options.store,
        sharedDir: options.sharedDir,
        todosPath: options.todosPath,
        readSnapshot: async () => (await readSnapshot()).snapshot,
        refresh: refreshAndBroadcast,
        onAudienceChange: () => {
          if (audience() === 0) stopLiveLoop();
          else if (!pollTimer) {
            startLiveLoop();
            triggerRefresh();
          }
        },
      })
    : null;

  const server = Bun.serve<SocketData>({
    hostname,
    port: options.port,
    idleTimeout: 0,
    maxRequestBodySize: 128 * 1024 * 1024,
    websocket: native?.websocket ?? { message: () => undefined },
    async fetch(req, httpServer) {
      const { pathname } = new URL(req.url);
      if (native && pathname.startsWith("/v1/")) return native.handle(req, httpServer);
      if (req.method === "POST" && pathname === "/api/voice-replies") {
        return handleVoiceRepliesPost(req);
      }
      if (req.method !== "GET") {
        return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
      }
      const staticResponse = serveStaticAsset(pathname);
      if (staticResponse) return staticResponse;

      const apiResponse = await handleApiRequest(pathname, req);
      if (apiResponse) return apiResponse;

      return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
    },
  });

  return {
    port: server.port ?? options.port,
    native,
    async close() {
      if (closed) return;
      closed = true;
      native?.close();
      stopLiveLoop();
      for (const controller of [...clients]) {
        try {
          controller.close();
        } catch {
          /* Already closed. */
        }
      }
      clients.clear();
      await server.stop(true);
    },
  };
}
