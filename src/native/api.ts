import type { Server, WebSocketHandler } from "bun";
import { z } from "zod";

import { logger } from "../lib/logger.ts";
import { MAX_CHUNK_BYTES, MAX_MEDIA_BYTES } from "../lib/media-store.ts";
import { REASONING_EFFORTS, setReasoningEffort, setVoiceReplies } from "../lib/reasoning-effort.ts";
import { stopWorker } from "../lib/workers.ts";
import { readCanvas, readRunningItems } from "../miniapp/data.ts";
import type { CanvasSummary, HubSnapshot } from "../miniapp/types.ts";
import { DeviceAuth, type DeviceSummary } from "./auth.ts";
import { activateCanvas, listCanvasVersions, readCanvasVersion } from "./canvas.ts";
import { ApiError } from "./errors.ts";
import { errorResponse, integerParam, json, readJson } from "./http.ts";
import { acceptNativeMessage, type IntakeDeps } from "./intake.ts";
import {
  appendUpload,
  completeUpload,
  createUpload,
  downloadMedia,
  getUpload,
  MAX_SINGLE_UPLOAD_BYTES,
  uploadMedia,
} from "./media-routes.ts";
import {
  listMemoryItems,
  readMemoryDocument,
  searchAllMemory,
  writeMemoryDocument,
} from "./memory-docs.ts";
import { RealtimeHub, type SocketData } from "./realtime.ts";
import { type TodoItem, TodoStore } from "./todos.ts";
import { listWorkers, readWorker, requireWorker, sendWorkerMessage } from "./worker-routes.ts";

export const API_VERSION = 1;

/** What the service wires in. Everything else is derived from the shared database and files. */
export interface NativeApiOptions extends Omit<IntakeDeps, "ownerId" | "store"> {
  resume: (runId: number) => { id: number };
  retryDelivery: (runId: number) => void;
  pollIntervalMs?: number;
}

export interface NativeApiDeps extends NativeApiOptions, Pick<IntakeDeps, "ownerId" | "store"> {
  sharedDir: string;
  todosPath: string;
  readSnapshot: () => Promise<HubSnapshot>;
  /** Re-reads the Hub and pushes it to every live client after a mutation. */
  refresh: () => Promise<void>;
  onAudienceChange: () => void;
}

interface Context {
  req: Request;
  url: URL;
  params: Record<string, string>;
  device: DeviceSummary;
}

type Handler = (context: Context) => Response | Promise<Response>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

const id = z.string().min(8).max(100);
const pairSchema = z.object({
  code: z.string().min(4).max(64),
  deviceName: z.string().trim().min(1).max(80),
  platform: z.string().trim().min(1).max(40),
});
const refreshSchema = z.object({ refreshToken: z.string().min(16).max(200) });
const sendSchema = z.object({
  clientMessageId: id,
  text: z.string().max(200_000).default(""),
  attachmentIds: z.array(z.uuid()).max(20).default([]),
  replyToMessageId: z.uuid().nullish(),
  clientCreatedAt: z.number().int().positive().optional(),
});
const workerMessageSchema = z.object({
  requestId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  message: z.string().trim().min(1).max(16_000),
});
const todoText = z.string().trim().min(1).max(4_000);
const todoAddSchema = z.object({
  text: todoText,
  section: z.string().trim().min(1).max(120).optional(),
  requestId: id.optional(),
});
const todoPatchSchema = z
  .object({
    text: todoText.optional(),
    done: z.boolean().optional(),
    section: z.string().trim().min(1).max(120).optional(),
  })
  .refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    "Nothing to change",
  );
const effortSchema = z.object({ effort: z.enum(REASONING_EFFORTS) });
const voiceRepliesSchema = z.object({ enabled: z.boolean() });
const activateSchema = z.object({ slug: z.string().min(1).max(140) });
const documentSchema = z.object({
  path: z.string().min(1).max(300),
  content: z.string(),
  expectedEtag: z.string().max(80).optional(),
});
const ETAG_NOISE_RE = /^(?:W\/)?"?|"$/g;
const PUBLIC_ROUTES = new Set(["POST /v1/auth/pair", "POST /v1/auth/refresh"]);
const NO_DEVICE: DeviceSummary = { id: "", name: "", platform: "", createdAt: 0, lastSeenAt: 0 };

function matchSegments(pattern: string[], actual: string[]): Record<string, string> | null {
  if (pattern.length !== actual.length) return null;
  const params: Record<string, string> = {};
  for (const [index, segment] of pattern.entries()) {
    const value = actual[index] ?? "";
    if (segment.startsWith(":")) {
      try {
        params[segment.slice(1)] = decodeURIComponent(value);
      } catch {
        return null;
      }
    } else if (segment !== value) {
      return null;
    }
  }
  return params;
}

function numericId(context: Context): number {
  const value = Number(context.params["id"]);
  if (!Number.isSafeInteger(value) || value < 1) throw new ApiError("bad_request", "Invalid id.");
  return value;
}

/** WorkRunner and WorkStore report rejected owner actions as plain errors. */
function ownerAction<Result>(action: () => Result): Result {
  try {
    return action();
  } catch (error) {
    throw new ApiError("conflict", error instanceof Error ? error.message : String(error));
  }
}

/** Versioned, device-authenticated API for the native apps. */
export class NativeApi {
  readonly auth: DeviceAuth;
  readonly realtime: RealtimeHub;
  private readonly deps: NativeApiDeps;
  private readonly todos: TodoStore;
  private readonly routes: Route[] = [];

  constructor(deps: NativeApiDeps) {
    this.deps = deps;
    this.auth = new DeviceAuth(deps.store.db, String(deps.ownerId));
    this.todos = new TodoStore(deps.todosPath, deps.store.db);
    this.realtime = new RealtimeHub({
      timeline: deps.timeline,
      readRunning: () => readRunningItems(deps.store, deps.ownerId),
      isDeviceActive: (deviceId) => this.auth.isActive(deviceId),
      onAudienceChange: deps.onAudienceChange,
      pollIntervalMs: deps.pollIntervalMs,
    });
    this.registerAuth();
    this.registerChat();
    this.registerMedia();
    this.registerControls();
    this.registerCanvas();
    this.registerMemory();
  }

  get websocket(): WebSocketHandler<SocketData> {
    return this.realtime.handler;
  }

  publishHub(snapshot: HubSnapshot): void {
    this.realtime.broadcastHub(snapshot);
  }

  publishCanvas(canvas: CanvasSummary | null): void {
    this.realtime.broadcastCanvas(canvas);
  }

  close(): void {
    this.realtime.close();
  }

  private on(method: string, path: string, handler: Handler): void {
    this.routes.push({ method, segments: path.split("/"), handler });
  }

  /** Returns undefined once a request has been upgraded to a WebSocket. */
  async handle(req: Request, server: Server<SocketData>): Promise<Response | undefined> {
    try {
      const url = new URL(req.url);
      if (url.pathname === "/v1/ws") return this.upgrade(req, url, server);
      return await this.dispatch(req, url);
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error);
      logger.error("Native API request failed", { error: String(error) });
      return json({ error: "Something went wrong.", code: "internal" }, 500);
    }
  }

  private upgrade(req: Request, url: URL, server: Server<SocketData>): Response | undefined {
    const device = this.auth.authenticate(req);
    const cursor = integerParam(url, "afterSeq") ?? null;
    if (server.upgrade(req, { data: { deviceId: device.id, cursor } })) return undefined;
    return json({ error: "Expected a WebSocket upgrade.", code: "upgrade_required" }, 426);
  }

  private dispatch(req: Request, url: URL): Response | Promise<Response> {
    const isPublic = PUBLIC_ROUTES.has(`${req.method} ${url.pathname}`);
    // Authenticate before routing so an anonymous caller cannot probe which routes exist.
    const device = isPublic ? NO_DEVICE : this.auth.authenticate(req);
    const actual = url.pathname.split("/");
    const method = req.method === "HEAD" ? "GET" : req.method;
    let pathExists = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, actual);
      if (!params) continue;
      pathExists = true;
      if (route.method === method) return route.handler({ req, url, params, device });
    }
    if (pathExists) throw new ApiError("method_not_allowed", "Method not allowed.");
    throw new ApiError("not_found", "Not found.");
  }

  private serverInfo() {
    return {
      name: "Rachel",
      apiVersion: API_VERSION,
      latestSeq: this.deps.timeline.latestSeq(),
      maxSingleUploadBytes: MAX_SINGLE_UPLOAD_BYTES,
      maxUploadBytes: MAX_MEDIA_BYTES,
      chunkSize: MAX_CHUNK_BYTES,
    };
  }

  private registerAuth(): void {
    this.on("POST", "/v1/auth/pair", async ({ req }) => {
      const { code, deviceName, platform } = await readJson(req, pairSchema);
      const grant = this.auth.pair(code, { name: deviceName, platform });
      logger.info("Native device paired", { deviceId: grant.deviceId, platform });
      return json({ ...grant, serverInfo: this.serverInfo() }, 201);
    });
    this.on("POST", "/v1/auth/refresh", async ({ req }) => {
      const { refreshToken } = await readJson(req, refreshSchema);
      return json({ ...this.auth.refresh(refreshToken), serverInfo: this.serverInfo() });
    });
    this.on("GET", "/v1/auth/devices", ({ device }) =>
      json({
        devices: this.auth
          .listDevices()
          .map((item) => ({ ...item, current: item.id === device.id })),
      }),
    );
    this.on("DELETE", "/v1/auth/devices/:id", ({ params }) => this.revoke(params["id"] ?? ""));
    this.on("POST", "/v1/auth/revoke", ({ device }) => this.revoke(device.id));
  }

  private revoke(deviceId: string): Response {
    if (!this.auth.revoke(deviceId)) throw new ApiError("not_found", "Device not found.");
    this.realtime.dropRevoked();
    return json({ revoked: deviceId });
  }

  private registerChat(): void {
    const { deps } = this;
    this.on("GET", "/v1/chat/messages", ({ url }) => {
      // Read the cursor first: a concurrent write may then be replayed, but never skipped.
      const latestSeq = deps.timeline.latestSeq();
      const page = deps.timeline.list({
        afterSeq: integerParam(url, "afterSeq"),
        beforeSeq: integerParam(url, "beforeSeq"),
        limit: integerParam(url, "limit", { min: 1, max: 200 }) ?? 50,
      });
      return json({ ...page, latestSeq });
    });
    this.on("POST", "/v1/chat/messages", async ({ req }) => {
      const result = acceptNativeMessage(deps, await readJson(req, sendSchema));
      return json(result, result.duplicate ? 200 : 201);
    });
    this.on("POST", "/v1/runs/:id/stop", (context) => {
      const runId = numericId(context);
      ownerAction(() => deps.stop(runId));
      return json({ runId, stopping: true });
    });
    this.on("POST", "/v1/runs/:id/resume", (context) => {
      const run = ownerAction(() => deps.resume(numericId(context)));
      deps.wake();
      return json({ runId: run.id });
    });
    this.on("POST", "/v1/runs/:id/retry-delivery", (context) => {
      const runId = numericId(context);
      ownerAction(() => deps.retryDelivery(runId));
      deps.wake();
      return json({ runId, retrying: true });
    });
  }

  private registerMedia(): void {
    const { media } = this.deps;
    const uploadId = ({ params }: Context) => params["uploadId"] ?? "";
    this.on("POST", "/v1/media", ({ req }) => uploadMedia(media, req));
    this.on("POST", "/v1/media/uploads", ({ req }) => createUpload(media, req));
    this.on("GET", "/v1/media/uploads/:uploadId", (context) => getUpload(media, uploadId(context)));
    this.on("PATCH", "/v1/media/uploads/:uploadId", (context) =>
      appendUpload(media, uploadId(context), context.req),
    );
    this.on("POST", "/v1/media/uploads/:uploadId/complete", (context) =>
      completeUpload(media, uploadId(context)),
    );
    this.on("GET", "/v1/media/:id", ({ params, req, url }) =>
      downloadMedia(media, params["id"] ?? "", req, url.searchParams.get("format")),
    );
  }

  private registerControls(): void {
    const { deps } = this;
    this.on("GET", "/v1/hub", async () =>
      json({ ...(await deps.readSnapshot()), latestSeq: deps.timeline.latestSeq() }),
    );
    this.on("GET", "/v1/workers", () => json({ workers: listWorkers(deps.store, deps.ownerId) }));
    this.on("GET", "/v1/workers/:id", async (context) =>
      json({ worker: await readWorker(deps, numericId(context)) }),
    );
    this.on("POST", "/v1/workers/:id/message", async (context) => {
      const workerId = numericId(context);
      const input = await readJson(context.req, workerMessageSchema);
      const result = sendWorkerMessage(deps.store, deps.ownerId, workerId, input);
      deps.wake();
      return json(result, result.duplicate ? 200 : 201);
    });
    this.on("POST", "/v1/workers/:id/stop", (context) => {
      const worker = requireWorker(deps.store, deps.ownerId, numericId(context));
      stopWorker(deps.store, worker.id);
      deps.wake();
      return json({ workerId: worker.id, stopped: true });
    });
    this.registerTodos();
    this.on("POST", "/v1/settings/effort", async ({ req }) => {
      const { effort } = await readJson(req, effortSchema);
      await setReasoningEffort(deps.sharedDir, effort);
      await deps.refresh();
      return json({ effort });
    });
    this.on("POST", "/v1/settings/voice-replies", async ({ req }) => {
      const { enabled } = await readJson(req, voiceRepliesSchema);
      await setVoiceReplies(deps.sharedDir, enabled);
      await deps.refresh();
      return json({ voiceReplies: enabled });
    });
  }

  private registerTodos(): void {
    const { deps, todos } = this;
    const saved = async (item: TodoItem | null, status = 200) => {
      await deps.refresh();
      return json({ item, todos: todos.read() }, status);
    };
    this.on("GET", "/v1/todos", () => json({ todos: todos.read() }));
    this.on("POST", "/v1/todos/items", async ({ req }) => {
      const input = await readJson(req, todoAddSchema);
      const previous = input.requestId ? this.savedResponse(input.requestId) : null;
      if (previous) return json({ item: previous, todos: todos.read() });
      const item = todos.add(input);
      if (input.requestId) this.saveResponse(input.requestId, item);
      return saved(item, 201);
    });
    this.on("PATCH", "/v1/todos/items/:id", async ({ params, req }) =>
      saved(todos.update(params["id"] ?? "", await readJson(req, todoPatchSchema))),
    );
    this.on("DELETE", "/v1/todos/items/:id", ({ params }) => {
      todos.remove(params["id"] ?? "");
      return saved(null);
    });
  }

  private savedResponse(requestId: string): TodoItem | null {
    const row = this.deps.store.db
      .query("SELECT response FROM native_requests WHERE owner_id=? AND request_id=?")
      .get(String(this.deps.ownerId), requestId) as { response: string } | null;
    return row ? (JSON.parse(row.response) as TodoItem) : null;
  }

  private saveResponse(requestId: string, item: TodoItem): void {
    this.deps.store.db.run(
      "INSERT OR REPLACE INTO native_requests(owner_id,request_id,response,created_at) VALUES(?,?,?,?)",
      [String(this.deps.ownerId), requestId, JSON.stringify(item), Date.now()],
    );
  }

  private registerCanvas(): void {
    const { deps } = this;
    this.on("GET", "/v1/canvas", async () => {
      const [current, versions] = await Promise.all([
        readCanvas(deps.sharedDir),
        listCanvasVersions(deps.sharedDir),
      ]);
      return json({ ...current, versions });
    });
    this.on("GET", "/v1/canvas/versions", async () =>
      json({ versions: await listCanvasVersions(deps.sharedDir) }),
    );
    this.on("GET", "/v1/canvas/versions/:slug", async ({ params }) => {
      const { html, ...version } = await readCanvasVersion(deps.sharedDir, params["slug"] ?? "");
      return json({ version, html });
    });
    this.on("POST", "/v1/canvas/activate", async ({ req }) => {
      const { slug } = await readJson(req, activateSchema);
      const { preservedAs } = await activateCanvas(deps.sharedDir, slug);
      await deps.refresh();
      const [current, versions] = await Promise.all([
        readCanvas(deps.sharedDir),
        listCanvasVersions(deps.sharedDir),
      ]);
      return json({ ...current, versions, preservedAs });
    });
  }

  private registerMemory(): void {
    const { sharedDir, store } = this.deps;
    this.on("GET", "/v1/memory/search", async ({ url }) => {
      const query = (url.searchParams.get("q") ?? "").slice(0, 300);
      const limit = integerParam(url, "limit", { min: 1, max: 50 }) ?? 20;
      return json({ query, results: await searchAllMemory(sharedDir, store.db, query, limit) });
    });
    this.on("GET", "/v1/memory/items", async () =>
      json({ items: await listMemoryItems(sharedDir) }),
    );
    this.on("GET", "/v1/memory/document", ({ url }) => {
      const document = readMemoryDocument(sharedDir, url.searchParams.get("path") ?? "");
      return json(document, 200, { ETag: `"${document.etag}"` });
    });
    this.on("PUT", "/v1/memory/document", async ({ req }) => {
      const input = await readJson(req, documentSchema);
      const expectedEtag = (input.expectedEtag ?? req.headers.get("if-match") ?? "").replace(
        ETAG_NOISE_RE,
        "",
      );
      if (!expectedEtag) {
        throw new ApiError("precondition_required", "Send expectedEtag or If-Match to save.");
      }
      const document = await writeMemoryDocument(sharedDir, store.db, { ...input, expectedEtag });
      return json(document, 200, { ETag: `"${document.etag}"` });
    });
  }
}
