import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AntigravityQuotaSnapshot } from "../ai/antigravity-quota.ts";
import { saveFlusoCredentials, upsertConnector } from "../lib/mcp-store.ts";
import {
  getReasoningEffort,
  getVoiceReplies,
  setReasoningEffort,
  setVoiceReplies,
} from "../lib/reasoning-effort.ts";
import { WorkStore } from "../lib/work-store.ts";
import { manageWorker } from "../lib/workers.ts";
import { verifyTelegramInitData } from "./auth.ts";
import {
  extractCanvasTitle,
  getHubSnapshot,
  MAX_CANVAS_BYTES,
  parseTodosMarkdown,
  readCanvas,
} from "./data.ts";
import { createMiniAppServer, type MiniAppServerHandle } from "./server.ts";
import type { CanvasPayload, HubSnapshot } from "./types.ts";

const TEST_BOT_TOKEN = "123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQrr";
const OWNER_ID = 424242;
const LINE_SPLIT_RE = /\r?\n/;

function parseHubSseBlock(block: string): HubSnapshot | null {
  const dataLine = block.split(LINE_SPLIT_RE).find((line) => line.startsWith("data:"));
  return dataLine ? (JSON.parse(dataLine.slice(5).trim()) as HubSnapshot) : null;
}

function createSseClient(res: Response, abort: AbortController) {
  if (!res.body) throw new Error("Missing SSE response body");
  const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let buffer = "";

  async function nextEvent(timeoutMs = 3_000): Promise<HubSnapshot> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = buffer.indexOf("\n\n");
      if (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const parsed = parseHubSseBlock(block);
        if (parsed) return parsed;
        continue;
      }
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(deadline - Date.now()).then(() => {
          throw new Error("Timed out waiting for SSE event");
        }),
      ]);
      if (chunk.done) throw new Error("SSE stream closed unexpectedly");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    throw new Error("Timed out waiting for SSE event");
  }

  return {
    nextEvent,
    close: async () => {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
}

function signInitData(
  userId: number | string,
  botToken = TEST_BOT_TOKEN,
  authDate = Math.floor(Date.now() / 1000),
): string {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: "AAHTestQuery",
    user: JSON.stringify({ id: userId, first_name: "Owner" }),
  });
  const pairs = [...params.entries()].map(([key, value]) => `${key}=${value}`).sort();
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secretKey).update(pairs.join("\n")).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

const cleanupPaths: string[] = [];
const handles: MiniAppServerHandle[] = [];
const stores: WorkStore[] = [];

afterEach(async () => {
  while (handles.length) await handles.pop()?.close();
  while (stores.length) stores.pop()?.db.close();
  while (cleanupPaths.length) {
    const dir = cleanupPaths.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("verifyTelegramInitData", () => {
  test("accepts valid owner initData and rejects invalid variants", () => {
    const now = Math.floor(Date.now() / 1000);
    const valid = signInitData(OWNER_ID, TEST_BOT_TOKEN, now);
    expect(verifyTelegramInitData(valid, TEST_BOT_TOKEN, OWNER_ID, now).ok).toBe(true);

    expect(verifyTelegramInitData("", TEST_BOT_TOKEN, OWNER_ID, now).ok).toBe(false);

    const wrongUser = signInitData(999999, TEST_BOT_TOKEN, now);
    expect(verifyTelegramInitData(wrongUser, TEST_BOT_TOKEN, OWNER_ID, now)).toEqual({
      ok: false,
      reason: "Forbidden user",
    });

    const tampered = valid.replace("Owner", "Evil");
    expect(verifyTelegramInitData(tampered, TEST_BOT_TOKEN, OWNER_ID, now)).toEqual({
      ok: false,
      reason: "Signature mismatch",
    });

    const expired = signInitData(OWNER_ID, TEST_BOT_TOKEN, now - 90_000);
    expect(verifyTelegramInitData(expired, TEST_BOT_TOKEN, OWNER_ID, now)).toEqual({
      ok: false,
      reason: "Session expired",
    });
  });
});

describe("parseTodosMarkdown", () => {
  test("extracts categories, open counts, and caps recent done at 15", () => {
    const doneLines = Array.from({ length: 18 }, (_, i) => `- [x] Done item ${i + 1}`).join("\n");
    const md = [
      "# To-Do",
      "Last updated: 2026-12-02",
      "",
      "## Work",
      "- [ ] **Deploy (`worker-api`):** check status",
      "- [ ] Ship hub",
      "",
      "## Personal",
      "",
      "## Done",
      doneLines,
    ].join("\n");

    const parsed = parseTodosMarkdown(md);
    expect(parsed.lastUpdated).toBe("2026-12-02");
    expect(parsed.openCount).toBe(2);
    expect(parsed.sections).toEqual([
      {
        title: "Work",
        items: ["**Deploy (`worker-api`):** check status", "Ship hub"],
      },
    ]);
    expect(parsed.recentDone).toHaveLength(15);
    expect(parsed.recentDone[0]).toBe("Done item 1");
  });

  test("attaches indented open sub-bullets to parent todo and ignores completed sub-bullets", () => {
    const md = [
      "Last updated: 2026-12-10",
      "",
      "## Projects",
      "- [ ] **Acme Portal:**",
      "  - PR ready `#1280`",
      "  - [ ] Verify Docs and Sheets integration",
      "  - [x] Already finished (must exclude)",
      "- [ ] Single flat todo",
      "",
      "  - Stray indented line after blank line must not attach",
    ].join("\n");

    const parsed = parseTodosMarkdown(md);
    expect(parsed.openCount).toBe(2);
    expect(parsed.sections).toEqual([
      {
        title: "Projects",
        items: [
          "**Acme Portal:**\n- PR ready `#1280`\n- Verify Docs and Sheets integration",
          "Single flat todo",
        ],
      },
    ]);
  });
});

describe("extractCanvasTitle & readCanvas", () => {
  test("extracts title from current.json, <title>, <h1>, or falls back to Canvas", async () => {
    expect(extractCanvasTitle("<html><head><title>System &amp; Memory</title></head></html>")).toBe(
      "System & Memory",
    );
    expect(extractCanvasTitle("<section><h1><span>Live</span> Diagram</h1></section>")).toBe(
      "Live Diagram",
    );
    expect(extractCanvasTitle("<div>No title element</div>")).toBe("Canvas");

    const dir = await mkdtemp(join(tmpdir(), "rachel-canvas-test-"));
    cleanupPaths.push(dir);
    expect(await readCanvas(dir)).toEqual({ canvas: null, html: null });

    const canvasDir = join(dir, "rachel-memory", "canvas");
    await mkdir(canvasDir, { recursive: true });
    await writeFile(
      join(canvasDir, "current.html"),
      "<!doctype html><html><head><title>Fallback Title</title></head><body><h1>Heading</h1></body></html>",
      "utf8",
    );

    const first = await readCanvas(dir);
    expect(first.canvas?.title).toBe("Fallback Title");
    expect(first.canvas?.subtitle).toBe("");
    expect(first.canvas?.revision).toHaveLength(16);

    await writeFile(
      join(canvasDir, "current.json"),
      JSON.stringify({ title: "Custom Board", subtitle: "Interactive notes" }),
      "utf8",
    );
    const second = await readCanvas(dir);
    expect(second.canvas?.title).toBe("Custom Board");
    expect(second.canvas?.subtitle).toBe("Interactive notes");
    expect(second.canvas?.revision).not.toBe(first.canvas?.revision);

    // Oversized file guard (> 512 KB) returns null safely
    await writeFile(join(canvasDir, "current.html"), "x".repeat(MAX_CANVAS_BYTES + 128), "utf8");
    expect(await readCanvas(dir)).toEqual({ canvas: null, html: null });
  });
});

describe("getHubSnapshot Antigravity quota & fingerprint stability", () => {
  test("includes Antigravity quota and ignores volatile fetchedAt in fingerprint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-snapshot-quota-"));
    cleanupPaths.push(dir);
    const todosPath = join(dir, "todos.md");
    const store = new WorkStore(":memory:");
    stores.push(store);

    let quotaCalls = 0;
    let fetchedAt = 1_000;
    let remainingPercent = 84.9;
    const readAntigravityQuota = (): Promise<AntigravityQuotaSnapshot | null> => {
      quotaCalls += 1;
      return Promise.resolve({
        fetchedAt,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingPercent,
                resetAt: 1_797_611_283_000,
              },
            ],
          },
        ],
      });
    };

    const agyOne = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      model: "gemini-4-neon",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota,
    });
    expect(quotaCalls).toBe(1);
    expect(agyOne.snapshot.status.antigravityQuota?.groups[0]?.buckets[0]?.remainingPercent).toBe(
      84.9,
    );

    fetchedAt = 99_999;
    const agySameBuckets = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      model: "gemini-4-neon",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota,
    });
    expect(agySameBuckets.fingerprint).toBe(agyOne.fingerprint);

    remainingPercent = 72.5;
    const agyChanged = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      model: "gemini-4-neon",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota,
    });
    expect(agyChanged.fingerprint).not.toBe(agyOne.fingerprint);

    await setVoiceReplies(dir, true);
    const voiceOn = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      model: "gemini-4-neon",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota,
    });
    expect(voiceOn.snapshot.status.voiceReplies).toBe(true);
    expect(voiceOn.fingerprint).not.toBe(agyChanged.fingerprint);
  });

  test("deduplicates active workers against their runs in unified Running Now alongside chat and scheduled runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-snapshot-running-"));
    cleanupPaths.push(dir);
    const todosPath = join(dir, "todos.md");
    const store = new WorkStore(":memory:");
    stores.push(store);

    // 1. Active direct chat run
    const chief = store.enqueue("telegram", String(OWNER_ID), { messages: [] });
    store.claim("telegram");
    store.progress(chief.id, "Answering owner");

    // 2. Finished worker (must NOT appear in running); finish its queued review turn too
    manageWorker(store, chief.id, {
      action: "start",
      name: "finished-worker",
      prompt: "Already done",
      maxTurns: 3,
    });
    const finishedRun = store.claim("task");
    if (!finishedRun) throw new Error("Expected finished worker run");
    store.finish(finishedRun.id, "succeeded", { text: "Done" });
    const queuedReview = store.db
      .query("SELECT id FROM runs WHERE kind='telegram' AND state='queued' LIMIT 1")
      .get() as { id: number } | null;
    if (queuedReview) store.finish(queuedReview.id, "succeeded", { text: "Reviewed" });

    // 3. Single-turn running worker (must appear ONCE with readable name, turns 1/6, startedAt)
    const landingWorkerHandle = manageWorker(store, chief.id, {
      action: "start",
      name: "rchl-landing-20261221",
      prompt: "Build landing page",
      maxTurns: 6,
    }) as { id: number };
    const landingRun = store.claim("task");
    if (!landingRun) throw new Error("Expected active landing worker run");
    store.progress(landingRun.id, "Building landing page");

    // 4. Running worker WITH an additional pending follow-up run (must STILL appear ONCE)
    const steeredWorkerHandle = manageWorker(store, chief.id, {
      action: "start",
      name: "followup-worker",
      prompt: "Run checks",
      maxTurns: 4,
    }) as { id: number };
    const steeredRun = store.claim("task");
    if (!steeredRun) throw new Error("Expected active steered worker run");
    store.progress(steeredRun.id, "Running checks");
    manageWorker(store, chief.id, {
      action: "message",
      id: steeredWorkerHandle.id,
      requestId: "followup-1",
      message: "Also polish mobile spacing",
    });

    // 5. Running scheduled task (non-worker task run, must appear ONCE with task name)
    const scheduledTask = store.add(
      "morning-digest",
      "agent",
      { prompt: "Summarize updates", context: "digest" },
      { delayMs: 1 },
    );
    store.due(Date.now() + 10_000);
    const claimedScheduled = store.db
      .query("SELECT id FROM runs WHERE task_id = ? AND state = 'queued' LIMIT 1")
      .get(scheduledTask.id) as { id: number } | null;
    if (!claimedScheduled) throw new Error("Expected due scheduled task run");
    store.db.run(
      "UPDATE runs SET state='running', started_at=?, activity='Checking inbox' WHERE id=?",
      [Date.now(), claimedScheduled.id],
    );

    const { snapshot } = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      model: "gemini-4-neon",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota: () => Promise.resolve(null),
    });

    // Exactly 4 deduplicated running items: scheduled task + 1-turn worker + chat + multi-run worker
    expect(snapshot.status.running).toHaveLength(4);
    expect(snapshot.status.running.map((item) => item.label)).toEqual([
      "morning-digest",
      "rchl-landing-20261221",
      `Chat #${chief.id}`,
      "followup-worker",
    ]);

    const landingWorker = snapshot.status.running.find(
      (item) => item.label === "rchl-landing-20261221",
    );
    expect(landingWorker).toMatchObject({
      id: `worker:${landingWorkerHandle.id}`,
      kind: "worker",
      runId: landingRun.id,
      workerId: landingWorkerHandle.id,
      state: "running",
      activity: "Building landing page",
      turns: 1,
      maxTurns: 6,
      stopped: false,
    });
    expect(landingWorker?.startedAt).not.toBeNull();

    const steeredWorker = snapshot.status.running.find((item) => item.label === "followup-worker");
    expect(steeredWorker).toMatchObject({
      id: `worker:${steeredWorkerHandle.id}`,
      kind: "worker",
      workerId: steeredWorkerHandle.id,
      turns: 2,
      maxTurns: 4,
      stopped: false,
    });

    const chatItem = snapshot.status.running.find((item) => item.kind === "chat");
    expect(chatItem).toMatchObject({
      id: `run:${chief.id}`,
      label: `Chat #${chief.id}`,
      state: "running",
      activity: "Answering owner",
      workerId: null,
    });
    expect(chatItem?.startedAt).not.toBeNull();

    const taskItem = snapshot.status.running.find((item) => item.kind === "task");
    expect(taskItem).toMatchObject({
      id: `run:${claimedScheduled.id}`,
      label: "morning-digest",
      state: "running",
      activity: "Checking inbox",
      workerId: null,
    });

    // Verify zero duplicate worker entries or raw "Worker #" duplicates leak into running
    expect(
      snapshot.status.running.filter((item) => item.workerId === landingWorkerHandle.id),
    ).toHaveLength(1);
    expect(
      snapshot.status.running.filter((item) => item.workerId === steeredWorkerHandle.id),
    ).toHaveLength(1);
    expect(snapshot.status.running.some((item) => item.label.startsWith("Worker #"))).toBe(false);
    expect(snapshot.status.running.some((item) => item.label === "finished-worker")).toBe(false);
  });
});

describe("createMiniAppServer", () => {
  test("serves English assets, enforces auth, redacts secrets, and pushes live SSE updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-miniapp-test-"));
    cleanupPaths.push(dir);
    const todosPath = join(dir, "todos.md");
    await writeFile(todosPath, "Last updated: 2026-12-02\n\n## Ops\n- [ ] Initial item\n", "utf8");

    await setReasoningEffort(dir, "xhigh");
    const secretToken = "fluso_super_secret_token_value_12345";
    await saveFlusoCredentials(dir, { baseUrl: "https://api.fluso.ai/v1", token: secretToken });
    await upsertConnector(dir, "fluso", {
      type: "fluso",
      baseUrl: "https://api.fluso.ai/v1",
      enabled: true,
    });

    const store = new WorkStore(":memory:");
    stores.push(store);
    store.add(
      "morning-check",
      "reminder",
      { message: "Ping" },
      { cron: "0 8 * * *", timezone: "Europe/Rome" },
    );
    const chief = store.enqueue("telegram", String(OWNER_ID), { messages: [] });
    store.claim("telegram");
    manageWorker(store, chief.id, {
      action: "start",
      name: "done-worker",
      prompt: "Finished task",
      maxTurns: 2,
    });
    const doneRun = store.claim("task");
    if (!doneRun) throw new Error("Expected claimed worker run");
    store.finish(doneRun.id, "succeeded", { text: "All done" });
    manageWorker(store, chief.id, {
      action: "start",
      name: "live-worker",
      prompt: "Active task",
      maxTurns: 2,
    });
    store.claim("task");

    let mockVoiceUsed = 42_000;
    let mockAgy5hRemaining = 84.9;
    const server = await createMiniAppServer({
      port: 0,
      botToken: TEST_BOT_TOKEN,
      ownerId: OWNER_ID,
      todosPath,
      sharedDir: dir,
      store,
      model: "gemini-4-neon",
      pollIntervalMs: 150,
      heartbeatIntervalMs: 5_000,
      readVoiceQuota: () =>
        Promise.resolve({
          tier: "creator",
          status: "active",
          used: mockVoiceUsed,
          limit: 200_000,
          remaining: 200_000 - mockVoiceUsed,
          percentUsed: Math.round((mockVoiceUsed / 200_000) * 1000) / 10,
          nextResetAt: 1_798_624_858_000,
          canExtend: false,
          fetchedAt: Date.now(),
        }),
      readAntigravityQuota: () =>
        Promise.resolve({
          fetchedAt: Date.now(),
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remainingPercent: 22.1,
                  resetAt: Date.parse("2026-12-19T22:28:04Z"),
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remainingPercent: mockAgy5hRemaining,
                  resetAt: Date.parse("2026-12-18T16:28:03Z"),
                },
              ],
            },
          ],
        }),
    });
    handles.push(server);

    const base = `http://127.0.0.1:${server.port}`;

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const [htmlRes, cssRes, jsRes, geistRes, geistMonoRes, logoRes, faviconRes, appleTouchIconRes] =
      await Promise.all([
        fetch(`${base}/`),
        fetch(`${base}/styles.css`),
        fetch(`${base}/app.js`),
        fetch(`${base}/fonts/geist-latin.woff2`),
        fetch(`${base}/fonts/geist-mono-latin.woff2`),
        fetch(`${base}/logo.svg`),
        fetch(`${base}/favicon.svg`),
        fetch(`${base}/apple-touch-icon.png`),
      ]);
    expect(htmlRes.status).toBe(200);
    const cspHeader = htmlRes.headers.get("content-security-policy") ?? "";
    expect(cspHeader).toContain("default-src 'self'");
    expect(cspHeader).toContain("font-src 'self' data:");
    expect(cspHeader).toContain("img-src 'self' data:");

    expect(geistRes.status).toBe(200);
    expect(geistRes.headers.get("content-type")).toBe("font/woff2");
    expect(geistRes.headers.get("cache-control")).toContain("immutable");
    expect((await geistRes.arrayBuffer()).byteLength).toBeGreaterThan(10_000);

    expect(geistMonoRes.status).toBe(200);
    expect(geistMonoRes.headers.get("content-type")).toBe("font/woff2");
    expect(geistMonoRes.headers.get("cache-control")).toContain("immutable");
    expect((await geistMonoRes.arrayBuffer()).byteLength).toBeGreaterThan(10_000);

    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get("content-type")).toContain("image/svg+xml");
    expect(logoRes.headers.get("cache-control")).toContain("immutable");
    expect(await logoRes.text()).toContain("<svg");

    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get("content-type")).toContain("image/svg+xml");
    expect(faviconRes.headers.get("cache-control")).toContain("immutable");
    expect(await faviconRes.text()).toContain("<svg");

    expect(appleTouchIconRes.status).toBe(200);
    expect(appleTouchIconRes.headers.get("content-type")).toBe("image/png");
    expect(appleTouchIconRes.headers.get("cache-control")).toContain("immutable");
    const pngBytes = new Uint8Array(await appleTouchIconRes.arrayBuffer());
    expect(pngBytes[0]).toBe(0x89);
    expect(pngBytes[1]).toBe(0x50);

    const htmlText = await htmlRes.text();
    expect(htmlText).toContain('<html lang="en">');
    expect(htmlText).toContain('href="/favicon.svg"');
    expect(htmlText).toContain('href="/apple-touch-icon.png"');
    expect(htmlText).toContain('src="/logo.svg"');
    expect(htmlText).toContain('href="/fonts/geist-latin.woff2"');
    expect(htmlText).toContain('href="/fonts/geist-mono-latin.woff2"');
    expect(htmlText).toContain("user-scalable=no");
    expect(htmlText).toContain("maximum-scale=1");
    expect(htmlText).toContain("engine-card");
    expect(htmlText).toContain("engine-quota");
    expect(htmlText).toContain("voice-card");
    expect(htmlText).toContain("voice-quota");
    expect(htmlText).toContain("voice-replies-switch");
    expect(htmlText).toContain('role="switch"');
    expect(htmlText).toContain("Running Now");
    expect(htmlText).toContain("running-list");
    expect(htmlText).not.toContain("active-list");
    expect(htmlText).not.toContain("workers-list");
    expect(htmlText).not.toContain("antigravity-card");
    expect(htmlText).not.toContain("effort-pill");
    expect(htmlText).not.toContain("voice-pill");
    expect(htmlText).not.toContain("canvas-bar");
    expect(htmlText).not.toContain("canvas-reload");
    expect(htmlText).toContain("tab-canvas");
    expect(htmlText.indexOf('id="tab-todos"')).toBeLessThan(htmlText.indexOf('id="tab-canvas"'));
    expect(htmlText.indexOf('id="tab-canvas"')).toBeLessThan(htmlText.indexOf('id="tab-status"'));
    expect(htmlText).toContain('sandbox="allow-scripts"');
    expect(htmlText).not.toContain("allow-same-origin");
    expect(cssRes.status).toBe(200);
    const cssText = await cssRes.text();
    expect(cssText).toContain("touch-action: pan-y");
    expect(cssText).toContain("interpolate-size: allow-keywords");
    expect(cssText).toContain("#panel-todos .todo-text");
    expect(cssText).toContain("user-select: text");
    expect(cssText).toContain(".twin-grid");
    expect(cssText).toContain(".quota-bar.ok");
    expect(cssText).toContain(".canvas-frame");
    expect(cssText).toContain("flex: 1 0 auto");
    expect(cssText).toContain("scrollbar-gutter: stable");
    expect(jsRes.status).toBe(200);
    const jsText = await jsRes.text();
    expect(jsText).toContain("/api/events");
    expect(jsText).toContain("/api/canvas");
    expect(jsText).toContain("/api/voice-replies");
    expect(jsText).toContain("gesturestart");
    expect(jsText).toContain("live-exit-done");
    expect(jsText).toContain("pageshow");
    expect(jsText).toContain("liveKey");
    expect(jsText).toContain("todo-sublist");
    expect(jsText).toContain("engine-quota");
    expect(jsText).toContain("voice-quota-list");
    expect(jsText).toContain("rachel-canvas-height");
    expect(jsText).toContain("rachel-canvas-open-link");
    expect(jsText).toContain("disableVerticalSwipes");
    expect(jsText).toContain("openLink");
    expect(jsText).toContain("rachel-hub:seen-canvas-rev");

    expect((await fetch(`${base}/api/hub`)).status).toBe(401);
    expect((await fetch(`${base}/api/canvas`)).status).toBe(401);
    expect((await fetch(`${base}/api/events`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/hub`, {
          headers: { "X-Telegram-Init-Data": signInitData(999999) },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/api/canvas`, {
          headers: { "X-Telegram-Init-Data": signInitData(999999) },
        })
      ).status,
    ).toBe(401);

    const validHeader = { "X-Telegram-Init-Data": signInitData(OWNER_ID) };
    const hubRes = await fetch(`${base}/api/hub`, { headers: validHeader });
    expect(hubRes.status).toBe(200);
    const rawHubText = await hubRes.text();
    expect(rawHubText).not.toContain(secretToken);
    expect(rawHubText).not.toContain(TEST_BOT_TOKEN);

    const snapshot = JSON.parse(rawHubText) as HubSnapshot;
    const firstGroup = snapshot.status.antigravityQuota?.groups[0];
    expect(snapshot.todos.openCount).toBe(1);
    expect(snapshot.canvas).toBeNull();
    expect(snapshot.status.effort).toBe("xhigh");
    expect(snapshot.status.voiceReplies).toBe(false);
    expect(snapshot.status.provider).toBe("antigravity");
    expect(firstGroup?.name).toBe("Gemini Models");
    expect(firstGroup?.buckets[1]?.remainingPercent).toBe(84.9);
    expect(snapshot.status.voice.provider).toBe("elevenlabs");
    expect(snapshot.status.voice.model).toBe("eleven_v4_turbo");
    expect(snapshot.status.voice.quota).toMatchObject({ used: 42_000, remaining: 158_000 });
    expect(snapshot.status.tasks.map((task) => task.name)).toEqual(["morning-check"]);
    expect(snapshot.status.running.filter((item) => item.kind === "worker")).toHaveLength(1);
    expect(
      snapshot.status.running.filter((item) => item.kind === "worker").map((item) => item.label),
    ).toEqual(["live-worker"]);
    expect(snapshot.status.running.some((item) => item.label === `Chat #${chief.id}`)).toBe(true);
    expect(snapshot.status.running.some((item) => item.label.startsWith("Worker #"))).toBe(false);
    const flusoConnector = snapshot.status.connectors.find((item) => item.name === "fluso");
    expect(flusoConnector).toMatchObject({ state: "connected", detail: "Active token" });

    // Verify POST /api/voice-replies auth & validation guards
    expect(
      (
        await fetch(`${base}/api/voice-replies`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/api/voice-replies`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Init-Data": signInitData(999999),
          },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/api/voice-replies`, {
          method: "POST",
          headers: { ...validHeader, "Content-Type": "application/json" },
          body: "{not-json",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/api/voice-replies`, {
          method: "POST",
          headers: { ...validHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: "yes" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/api/voice-replies`, {
          method: "POST",
          headers: { ...validHeader, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);

    const emptyCanvasRes = await fetch(`${base}/api/canvas`, { headers: validHeader });
    expect(emptyCanvasRes.status).toBe(200);
    expect(emptyCanvasRes.headers.get("cache-control")).toBe("no-store");
    expect((await emptyCanvasRes.json()) as CanvasPayload).toEqual({ canvas: null, html: null });

    // Verify live SSE initial push + immediate file-change & quota pushes
    const abort = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, {
      headers: validHeader,
      signal: abort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const sseClient = createSseClient(sseRes, abort);
    const firstEvent = await sseClient.nextEvent();
    expect(firstEvent.todos.openCount).toBe(1);

    await writeFile(
      todosPath,
      "Last updated: 2026-12-02\n\n## Ops\n- [ ] Initial item\n- [ ] Live pushed item\n",
      "utf8",
    );

    const secondEvent = await sseClient.nextEvent();
    expect(secondEvent.todos.openCount).toBe(2);
    expect(secondEvent.todos.sections[0]?.items).toContain("Live pushed item");

    mockVoiceUsed = 55_000;
    const thirdEvent = await sseClient.nextEvent();
    expect(thirdEvent.status.voice.quota).toMatchObject({ used: 55_000, remaining: 145_000 });

    mockAgy5hRemaining = 61.2;
    const fourthEvent = await sseClient.nextEvent();
    expect(fourthEvent.status.antigravityQuota?.groups[0]?.buckets[1]?.remainingPercent).toBe(61.2);

    // Toggle voiceReplies ON via POST /api/voice-replies -> persists without clobbering effort & broadcasts via SSE
    const enableRes = await fetch(`${base}/api/voice-replies`, {
      method: "POST",
      headers: { ...validHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({ voiceReplies: true });
    const fifthEvent = await sseClient.nextEvent();
    expect(fifthEvent.status.voiceReplies).toBe(true);
    expect(fifthEvent.status.effort).toBe("xhigh");
    expect(await getVoiceReplies(dir)).toBe(true);
    expect(await getReasoningEffort(dir)).toBe("xhigh");

    // Toggle voiceReplies back OFF via POST /api/voice-replies
    const disableRes = await fetch(`${base}/api/voice-replies`, {
      method: "POST",
      headers: { ...validHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toEqual({ voiceReplies: false });
    const sixthEvent = await sseClient.nextEvent();
    expect(sixthEvent.status.voiceReplies).toBe(false);
    expect(await getVoiceReplies(dir)).toBe(false);

    await sseClient.close();
  });

  test("watches rachel.db/settings/canvas via fs.watch and broadcasts multi-client changes without losing updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-miniapp-live-"));
    cleanupPaths.push(dir);
    const memDir = join(dir, "rachel-memory");
    const todosPath = join(memDir, "context", "todos.md");
    await mkdir(join(memDir, "context"), { recursive: true });
    await writeFile(todosPath, "Last updated: 2026-12-04\n\n## Ops\n- [ ] Base\n", "utf8");
    await setReasoningEffort(dir, "xhigh");

    const dbPath = join(memDir, "rachel.db");
    const store = new WorkStore(dbPath);
    stores.push(store);
    // Second independent connection simulates external MCP rachel_tasks subprocess writes
    const externalStore = new WorkStore(dbPath);
    stores.push(externalStore);

    // Long poll interval (60s) proves fs.watch + multi-client broadcast drive updates immediately
    const server = await createMiniAppServer({
      port: 0,
      botToken: TEST_BOT_TOKEN,
      ownerId: OWNER_ID,
      todosPath,
      sharedDir: dir,
      store,
      model: "gemini-4-neon",
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota: () => Promise.resolve(null),
    });
    handles.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const validHeader = { "X-Telegram-Init-Data": signInitData(OWNER_ID) };

    const openClient = async () => {
      const abort = new AbortController();
      const res = await fetch(`${base}/api/events`, { headers: validHeader, signal: abort.signal });
      expect(res.status).toBe(200);
      return createSseClient(res, abort);
    };

    const clientA = await openClient();
    const initialA = await clientA.nextEvent();
    expect(initialA.status.tasks).toHaveLength(0);
    expect(initialA.status.effort).toBe("xhigh");
    expect(initialA.canvas).toBeNull();

    // 1. Add a scheduled task from external SQLite connection -> fs.watch pushes immediately
    externalStore.add(
      "weekly-feedback-logs",
      "agent",
      { prompt: "Curate logs", context: "feedback-logs" },
      { cron: "0 5 * * 5", timezone: "Europe/Rome" },
    );
    const afterTaskAdd = await clientA.nextEvent();
    expect(afterTaskAdd.status.tasks.map((t) => t.name)).toEqual(["weekly-feedback-logs"]);

    // 2. Effort change -> fs.watch on antigravity-settings.json pushes immediately
    await setReasoningEffort(dir, "high");
    const afterEffort = await clientA.nextEvent();
    expect(afterEffort.status.effort).toBe("high");

    // 3. Canvas lifecycle (create -> update -> delete) -> fs.watch on rachel-memory/canvas pushes immediately
    const canvasHtmlPath = join(memDir, "canvas", "current.html");
    await writeFile(
      canvasHtmlPath,
      "<!doctype html><html><head><title>First Canvas</title></head><body><h1>Hello</h1></body></html>",
      "utf8",
    );
    const afterCanvasCreate = await clientA.nextEvent();
    expect(afterCanvasCreate.canvas?.title).toBe("First Canvas");

    const canvasPayloadRes = await fetch(`${base}/api/canvas`, { headers: validHeader });
    expect(canvasPayloadRes.status).toBe(200);
    const canvasPayload = (await canvasPayloadRes.json()) as CanvasPayload;
    expect(canvasPayload.canvas?.title).toBe("First Canvas");
    expect(canvasPayload.html).toContain("<h1>Hello</h1>");

    await writeFile(
      canvasHtmlPath,
      "<!doctype html><html><head><title>Updated Canvas</title></head><body><h1>V2</h1></body></html>",
      "utf8",
    );
    const afterCanvasUpdate = await clientA.nextEvent();
    expect(afterCanvasUpdate.canvas?.title).toBe("Updated Canvas");
    expect(afterCanvasUpdate.canvas?.revision).not.toBe(afterCanvasCreate.canvas?.revision);

    await unlink(canvasHtmlPath);
    const afterCanvasDelete = await clientA.nextEvent();
    expect(afterCanvasDelete.canvas).toBeNull();

    // 4. Multi-client race test: cancel task and immediately connect Client B; BOTH A and B must see removal
    externalStore.cancelSchedule("weekly-feedback-logs");
    const clientB = await openClient();
    const [updateA, initialB] = await Promise.all([clientA.nextEvent(), clientB.nextEvent()]);
    expect(updateA.status.tasks).toHaveLength(0);
    expect(initialB.status.tasks).toHaveLength(0);

    await Promise.all([clientA.close(), clientB.close()]);
  });
});

const CSS_ATTR_RE = /\[[^\]]*\]/g;
const CSS_CLASS_RE = /\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g;
const CSS_ID_RE = /#([a-zA-Z_-][a-zA-Z0-9_-]*)/g;
const CSS_VAR_DEF_RE = /(--[a-zA-Z0-9_-]+)\s*:/g;
const CSS_VAR_USE_RE = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HTML_CLASS_ATTR_RE = /\bclass="([^"]+)"/g;
const HTML_ID_ATTR_RE = /\bid="([^"]+)"/g;
const CLASS_LIST_LITERAL_RE = /^[a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)*$/;
const CSS_VAR_LITERAL_RE = /^--[a-zA-Z0-9_-]+$/;
const WHITESPACE_RE = /\s+/;

interface CssDefinitions {
  classes: Set<string>;
  ids: Set<string>;
  customProperties: Set<string>;
  usedCustomProperties: Set<string>;
}

function advanceQuoted(text: string, start: number, allowNewline: boolean): number {
  const quote = text[start];
  let idx = start + 1;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === "\\") {
      idx += 2;
      continue;
    }
    if (ch === quote) return idx + 1;
    if (!allowNewline && ch === "\n") return idx;
    idx += 1;
  }
  return idx;
}

function stripCssCommentsAndStrings(css: string): string {
  let out = "";
  let idx = 0;
  while (idx < css.length) {
    const ch = css[idx];
    if (ch === "/" && css[idx + 1] === "*") {
      const end = css.indexOf("*/", idx + 2);
      idx = end === -1 ? css.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      idx = advanceQuoted(css, idx, true);
      out += '""';
      continue;
    }
    out += ch;
    idx += 1;
  }
  return out;
}

function findBlockEnd(text: string, openBraceIdx: number): number {
  let depth = 1;
  let idx = openBraceIdx + 1;
  while (idx < text.length && depth > 0) {
    const ch = text[idx];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    idx += 1;
  }
  return idx;
}

function parseCssRuleBlock(sanitizedCss: string, classes: Set<string>, ids: Set<string>): void {
  let idx = 0;
  let prelude = "";
  while (idx < sanitizedCss.length) {
    const ch = sanitizedCss[idx];
    if (ch === "{") {
      const trimmed = prelude.trim();
      prelude = "";
      const endIdx = findBlockEnd(sanitizedCss, idx);
      const inner = sanitizedCss.slice(idx + 1, endIdx - 1);
      idx = endIdx;
      if (trimmed.startsWith("@keyframes")) continue;
      if (trimmed.startsWith("@")) {
        parseCssRuleBlock(inner, classes, ids);
        continue;
      }
      const cleanSelector = trimmed.replace(CSS_ATTR_RE, "");
      for (const match of cleanSelector.matchAll(CSS_CLASS_RE)) {
        if (match[1]) classes.add(match[1]);
      }
      for (const match of cleanSelector.matchAll(CSS_ID_RE)) {
        if (match[1]) ids.add(match[1]);
      }
      if (inner.includes("{")) parseCssRuleBlock(inner, classes, ids);
      continue;
    }
    if (ch === ";") {
      prelude = "";
    } else {
      prelude += ch;
    }
    idx += 1;
  }
}

function collectCssDefinitions(css: string): CssDefinitions {
  const sanitized = stripCssCommentsAndStrings(css);
  const classes = new Set<string>();
  const ids = new Set<string>();
  const customProperties = new Set<string>();
  const usedCustomProperties = new Set<string>();

  for (const match of sanitized.matchAll(CSS_VAR_DEF_RE)) {
    if (match[1]) customProperties.add(match[1]);
  }
  for (const match of sanitized.matchAll(CSS_VAR_USE_RE)) {
    if (match[1]) usedCustomProperties.add(match[1]);
  }
  parseCssRuleBlock(sanitized, classes, ids);
  return { classes, ids, customProperties, usedCustomProperties };
}

function extractTsStringLiterals(source: string): string[] {
  const literals: string[] = [];
  let idx = 0;
  while (idx < source.length) {
    const ch = source[idx];
    const next = source[idx + 1];
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", idx + 2);
      idx = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", idx + 2);
      idx = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = advanceQuoted(source, idx, ch === "`");
      if (end > idx + 1 && source[end - 1] === ch) {
        literals.push(source.slice(idx + 1, end - 1));
      }
      idx = end;
      continue;
    }
    idx += 1;
  }
  return literals;
}

interface CssUsageSets {
  classes: Set<string>;
  ids: Set<string>;
  customProperties: Set<string>;
}

function addMatches(text: string, pattern: RegExp, target: Set<string>): void {
  for (const match of text.matchAll(pattern)) {
    if (match[1]) target.add(match[1]);
  }
}

function collectHtmlUsages(html: string, used: CssUsageSets): void {
  const cleanHtml = html.replace(HTML_COMMENT_RE, "");
  for (const match of cleanHtml.matchAll(HTML_CLASS_ATTR_RE)) {
    for (const token of (match[1] ?? "").trim().split(WHITESPACE_RE)) {
      if (token) used.classes.add(token);
    }
  }
  addMatches(cleanHtml, HTML_ID_ATTR_RE, used.ids);
  addMatches(cleanHtml, CSS_VAR_USE_RE, used.customProperties);
}

function collectTsUsages(tsSources: string[], used: CssUsageSets): void {
  for (const source of tsSources) {
    for (const literal of extractTsStringLiterals(source)) {
      if (CSS_VAR_LITERAL_RE.test(literal)) used.customProperties.add(literal);
      if (CLASS_LIST_LITERAL_RE.test(literal)) {
        for (const token of literal.split(WHITESPACE_RE)) used.classes.add(token);
      }
      addMatches(literal, CSS_VAR_USE_RE, used.customProperties);
      if (!(literal.includes("<") || literal.includes("{"))) {
        addMatches(literal, CSS_CLASS_RE, used.classes);
        addMatches(literal, CSS_ID_RE, used.ids);
      }
    }
  }
}

function collectUsagesFromSources(
  html: string,
  tsSources: string[],
  cssUsedVars: Set<string>,
): CssUsageSets {
  const used: CssUsageSets = {
    classes: new Set<string>(),
    ids: new Set<string>(),
    customProperties: new Set<string>(cssUsedVars),
  };
  collectHtmlUsages(html, used);
  collectTsUsages(tsSources, used);
  return used;
}

function findUnusedCssSymbols(
  css: string,
  html: string,
  tsSources: string[],
): { unusedClasses: string[]; unusedIds: string[]; unusedCustomProperties: string[] } {
  const defs = collectCssDefinitions(css);
  const used = collectUsagesFromSources(html, tsSources, defs.usedCustomProperties);
  return {
    unusedClasses: [...defs.classes].filter((name) => !used.classes.has(name)).sort(),
    unusedIds: [...defs.ids].filter((name) => !used.ids.has(name)).sort(),
    unusedCustomProperties: [...defs.customProperties]
      .filter((name) => !used.customProperties.has(name))
      .sort(),
  };
}

describe("unused CSS guard", () => {
  test("fails when unused classes, IDs, or custom properties exist while ignoring comments and hex values", () => {
    const sampleCss = [
      "/* .commented-out #ignored-id --ignored-var: 1; */",
      ":root { --used-var: #deadbe; --ghost-var: #123456; }",
      ".used-card { color: var(--used-var); transition: opacity 0.35s ease; }",
      ".ghost-class { opacity: 0.5; }",
      "#used-root > #ghost-id { display: block; }",
      "@keyframes spin { 0% { opacity: 0; } 100% { opacity: 1; } }",
    ].join("\n");
    const sampleHtml = '<div id="used-root" class="used-card"></div>';
    const sampleTs = ['// ".ghost-class" #ghost-id --ghost-var', 'const cls = "used-card";'];

    expect(findUnusedCssSymbols(sampleCss, sampleHtml, sampleTs)).toEqual({
      unusedClasses: ["ghost-class"],
      unusedIds: ["ghost-id"],
      unusedCustomProperties: ["--ghost-var"],
    });
  });

  test("every CSS class, ID, and custom property in src/miniapp/web/styles.css is actively used", async () => {
    const webDir = join(import.meta.dir, "web");
    const entries = await readdir(webDir);
    const tsFiles = entries.filter((name) => name.endsWith(".ts")).sort();
    expect(tsFiles.length).toBeGreaterThanOrEqual(6);

    const [css, html, ...tsSources] = await Promise.all([
      readFile(join(webDir, "styles.css"), "utf8"),
      readFile(join(webDir, "index.html"), "utf8"),
      ...tsFiles.map((file) => readFile(join(webDir, file), "utf8")),
    ]);

    const defs = collectCssDefinitions(css);
    expect(defs.classes.size).toBeGreaterThan(50);
    expect(defs.ids.size).toBeGreaterThanOrEqual(2);
    expect(defs.customProperties.size).toBeGreaterThan(30);

    const unused = findUnusedCssSymbols(css, html, tsSources);
    expect(unused).toEqual({
      unusedClasses: [],
      unusedIds: [],
      unusedCustomProperties: [],
    });
  });
});
