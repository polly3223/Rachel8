import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  type AntigravityQuotaSnapshot,
  getCachedAntigravityQuota,
} from "../ai/antigravity-quota.ts";
import { logger } from "../lib/logger.ts";
import { OAUTH_PENDING_TTL_MS } from "../lib/mcp-oauth.ts";
import {
  BUILTIN_CONNECTORS,
  isHttpConnectorReady,
  loadConnectors,
  loadFlusoCredentials,
  loadOAuthState,
} from "../lib/mcp-store.ts";
import { getReasoningEffort, getVoiceReplies } from "../lib/reasoning-effort.ts";
import type { WorkStore } from "../lib/work-store.ts";
import { workerBoard } from "../lib/workers.ts";
import {
  type ElevenLabsQuota,
  getCachedElevenLabsQuota,
  resolveElevenLabsModelId,
} from "../telegram/voice.ts";
import type {
  AntigravityQuotaStatus,
  CanvasPayload,
  ConnectorSummary,
  HubSnapshot,
  RunningItem,
  RunSummary,
  TaskSummary,
  TodoData,
  TodoSection,
  VoiceStatus,
} from "./types.ts";

export const MAX_CANVAS_BYTES = 512 * 1024;

const ACTIVE_STATES = new Set(["queued", "running", "pending_message", "steering"]);
const LINE_SPLIT_RE = /\r?\n/;
const INDENTED_RE = /^[ \t]+/;
const DONE_SUBITEM_RE = /^\[[xX→]\]\s/;
const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const HTML_H1_RE = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i;
const HTML_TAG_RE = /<[^>]*>/g;
const WHITESPACE_RUN_RE = /\s+/g;

const canvasMetaSchema = z.object({
  title: z.string().optional(),
  subtitle: z.string().optional(),
});

interface TodoParseState {
  lastUpdated: string;
  sections: TodoSection[];
  recentDone: string[];
  current: TodoSection | null;
  inDone: boolean;
  canAttachSubItem: boolean;
}

function attachTodoSubItem(current: TodoSection, trimmed: string): void {
  const rawSub = trimmed.slice(2).trim();
  if (DONE_SUBITEM_RE.test(rawSub)) return;
  const subText = rawSub.startsWith("[ ] ") ? rawSub.slice(4).trim() : rawSub;
  if (subText && current.items.length > 0) {
    current.items[current.items.length - 1] += `\n- ${subText}`;
  }
}

function applyOpenTodoLine(state: TodoParseState, line: string, trimmed: string): void {
  if (!state.current) {
    state.canAttachSubItem = false;
    return;
  }
  const isIndented = INDENTED_RE.test(line);
  if (!isIndented && trimmed.startsWith("- [ ] ")) {
    state.current.items.push(trimmed.slice(6).trim());
    state.canAttachSubItem = true;
    return;
  }
  if (state.canAttachSubItem && isIndented && trimmed.startsWith("- ")) {
    attachTodoSubItem(state.current, trimmed);
    return;
  }
  state.canAttachSubItem = false;
}

function applyTodoLine(state: TodoParseState, line: string): void {
  const trimmed = line.trim();
  if (trimmed.startsWith("Last updated:")) {
    state.lastUpdated = trimmed.slice("Last updated:".length).trim();
    state.canAttachSubItem = false;
    return;
  }
  if (trimmed.startsWith("## ")) {
    const heading = trimmed.slice(3).trim();
    state.inDone = heading.toLowerCase().startsWith("done");
    state.current = state.inDone ? null : { title: heading, items: [] };
    if (state.current) state.sections.push(state.current);
    state.canAttachSubItem = false;
    return;
  }
  if (state.inDone) {
    if (
      (trimmed.startsWith("- [x] ") || trimmed.startsWith("- [→] ")) &&
      state.recentDone.length < 15
    ) {
      state.recentDone.push(trimmed.slice(6).trim());
    }
    state.canAttachSubItem = false;
    return;
  }
  applyOpenTodoLine(state, line, trimmed);
}

export function parseTodosMarkdown(md: string): TodoData {
  const state: TodoParseState = {
    lastUpdated: "",
    sections: [],
    recentDone: [],
    current: null,
    inDone: false,
    canAttachSubItem: false,
  };
  for (const line of md.split(LINE_SPLIT_RE)) applyTodoLine(state, line);

  const nonEmptySections = state.sections.filter((section) => section.items.length > 0);
  const openCount = nonEmptySections.reduce((sum, section) => sum + section.items.length, 0);
  return {
    lastUpdated: state.lastUpdated,
    openCount,
    sections: nonEmptySections,
    recentDone: state.recentDone,
  };
}

async function readTodos(todosPath: string): Promise<TodoData> {
  try {
    return parseTodosMarkdown(await readFile(todosPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { lastUpdated: "", openCount: 0, sections: [], recentDone: [] };
    }
    throw error;
  }
}

function cleanHtmlHeadingText(raw: string): string {
  return raw
    .replace(HTML_TAG_RE, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ")
    .replace(WHITESPACE_RUN_RE, " ")
    .trim();
}

export function extractCanvasTitle(html: string): string {
  const titleMatch = HTML_TITLE_RE.exec(html);
  const fromTitle = titleMatch?.[1] ? cleanHtmlHeadingText(titleMatch[1]) : "";
  if (fromTitle) return fromTitle.slice(0, 120);
  const h1Match = HTML_H1_RE.exec(html);
  const fromH1 = h1Match?.[1] ? cleanHtmlHeadingText(h1Match[1]) : "";
  if (fromH1) return fromH1.slice(0, 120);
  return "Canvas";
}

async function readCanvasMeta(canvasDir: string): Promise<{ title: string; subtitle: string }> {
  const metaPath = join(canvasDir, "current.json");
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed = canvasMetaSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { title: "", subtitle: "" };
    return {
      title: parsed.data.title?.trim().slice(0, 120) ?? "",
      subtitle: parsed.data.subtitle?.trim().slice(0, 160) ?? "",
    };
  } catch {
    return { title: "", subtitle: "" };
  }
}

export async function readCanvas(sharedDir: string): Promise<CanvasPayload> {
  const canvasDir = join(sharedDir, "rachel-memory", "canvas");
  const htmlPath = join(canvasDir, "current.html");
  const info = await stat(htmlPath).catch(() => null);
  if (!info?.isFile()) return { canvas: null, html: null };

  if (info.size > MAX_CANVAS_BYTES) {
    logger.warn("Mini App canvas exceeds size limit", {
      sizeBytes: info.size,
      maxBytes: MAX_CANVAS_BYTES,
    });
    return { canvas: null, html: null };
  }

  let html: string;
  try {
    html = await readFile(htmlPath, "utf8");
  } catch {
    return { canvas: null, html: null };
  }

  const sizeBytes = Buffer.byteLength(html, "utf8");
  if (sizeBytes > MAX_CANVAS_BYTES) {
    logger.warn("Mini App canvas exceeds size limit", { sizeBytes, maxBytes: MAX_CANVAS_BYTES });
    return { canvas: null, html: null };
  }

  const meta = await readCanvasMeta(canvasDir);
  const title = meta.title || extractCanvasTitle(html);
  const subtitle = meta.subtitle;
  const revision = createHash("sha256")
    .update(html)
    .update("\0")
    .update(title)
    .update("\0")
    .update(subtitle)
    .digest("hex")
    .slice(0, 16);

  return {
    canvas: {
      title,
      subtitle,
      updatedAt: Math.trunc(info.mtimeMs),
      sizeBytes,
      revision,
    },
    html,
  };
}

type ConnectorRecord = Awaited<ReturnType<typeof loadConnectors>>[string];

function describeReadyHttpConnector(
  spec: Extract<ConnectorRecord, { type: "http" }>,
  state: Awaited<ReturnType<typeof loadOAuthState>>,
): string {
  if (spec.noAuth) return "No auth";
  if (spec.headers && Object.keys(spec.headers).length > 0) return "Static headers";
  return state.tokens?.refresh_token ? "OAuth active" : "OAuth connected";
}

async function summarizeConnector(
  sharedDir: string,
  name: string,
  spec: ConnectorRecord | undefined,
): Promise<ConnectorSummary> {
  if (!spec) return { name, type: "preset", state: "setup", detail: "Preset available" };
  if (!spec.enabled) return { name, type: spec.type, state: "disabled", detail: "Disabled" };
  if (spec.type === "fluso") {
    const creds = await loadFlusoCredentials(sharedDir);
    return creds?.token
      ? { name, type: "fluso", state: "connected", detail: "Active token" }
      : { name, type: "fluso", state: "setup", detail: "Token required" };
  }
  const state = await loadOAuthState(sharedDir, name);
  if (isHttpConnectorReady(spec, state)) {
    return {
      name,
      type: "http",
      state: "connected",
      detail: describeReadyHttpConnector(spec, state),
    };
  }
  if (state.pending && Date.now() - state.pending.createdAt <= OAUTH_PENDING_TTL_MS) {
    return { name, type: "http", state: "pending", detail: "Pending authorization" };
  }
  return { name, type: "http", state: "setup", detail: "Auth required" };
}

async function readConnectorSummaries(sharedDir: string): Promise<ConnectorSummary[]> {
  const configured = await loadConnectors(sharedDir);
  const names = [
    ...new Set([...Object.keys(configured), ...Object.keys(BUILTIN_CONNECTORS)]),
  ].sort();

  const items: ConnectorSummary[] = [];
  for (const name of names) {
    items.push(await summarizeConnector(sharedDir, name, configured[name]));
  }
  return items;
}

interface RawRunRow {
  id: number;
  kind: "task" | "telegram";
  key: string;
  state: string;
  activity: string;
  created_at: number;
  started_at: number | null;
  worker_id: number | null;
}

interface RawActiveRunRow extends RawRunRow {
  task_name: string | null;
}

interface RawWorkerRow {
  id: number;
  name: string;
  run_id: number;
  state: string;
  activity: string;
  turns: number;
  max_turns: number;
  stopped: number;
  review_state: string | null;
}

interface RawTaskRow {
  id: number;
  name: string;
  type: string;
  cron: string | null;
  timezone: string;
  next_run: number;
}

function mapRun(row: RawRunRow): RunSummary {
  return {
    id: row.id,
    kind: row.kind,
    key: row.key,
    state: row.state,
    activity: row.activity,
    createdAt: row.created_at,
    startedAt: row.started_at,
    workerId: row.worker_id,
  };
}

function lookupRunTiming(
  store: WorkStore,
  runId: number,
  activeById: Map<number, RawActiveRunRow>,
  activeByWorkerId: Map<number, RawActiveRunRow>,
  workerId: number,
): { createdAt: number; startedAt: number | null } {
  const matched = activeById.get(runId) ?? activeByWorkerId.get(workerId);
  if (matched) return { createdAt: matched.created_at, startedAt: matched.started_at };
  const row = store.db.query("SELECT created_at, started_at FROM runs WHERE id = ?").get(runId) as {
    created_at: number;
    started_at: number | null;
  } | null;
  return { createdAt: row?.created_at ?? 0, startedAt: row?.started_at ?? null };
}

function runningPriority(state: string): number {
  return state === "running" ? 0 : 1;
}

function buildRunningItems(
  store: WorkStore,
  activeRows: RawActiveRunRow[],
  activeWorkers: RawWorkerRow[],
): RunningItem[] {
  const activeById = new Map<number, RawActiveRunRow>();
  const activeByWorkerId = new Map<number, RawActiveRunRow>();
  for (const row of activeRows) {
    activeById.set(row.id, row);
    if (row.worker_id !== null) {
      const existing = activeByWorkerId.get(row.worker_id);
      if (!existing || (row.state === "running" && existing.state !== "running")) {
        activeByWorkerId.set(row.worker_id, row);
      }
    }
  }

  const seenWorkerIds = new Set<number>();
  const seenRunIds = new Set<number>();
  const items: RunningItem[] = [];

  for (const worker of activeWorkers) {
    seenWorkerIds.add(worker.id);
    seenRunIds.add(worker.run_id);
    const timing = lookupRunTiming(store, worker.run_id, activeById, activeByWorkerId, worker.id);
    items.push({
      id: `worker:${worker.id}`,
      kind: "worker",
      runId: worker.run_id,
      label: worker.name,
      state: worker.state,
      activity: worker.activity,
      createdAt: timing.createdAt,
      startedAt: timing.startedAt,
      workerId: worker.id,
      turns: worker.turns,
      maxTurns: worker.max_turns,
      stopped: Boolean(worker.stopped),
    });
  }

  for (const row of activeRows) {
    if (seenRunIds.has(row.id)) continue;
    if (row.worker_id !== null) {
      if (seenWorkerIds.has(row.worker_id)) continue;
      seenWorkerIds.add(row.worker_id);
      items.push({
        id: `worker:${row.worker_id}`,
        kind: "worker",
        runId: row.id,
        label: `Worker #${row.worker_id}`,
        state: row.state,
        activity: row.activity,
        createdAt: row.created_at,
        startedAt: row.started_at,
        workerId: row.worker_id,
        turns: null,
        maxTurns: null,
        stopped: false,
      });
      continue;
    }
    const kind = row.kind === "telegram" ? "chat" : "task";
    const taskName = row.task_name?.trim();
    const label = kind === "chat" ? `Chat #${row.id}` : taskName || `Task #${row.id}`;
    items.push({
      id: `run:${row.id}`,
      kind,
      runId: row.id,
      label,
      state: row.state,
      activity: row.activity,
      createdAt: row.created_at,
      startedAt: row.started_at,
      workerId: null,
      turns: null,
      maxTurns: null,
      stopped: false,
    });
  }

  return items.sort(
    (a, b) => runningPriority(a.state) - runningPriority(b.state) || b.runId - a.runId,
  );
}

export interface QuotaReadOptions {
  staleWhileRevalidate?: boolean;
  onRefresh?: () => void;
}

function resolveVoiceQuota(options: SnapshotOptions): Promise<ElevenLabsQuota | null> {
  const quotaOpts: QuotaReadOptions = {
    staleWhileRevalidate: options.nonBlockingQuotas,
    onRefresh: options.onQuotaRefreshed,
  };
  if (options.readVoiceQuota) {
    return options.readVoiceQuota(quotaOpts).catch(() => null);
  }
  return getCachedElevenLabsQuota({
    sharedDir: options.sharedDir,
    staleWhileRevalidate: options.nonBlockingQuotas,
    onRefresh: options.onQuotaRefreshed,
  });
}

function resolveAntigravityQuota(
  options: SnapshotOptions,
): Promise<AntigravityQuotaSnapshot | null> {
  const quotaOpts: QuotaReadOptions = {
    staleWhileRevalidate: options.nonBlockingQuotas,
    onRefresh: options.onQuotaRefreshed,
  };
  if (options.readAntigravityQuota) {
    return options.readAntigravityQuota(quotaOpts).catch(() => null);
  }
  return getCachedAntigravityQuota({
    staleWhileRevalidate: options.nonBlockingQuotas,
    onRefresh: options.onQuotaRefreshed,
  });
}

function mapAntigravityQuota(
  quota: AntigravityQuotaSnapshot | null,
): AntigravityQuotaStatus | null {
  if (!quota) return null;
  return {
    groups: quota.groups.map((group) => ({
      name: group.name,
      buckets: group.buckets.map((bucket) => ({
        id: bucket.id,
        name: bucket.name,
        window: bucket.window,
        remainingPercent: bucket.remainingPercent,
        resetAt: bucket.resetAt,
      })),
    })),
    fetchedAt: quota.fetchedAt,
  };
}

export interface SnapshotOptions {
  todosPath: string;
  sharedDir: string;
  store: WorkStore;
  ownerId: number;
  model: string;
  defaultEffort?: string;
  readVoiceQuota?: (options?: QuotaReadOptions) => Promise<ElevenLabsQuota | null>;
  readAntigravityQuota?: (options?: QuotaReadOptions) => Promise<AntigravityQuotaSnapshot | null>;
  nonBlockingQuotas?: boolean;
  onQuotaRefreshed?: () => void;
}

export async function getHubSnapshot(
  options: SnapshotOptions,
): Promise<{ snapshot: HubSnapshot; fingerprint: string }> {
  const [todos, effort, voiceReplies, connectors, voiceQuota, agyQuota, canvasPayload] =
    await Promise.all([
      readTodos(options.todosPath),
      getReasoningEffort(options.sharedDir, options.defaultEffort),
      getVoiceReplies(options.sharedDir),
      readConnectorSummaries(options.sharedDir),
      resolveVoiceQuota(options),
      resolveAntigravityQuota(options),
      readCanvas(options.sharedDir),
    ]);

  const activeRows = options.store.db
    .query(
      "SELECT r.id, r.kind, r.key, r.state, r.activity, r.created_at, r.started_at, r.worker_id, t.name AS task_name FROM runs r LEFT JOIN tasks t ON t.id = r.task_id WHERE r.state IN ('running','queued','steering','pending_message') ORDER BY r.id DESC LIMIT 24",
    )
    .all() as RawActiveRunRow[];

  const recentRows = options.store.db
    .query(
      "SELECT id, kind, key, state, activity, created_at, started_at, worker_id FROM runs WHERE state NOT IN ('running','queued','steering','pending_message') ORDER BY id DESC LIMIT 8",
    )
    .all() as RawRunRow[];

  const allWorkers = workerBoard(options.store, String(options.ownerId)) as RawWorkerRow[];
  const activeWorkers = allWorkers.filter((worker) => ACTIVE_STATES.has(worker.state));
  const running = buildRunningItems(options.store, activeRows, activeWorkers);

  const taskRows = options.store.db
    .query(
      "SELECT id, name, type, cron, timezone, next_run FROM tasks WHERE enabled=1 ORDER BY next_run",
    )
    .all() as RawTaskRow[];

  const tasks: TaskSummary[] = taskRows.map((task) => ({
    id: task.id,
    name: task.name,
    type: task.type,
    cron: task.cron,
    timezone: task.timezone,
    nextRun: task.next_run,
  }));

  const voice: VoiceStatus = {
    provider: "elevenlabs",
    model: resolveElevenLabsModelId(),
    quota: voiceQuota
      ? {
          tier: voiceQuota.tier,
          status: voiceQuota.status,
          used: voiceQuota.used,
          limit: voiceQuota.limit,
          remaining: voiceQuota.remaining,
          percentUsed: voiceQuota.percentUsed,
          nextResetAt: voiceQuota.nextResetAt,
          canExtend: voiceQuota.canExtend,
        }
      : null,
    fetchedAt: voiceQuota?.fetchedAt ?? null,
  };

  const antigravityQuota = mapAntigravityQuota(agyQuota);

  const status = {
    provider: "antigravity" as const,
    model: options.model,
    effort,
    voiceReplies,
    antigravityQuota,
    voice,
    running,
    recentRuns: recentRows.map(mapRun),
    tasks,
    connectors,
  };

  const { canvas } = canvasPayload;
  const fingerprint = String(
    Bun.hash(
      JSON.stringify({
        todos,
        status: {
          ...status,
          antigravityQuota: antigravityQuota ? antigravityQuota.groups : null,
          voice: { provider: voice.provider, model: voice.model, quota: voice.quota },
        },
        canvas: canvas
          ? {
              title: canvas.title,
              subtitle: canvas.subtitle,
              sizeBytes: canvas.sizeBytes,
              revision: canvas.revision,
            }
          : null,
      }),
    ),
  );
  return {
    snapshot: { todos, status, canvas, generatedAt: Date.now() },
    fingerprint,
  };
}
