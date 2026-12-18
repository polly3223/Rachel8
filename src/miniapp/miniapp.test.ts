import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveFlusoCredentials, upsertConnector } from "../lib/mcp-store.ts";
import { setReasoningEffort } from "../lib/reasoning-effort.ts";
import { WorkStore } from "../lib/work-store.ts";
import { manageWorker } from "../lib/workers.ts";
import { verifyTelegramInitData } from "./auth.ts";
import { parseTodosMarkdown } from "./data.ts";
import { createMiniAppServer, type MiniAppServerHandle } from "./server.ts";
import type { HubSnapshot } from "./types.ts";

const TEST_BOT_TOKEN = "123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQrr";
const OWNER_ID = 424242;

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
      "- [ ] **Modal (`prem-finetuning`):** check status",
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
        items: ["**Modal (`prem-finetuning`):** check status", "Ship hub"],
      },
    ]);
    expect(parsed.recentDone).toHaveLength(15);
    expect(parsed.recentDone[0]).toBe("Done item 1");
  });

  test("attaches indented open sub-bullets to parent todo and ignores completed sub-bullets", () => {
    const md = [
      "Last updated: 2026-12-10",
      "",
      "## Customer",
      "- [ ] **Tagliabue & Partners:**",
      "  - PR pronta `#1280`",
      "  - [ ] Verificare Google Docs e Sheets",
      "  - [x] Gia completato (da escludere)",
      "- [ ] Single flat todo",
      "",
      "  - Stray indented line after blank line must not attach",
    ].join("\n");

    const parsed = parseTodosMarkdown(md);
    expect(parsed.openCount).toBe(2);
    expect(parsed.sections).toEqual([
      {
        title: "Customer",
        items: [
          "**Tagliabue & Partners:**\n- PR pronta `#1280`\n- Verificare Google Docs e Sheets",
          "Single flat todo",
        ],
      },
    ]);
  });
});

describe("createMiniAppServer", () => {
  test("serves assets, enforces auth, redacts secrets, and pushes live SSE updates", async () => {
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
    store.add("morning-check", "reminder", { message: "Ping" }, { cron: "0 8 * * *", timezone: "Europe/Rome" });
    const chief = store.enqueue("telegram", String(OWNER_ID), { messages: [] });
    store.claim("telegram");
    manageWorker(store, chief.id, { action: "start", name: "done-worker", prompt: "Finished task", maxTurns: 2 });
    const doneRun = store.claim("task")!;
    store.finish(doneRun.id, "succeeded", { text: "All done" });
    manageWorker(store, chief.id, { action: "start", name: "live-worker", prompt: "Active task", maxTurns: 2 });
    store.claim("task");

    let mockVoiceUsed = 42_000;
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
      readVoiceQuota: async () => ({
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
    expect(htmlText).toContain("user-scalable=no");
    expect(htmlText).toContain("maximum-scale=1");
    expect(htmlText).toContain("voice-progress");
    expect(cssRes.status).toBe(200);
    const cssText = await cssRes.text();
    expect(cssText).toContain("touch-action: pan-y");
    expect(cssText).toContain("interpolate-size: allow-keywords");
    expect(cssText).toContain("#panel-todos .todo-text");
    expect(cssText).toContain("user-select: text");
    expect(cssText).toContain(".quota-bar");
    expect(jsRes.status).toBe(200);
    const jsText = await jsRes.text();
    expect(jsText).toContain("/api/events");
    expect(jsText).toContain("gesturestart");
    expect(jsText).toContain("live-exit-done");
    expect(jsText).toContain("pageshow");
    expect(jsText).toContain("liveKey");
    expect(jsText).toContain("todo-sublist");
    expect(jsText).toContain("voice-progress");

    expect((await fetch(`${base}/api/hub`)).status).toBe(401);
    expect((await fetch(`${base}/api/events`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/hub`, {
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
    expect(snapshot.status.effort).toBe("xhigh");
    expect(snapshot.status.provider).toBe("antigravity");
    expect(snapshot.status.voice.provider).toBe("elevenlabs");
    expect(snapshot.status.voice.model).toBe("eleven_v4_turbo");
    expect(snapshot.status.voice.quota?.used).toBe(42_000);
    expect(snapshot.status.voice.quota?.remaining).toBe(158_000);
    expect(snapshot.status.tasks.map((task) => task.name)).toEqual(["morning-check"]);
    expect(snapshot.status.workers.map((worker) => worker.name)).toEqual(["live-worker"]);
    expect(snapshot.status.connectors.find((item) => item.name === "fluso")?.state).toBe("connected");

    // Verify live SSE initial push + immediate file-change push
    const abort = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, {
      headers: validHeader,
      signal: abort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    async function nextHubEvent(timeoutMs = 3_000): Promise<HubSnapshot> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const idx = buffer.indexOf("\n\n");
        if (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = block
            .split(/\r?\n/)
            .find((line) => line.startsWith("data:"));
          if (dataLine) return JSON.parse(dataLine.slice(5).trim()) as HubSnapshot;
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

    const firstEvent = await nextHubEvent();
    expect(firstEvent.todos.openCount).toBe(1);

    await writeFile(
      todosPath,
      "Last updated: 2026-12-02\n\n## Ops\n- [ ] Initial item\n- [ ] Live pushed item\n",
      "utf8",
    );

    const secondEvent = await nextHubEvent();
    expect(secondEvent.todos.openCount).toBe(2);
    expect(secondEvent.todos.sections[0]?.items).toContain("Live pushed item");

    mockVoiceUsed = 55_000;
    const thirdEvent = await nextHubEvent();
    expect(thirdEvent.status.voice.quota?.used).toBe(55_000);
    expect(thirdEvent.status.voice.quota?.remaining).toBe(145_000);

    abort.abort();
    await reader.cancel().catch(() => {});
  });

  test("watches rachel.db/settings/connectors via fs.watch and broadcasts multi-client changes without losing updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rachel-miniapp-live-"));
    cleanupPaths.push(dir);
    const memDir = join(dir, "rachel-memory");
    const todosPath = join(memDir, "context", "todos.md");
    const { mkdir } = await import("node:fs/promises");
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
    });
    handles.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const validHeader = { "X-Telegram-Init-Data": signInitData(OWNER_ID) };

    const openClient = async () => {
      const abort = new AbortController();
      const res = await fetch(`${base}/api/events`, { headers: validHeader, signal: abort.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const nextEvent = async (timeoutMs = 3_000): Promise<HubSnapshot> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const idx = buffer.indexOf("\n\n");
          if (idx !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const dataLine = block.split(/\r?\n/).find((line) => line.startsWith("data:"));
            if (dataLine) return JSON.parse(dataLine.slice(5).trim()) as HubSnapshot;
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
      };
      return {
        nextEvent,
        close: async () => {
          abort.abort();
          await reader.cancel().catch(() => {});
        },
      };
    };

    const clientA = await openClient();
    const initialA = await clientA.nextEvent();
    expect(initialA.status.tasks).toHaveLength(0);
    expect(initialA.status.effort).toBe("xhigh");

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

    // 3. Multi-client race test: cancel task and immediately connect Client B; BOTH A and B must see removal
    externalStore.cancelSchedule("weekly-feedback-logs");
    const clientB = await openClient();
    const [updateA, initialB] = await Promise.all([clientA.nextEvent(), clientB.nextEvent()]);
    expect(updateA.status.tasks).toHaveLength(0);
    expect(initialB.status.tasks).toHaveLength(0);

    await Promise.all([clientA.close(), clientB.close()]);
  });
});
