import { z } from "zod";

import {
  DEFAULT_FLUSO_BASE_URL,
  type FlusoConnectorSpec,
  loadFlusoCredentials,
} from "./mcp-store.ts";

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const PAUSED_RUN_STATUSES = new Set(["waiting_action", "held"]);
const MAX_ITEM_PAGES = 20;
const TRAILING_SLASHES_RE = /\/+$/;
const EPHEMERAL_PROJECT_NAME = "Rachel MCP";
const EPHEMERAL_PROJECT_DESC = "Ephemeral API threads managed automatically by Rachel8.";
const STALE_EPHEMERAL_MS = 15 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_SWEEP_DELETES = 10;

const projectCache = new Map<string, string>();
const ephemeralThreads = new Set<string>();
const managedThreads = new Set<string>();
const lastSweepAt = new Map<string, number>();

const runArgsSchema = z.object({
  prompt: z.string().min(1),
  thread_id: z.string().min(1).optional(),
  agent_id: z.string().min(1).optional(),
  reasoning_effort: z.enum(["minimal", "low", "medium", "high"]).default("low"),
  keep_thread: z.boolean().default(false),
  timeout_seconds: z.number().min(5).max(300).default(120),
});

const statusArgsSchema = z.object({
  thread_id: z.string().min(1),
  run_id: z.string().min(1),
  wait_seconds: z.number().min(0).max(300).default(0),
  cancel: z.boolean().default(false),
  keep_thread: z.boolean().default(false),
});

const approveArgsSchema = z.object({
  approval_id: z.string().min(1),
  decision: z.enum(["allow", "deny"]),
  thread_id: z.string().min(1).optional(),
  run_id: z.string().min(1).optional(),
  wait_seconds: z.number().min(0).max(300).default(60),
  keep_thread: z.boolean().default(false),
});

export interface FlusoConnectionSummary {
  server_id: string;
  display_name: string;
  status: string;
  tool_count?: number;
}

export interface FlusoProbeResult {
  email: string;
  access: string;
  apps: FlusoConnectionSummary[];
}

export const FLUSO_MCP_TOOLS = [
  {
    name: "fluso_connections",
    description:
      "List apps connected in the owner's Fluso Cloud account (e.g. Gmail, Slack, Google Calendar, Drive, Docs, Sheets, Slides) with status and tool counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "fluso_run",
    description:
      "Run a task in the owner's Fluso Cloud workspace to access Fluso-connected apps such as Gmail, Slack, Google Calendar, Drive, Docs, Sheets and Slides. Runs in a dedicated 'Rachel MCP' project and auto-deletes ephemeral threads on completion/failure (including across fluso_status/fluso_approve) unless keep_thread is true.",
    inputSchema: z.toJSONSchema(runArgsSchema),
  },
  {
    name: "fluso_status",
    description:
      "Check the status and output of a Fluso run (optionally waiting up to wait_seconds) or cancel an active run. Automatically deletes ephemeral Rachel threads when they reach a terminal state unless keep_thread is true.",
    inputSchema: z.toJSONSchema(statusArgsSchema),
  },
  {
    name: "fluso_approve",
    description:
      "Allow once or deny a pending Fluso tool approval returned in waiting_action. Only approve external writes or sends after explicit owner authorization. Automatically deletes ephemeral Rachel threads on terminal completion unless keep_thread is true.",
    inputSchema: z.toJSONSchema(approveArgsSchema),
  },
  {
    name: "fluso_agents",
    description: "List saved agents in the owner's Fluso Cloud account.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
] as const;

interface FlusoAuth {
  baseUrl: string;
  token: string;
}

interface FlusoProjectRecord {
  id?: string;
  name?: string;
  archived_at?: string | null;
}

interface FlusoThreadRecord {
  thread_id?: string;
  id?: string;
  updated_at?: string;
  created_at?: string;
  metadata?: Record<string, unknown> | null;
}

interface FlusoRunRecord {
  id: string;
  thread_id: string;
  status: string;
  outcome?: string | null;
  error?: { code?: string; message?: string; retryable?: boolean } | null;
}

export function resetFlusoRuntimeCaches(): void {
  projectCache.clear();
  ephemeralThreads.clear();
  managedThreads.clear();
  lastSweepAt.clear();
}

async function resolveFlusoAuth(sharedDir: string, spec?: FlusoConnectorSpec): Promise<FlusoAuth> {
  const creds = await loadFlusoCredentials(sharedDir);
  if (!creds?.token) {
    throw new Error(
      "Fluso developer token is not configured. Run /connector_connect fluso <token>.",
    );
  }
  const baseUrl = (spec?.baseUrl ?? creds.baseUrl ?? DEFAULT_FLUSO_BASE_URL).replace(
    TRAILING_SLASHES_RE,
    "",
  );
  return { baseUrl, token: creds.token };
}

async function flusoFetch<T = unknown>(
  auth: FlusoAuth,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const url = path.startsWith("http")
    ? path
    : path.startsWith("/v1/")
      ? new URL(path, new URL(auth.baseUrl).origin).toString()
      : `${auth.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  if (new URL(url).origin !== new URL(auth.baseUrl).origin) {
    throw new Error("Refusing cross-origin Fluso API request");
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    Accept: "application/json",
    ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    ...init.headers,
  };
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Fluso API ${response.status}: ${text.slice(0, 400)}`);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

async function resolveEphemeralProjectId(auth: FlusoAuth): Promise<string | undefined> {
  const cached = projectCache.get(auth.baseUrl);
  if (cached) return cached;
  try {
    const listed = await flusoFetch<{ data?: FlusoProjectRecord[] }>(auth, "/projects");
    const existing = (listed.data ?? []).find(
      (proj) => proj.name === EPHEMERAL_PROJECT_NAME && !proj.archived_at && proj.id,
    );
    if (existing?.id) {
      projectCache.set(auth.baseUrl, existing.id);
      return existing.id;
    }
    const created = await flusoFetch<FlusoProjectRecord>(auth, "/projects", {
      method: "POST",
      body: { name: EPHEMERAL_PROJECT_NAME, description: EPHEMERAL_PROJECT_DESC },
    });
    if (created?.id) {
      projectCache.set(auth.baseUrl, created.id);
      return created.id;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function isManagedThread(
  auth: FlusoAuth,
  threadId: string,
  requireEphemeral: boolean,
): Promise<boolean> {
  if (requireEphemeral ? ephemeralThreads.has(threadId) : managedThreads.has(threadId)) {
    return true;
  }
  try {
    const thread = await flusoFetch<FlusoThreadRecord>(
      auth,
      `/threads/${encodeURIComponent(threadId)}`,
    );
    const meta = thread?.metadata ?? {};
    if (meta["rachel_ephemeral"] === true) return true;
    return !requireEphemeral && meta["rachel_managed"] === true;
  } catch {
    return false;
  }
}

async function deleteThreadQuietly(auth: FlusoAuth, threadId: string): Promise<boolean> {
  let deleted = false;
  await flusoFetch(auth, `/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" })
    .then(() => {
      deleted = true;
    })
    .catch(() => undefined);
  if (deleted) {
    ephemeralThreads.delete(threadId);
    managedThreads.delete(threadId);
  }
  return deleted;
}

async function isThreadIdle(auth: FlusoAuth, threadId: string): Promise<boolean> {
  try {
    const runs = await flusoFetch<{ data?: { status?: string }[] }>(
      auth,
      `/threads/${encodeURIComponent(threadId)}/runs?limit=1`,
    );
    const latest = runs.data?.[0];
    return !latest?.status || TERMINAL_RUN_STATUSES.has(latest.status);
  } catch {
    return false;
  }
}

function staleEphemeralThreadId(thread: FlusoThreadRecord, now: number): string | null {
  const tid = thread.thread_id ?? thread.id;
  if (!tid || thread.metadata?.["rachel_ephemeral"] !== true) return null;
  const stamp = Date.parse(thread.updated_at ?? thread.created_at ?? "");
  if (!Number.isFinite(stamp) || now - stamp < STALE_EPHEMERAL_MS) return null;
  return tid;
}

async function sweepStaleEphemeralThreads(auth: FlusoAuth, projectId: string): Promise<void> {
  const now = Date.now();
  if (now - (lastSweepAt.get(auth.baseUrl) ?? 0) < SWEEP_INTERVAL_MS) return;
  lastSweepAt.set(auth.baseUrl, now);
  try {
    const query = new URLSearchParams({ project_id: projectId, limit: "50" });
    const res = await flusoFetch<{ data?: FlusoThreadRecord[] }>(
      auth,
      `/threads?${query.toString()}`,
    );
    let deleted = 0;
    for (const thread of res.data ?? []) {
      if (deleted >= MAX_SWEEP_DELETES) break;
      const tid = staleEphemeralThreadId(thread, now);
      if (tid && (await isThreadIdle(auth, tid)) && (await deleteThreadQuietly(auth, tid))) {
        deleted += 1;
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
}

export async function probeFlusoConnector(
  sharedDir: string,
  spec?: FlusoConnectorSpec,
): Promise<FlusoProbeResult> {
  const auth = await resolveFlusoAuth(sharedDir, spec);
  const [me, conns] = await Promise.all([
    flusoFetch<{ user?: { email?: string }; access?: string }>(auth, "/auth/me"),
    flusoFetch<{ data?: Record<string, unknown>[] }>(auth, "/mcp-oauth/connections"),
  ]);
  const apps: FlusoConnectionSummary[] = (conns.data ?? []).map((item) => {
    const serverId = typeof item["server_id"] === "string" ? item["server_id"] : "";
    const displayName = typeof item["display_name"] === "string" ? item["display_name"] : serverId;
    const status = typeof item["status"] === "string" ? item["status"] : "unknown";
    return {
      server_id: serverId,
      display_name: displayName,
      status,
      ...(typeof item["tool_count"] === "number" ? { tool_count: item["tool_count"] } : {}),
    };
  });
  return {
    email: me.user?.email ?? "unknown",
    access: me.access ?? "unknown",
    apps,
  };
}

async function waitForRun(
  auth: FlusoAuth,
  threadId: string,
  runId: string,
  timeoutMs: number,
): Promise<{ run: FlusoRunRecord; timedOut: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 600;
  while (true) {
    const run = await flusoFetch<FlusoRunRecord>(
      auth,
      `/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}`,
    );
    if (TERMINAL_RUN_STATUSES.has(run.status) || PAUSED_RUN_STATUSES.has(run.status)) {
      return { run, timedOut: false };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { run, timedOut: true };
    await Bun.sleep(Math.min(delayMs, remaining));
    delayMs = Math.min(2500, Math.round(delayMs * 1.4));
  }
}

async function readPendingActions(auth: FlusoAuth, threadId: string): Promise<unknown[]> {
  const state = await flusoFetch<{
    pending_actions?: { id: string; kind: string; run_id: string; url?: string | null }[];
  }>(auth, `/threads/${encodeURIComponent(threadId)}/state`);
  const actions = state.pending_actions ?? [];
  return Promise.all(
    actions.map(async (action) => {
      if (!action.url) return action;
      try {
        const detail = await flusoFetch<Record<string, unknown>>(auth, action.url);
        return { ...action, detail };
      } catch {
        return action;
      }
    }),
  );
}

function collectAssistantItems(
  items: Record<string, unknown>[],
  messages: string[],
  attachments: unknown[],
): void {
  for (const item of items) {
    if (item["type"] !== "message" || item["role"] !== "assistant") continue;
    const text = typeof item["text"] === "string" ? item["text"].trim() : "";
    if (text) messages.push(text);
    const itemAttachments: unknown = item["attachments"];
    if (Array.isArray(itemAttachments) && itemAttachments.length) {
      attachments.push(...(itemAttachments as unknown[]));
    }
  }
}

async function readRunOutput(
  auth: FlusoAuth,
  threadId: string,
  runId: string,
): Promise<{ answer: string; attachments: unknown[] }> {
  const messages: string[] = [];
  const attachments: unknown[] = [];
  let after: string | null = null;
  let revision: string | null = null;
  for (let page = 0; page < MAX_ITEM_PAGES; page++) {
    const query = new URLSearchParams({ run_id: runId, limit: "100" });
    if (after) query.set("after", after);
    if (revision) query.set("revision", revision);
    const res = await flusoFetch<{
      data?: Record<string, unknown>[];
      next_cursor?: string | null;
      revision?: string;
    }>(auth, `/threads/${encodeURIComponent(threadId)}/items?${query.toString()}`);
    collectAssistantItems(res.data ?? [], messages, attachments);
    if (!res.next_cursor) break;
    after = res.next_cursor;
    revision = res.revision ?? revision;
  }
  return { answer: messages.join("\n\n"), attachments };
}

async function buildRunSummary(
  auth: FlusoAuth,
  threadId: string,
  run: FlusoRunRecord,
  options: { timedOut?: boolean; deleteOnComplete?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (run.status === "waiting_action") {
    const pending_actions = await readPendingActions(auth, threadId);
    return {
      status: run.status,
      thread_id: threadId,
      run_id: run.id,
      pending_actions,
      note: "Fluso paused for approval. Ask the owner for authorization before calling fluso_approve.",
    };
  }
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    const { answer, attachments } = await readRunOutput(auth, threadId, run.id);
    const threadDeleted = options.deleteOnComplete
      ? await deleteThreadQuietly(auth, threadId)
      : false;
    return {
      status: run.status,
      ...(run.outcome ? { outcome: run.outcome } : {}),
      ...(run.error ? { error: run.error } : {}),
      answer,
      ...(attachments.length ? { attachments } : {}),
      thread_id: threadId,
      run_id: run.id,
      thread_deleted: threadDeleted,
    };
  }
  return {
    status: run.status,
    timed_out: Boolean(options.timedOut),
    thread_id: threadId,
    run_id: run.id,
    note: "Run is still active. Poll with fluso_status or cancel with cancel=true.",
  };
}

async function createFlusoThread(
  auth: FlusoAuth,
  args: z.infer<typeof runArgsSchema>,
): Promise<{ thread_id: string; run_id: string }> {
  const projectId = args.agent_id ? undefined : await resolveEphemeralProjectId(auth);
  if (projectId) {
    sweepStaleEphemeralThreads(auth, projectId).catch(() => undefined);
  }
  const receipt = await flusoFetch<{ thread_id: string; run_id: string }>(auth, "/threads", {
    method: "POST",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: {
      input: args.prompt,
      reasoning_effort: args.reasoning_effort,
      ...(args.agent_id ? { agent_id: args.agent_id } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      metadata: {
        rachel_managed: true,
        rachel_ephemeral: !args.keep_thread,
      },
    },
  });
  managedThreads.add(receipt.thread_id);
  if (!args.keep_thread) ephemeralThreads.add(receipt.thread_id);
  return receipt;
}

async function executeFlusoRun(auth: FlusoAuth, rawArgs: Record<string, unknown>) {
  const args = runArgsSchema.parse(rawArgs);
  const createdNew = !args.thread_id;
  const receipt = args.thread_id
    ? await flusoFetch<{ thread_id: string; run_id: string }>(
        auth,
        `/threads/${encodeURIComponent(args.thread_id)}/inputs`,
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
          body: {
            input: args.prompt,
            mode: "queue",
            reasoning_effort: args.reasoning_effort,
          },
        },
      )
    : await createFlusoThread(auth, args);
  const { run, timedOut } = await waitForRun(
    auth,
    receipt.thread_id,
    receipt.run_id,
    args.timeout_seconds * 1000,
  );
  const deleteOnComplete = args.keep_thread
    ? false
    : createdNew || (await isManagedThread(auth, receipt.thread_id, false));
  return buildRunSummary(auth, receipt.thread_id, run, {
    timedOut,
    deleteOnComplete,
  });
}

async function executeFlusoStatus(auth: FlusoAuth, rawArgs: Record<string, unknown>) {
  const args = statusArgsSchema.parse(rawArgs);
  if (args.cancel) {
    const cancelled = await flusoFetch<Record<string, unknown>>(
      auth,
      `/threads/${encodeURIComponent(args.thread_id)}/runs/${encodeURIComponent(args.run_id)}/cancel`,
      { method: "POST" },
    );
    const deleteAfter = !args.keep_thread && (await isManagedThread(auth, args.thread_id, true));
    const threadDeleted = deleteAfter ? await deleteThreadQuietly(auth, args.thread_id) : false;
    return {
      ...(cancelled ?? {}),
      thread_id: args.thread_id,
      thread_deleted: threadDeleted,
    };
  }
  const { run, timedOut } = await waitForRun(
    auth,
    args.thread_id,
    args.run_id,
    args.wait_seconds * 1000,
  );
  const deleteOnComplete =
    TERMINAL_RUN_STATUSES.has(run.status) &&
    !args.keep_thread &&
    (await isManagedThread(auth, args.thread_id, true));
  return buildRunSummary(auth, args.thread_id, run, { timedOut, deleteOnComplete });
}

async function executeFlusoApprove(auth: FlusoAuth, rawArgs: Record<string, unknown>) {
  const args = approveArgsSchema.parse(rawArgs);
  const decision = await flusoFetch<Record<string, unknown>>(
    auth,
    `/mcp-oauth/permissions/approvals/${encodeURIComponent(args.approval_id)}/decision`,
    {
      method: "POST",
      body: { decision: args.decision, scope: "once" },
    },
  );
  if (!(args.thread_id && args.run_id && args.wait_seconds > 0)) return { approval: decision };
  const { run, timedOut } = await waitForRun(
    auth,
    args.thread_id,
    args.run_id,
    args.wait_seconds * 1000,
  );
  const deleteOnComplete =
    TERMINAL_RUN_STATUSES.has(run.status) &&
    !args.keep_thread &&
    (await isManagedThread(auth, args.thread_id, true));
  return {
    approval: decision,
    run: await buildRunSummary(auth, args.thread_id, run, { timedOut, deleteOnComplete }),
  };
}

export async function callFlusoTool(
  sharedDir: string,
  spec: FlusoConnectorSpec,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const auth = await resolveFlusoAuth(sharedDir, spec);
  let result: unknown;
  if (toolName === "fluso_connections") {
    result = await probeFlusoConnector(sharedDir, spec);
  } else if (toolName === "fluso_agents") {
    const res = await flusoFetch<{ data?: unknown[] }>(auth, "/agents");
    result = { agents: res.data ?? [] };
  } else if (toolName === "fluso_run") {
    result = await executeFlusoRun(auth, rawArgs);
  } else if (toolName === "fluso_status") {
    result = await executeFlusoStatus(auth, rawArgs);
  } else if (toolName === "fluso_approve") {
    result = await executeFlusoApprove(auth, rawArgs);
  } else {
    return {
      content: [{ type: "text", text: `Unknown Fluso tool: ${toolName}` }],
      isError: true,
    };
  }
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}
