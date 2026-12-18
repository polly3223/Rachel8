import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AntigravityQuotaSnapshot } from "../ai/antigravity-quota.ts";
import { saveFlusoCredentials, upsertConnector } from "../lib/mcp-store.ts";
import { setReasoningEffort } from "../lib/reasoning-effort.ts";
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
  const reader = res.body.getReader();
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
  while (handles.length) handles.pop()?.close();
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

describe("getHubSnapshot Antigravity quota gating & fingerprint stability", () => {
  test("includes quota only for antigravity and ignores volatile fetchedAt in fingerprint", async () => {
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

    const codexSnap = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      provider: "codex",
      model: "gpt-6.2-astra",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota,
    });
    expect(quotaCalls).toBe(0);
    expect(codexSnap.snapshot.status.antigravityQuota).toBeNull();

    const agyOne = await getHubSnapshot({
      todosPath,
      sharedDir: dir,
      store,
      ownerId: OWNER_ID,
      provider: "antigravity",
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
      provider: "antigravity",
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
      provider: "antigravity",
      model: "gemini-4-neon",
      readVoiceQuota: () => Promise.resolve(null),
      readAntigravityQuota,
    });
    expect(agyChanged.fingerprint).not.toBe(agyOne.fingerprint);
  });
});

describe("createMiniAppServer", () => {
  test("serves English assets, enforces auth, redacts secrets, and pushes live SSE updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-miniapp-test-"));
    cleanupPaths.push(dir);
    const todosPath = join(dir, "todos.md");
    await writeFile(todosPath, "Last updated: 2026-12-02\n\n## Ops\n- [ ] Initial item\n", "utf8");

    await setReasoningEffort(dir, "xhigh", "antigravity");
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
      provider: "antigravity",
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

    const [htmlRes, cssRes, jsRes] = await Promise.all([
      fetch(`${base}/`),
      fetch(`${base}/styles.css`),
      fetch(`${base}/app.js`),
    ]);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain('<html lang="en">');
    expect(htmlText).toContain("user-scalable=no");
    expect(htmlText).toContain("maximum-scale=1");
    expect(htmlText).toContain("engine-card");
    expect(htmlText).toContain("engine-quota");
    expect(htmlText).toContain("voice-card");
    expect(htmlText).toContain("voice-quota");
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
    expect(jsText).toContain("gesturestart");
    expect(jsText).toContain("live-exit-done");
    expect(jsText).toContain("pageshow");
    expect(jsText).toContain("liveKey");
    expect(jsText).toContain("todo-sublist");
    expect(jsText).toContain("engine-quota");
    expect(jsText).toContain("voice-quota-list");
    expect(jsText).toContain("rachel-canvas-height");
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
    expect(snapshot.todos.openCount).toBe(1);
    expect(snapshot.canvas).toBeNull();
    expect(snapshot.status.effort).toBe("xhigh");
    expect(snapshot.status.provider).toBe("antigravity");
    expect(snapshot.status.antigravityQuota?.groups[0]?.name).toBe("Gemini Models");
    expect(snapshot.status.antigravityQuota?.groups[0]?.buckets[1]?.remainingPercent).toBe(84.9);
    expect(snapshot.status.voice.provider).toBe("elevenlabs");
    expect(snapshot.status.voice.model).toBe("eleven_v4_turbo");
    expect(snapshot.status.voice.quota?.used).toBe(42_000);
    expect(snapshot.status.voice.quota?.remaining).toBe(158_000);
    expect(snapshot.status.tasks.map((task) => task.name)).toEqual(["morning-check"]);
    expect(snapshot.status.workers.map((worker) => worker.name)).toEqual(["live-worker"]);
    const flusoConnector = snapshot.status.connectors.find((item) => item.name === "fluso");
    expect(flusoConnector?.state).toBe("connected");
    expect(flusoConnector?.detail).toBe("Active token");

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
    expect(thirdEvent.status.voice.quota?.used).toBe(55_000);
    expect(thirdEvent.status.voice.quota?.remaining).toBe(145_000);

    mockAgy5hRemaining = 61.2;
    const fourthEvent = await sseClient.nextEvent();
    expect(fourthEvent.status.antigravityQuota?.groups[0]?.buckets[1]?.remainingPercent).toBe(61.2);

    await sseClient.close();
  });

  test("watches rachel.db/settings/canvas via fs.watch and broadcasts multi-client changes without losing updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-miniapp-live-"));
    cleanupPaths.push(dir);
    const memDir = join(dir, "rachel-memory");
    const todosPath = join(memDir, "context", "todos.md");
    await mkdir(join(memDir, "context"), { recursive: true });
    await writeFile(todosPath, "Last updated: 2026-12-04\n\n## Ops\n- [ ] Base\n", "utf8");
    await setReasoningEffort(dir, "xhigh", "antigravity");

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
      provider: "antigravity",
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
    await setReasoningEffort(dir, "high", "antigravity");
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
