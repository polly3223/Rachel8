import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { manageWorker } from "../lib/workers.ts";
import { createHarness, type Harness, TEST_OWNER } from "./test-harness.ts";

/**
 * The Swift client decodes this exact file in its own tests, so a changed field name or type fails
 * on both sides. After an intended change: UPDATE_CONTRACT=1 bun test src/native/contract.test.ts
 */
const FIXTURE = join(
  import.meta.dir,
  "../../apps/macos/Tests/RachelCoreTests/Fixtures/contract.json",
);
const TOKEN_RE = /\brn([ar])_[\w.-]+/g;
const SINCE = 1_700_000_000_000;

/** Reduces a payload to its structure: keys, value types and nullability. Lists count once. */
function shape(value: unknown): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.slice(0, 1).map(shape);
  if (typeof value !== "object") return typeof value;
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entry]) => [key, shape(entry)] as const)
      .toSorted(([left], [right]) => left.localeCompare(right)),
  );
}

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await h.write("rachel-memory/MEMORY.md", "# Memory\n\n- The launch checklist is ready.\n");
  await h.write(
    "rachel-memory/context/todos.md",
    "# To-Do\nLast updated: 2020-01-01\n\n## Work\n\n- [ ] Send the proposal\n  - [x] Draft it\n\n## Done\n\n- [x] Older task\n",
  );
  await h.write("rachel-memory/canvas/current.html", "<h1>Roadmap</h1>");
  await h.write("rachel-memory/canvas/current.json", '{"title":"Roadmap","subtitle":"Draft"}');
  await h.write("rachel-memory/canvas/saved/roadmap-v1.html", "<h1>Roadmap</h1>");
});
afterEach(() => h.close());

async function startWork(): Promise<void> {
  h.store.add(
    "Morning brief",
    "agent",
    { prompt: "Summarize the day" },
    { cron: "0 8 * * *", timezone: "UTC" },
  );
  const chief = h.store.enqueue("telegram", String(TEST_OWNER), { messages: [] });
  h.store.claim("telegram");
  manageWorker(h.store, chief.id, { action: "start", name: "research", prompt: "Look it up" });
  const report = await h.write("reports/result.md", "# Result");
  const run = h.store.claim("task");
  if (!run) throw new Error("Expected a worker run");
  h.store.finish(run.id, "succeeded", { text: "Report saved.", artifacts: [report] });
  manageWorker(h.store, chief.id, { action: "start", name: "writer", prompt: "Write it up" });
  h.store.claim("task");
}

async function collect(): Promise<Record<string, unknown>> {
  await startWork();
  const quota = { used: 10, limit: 100, remaining: 90, percentUsed: 10.5, canExtend: true };
  const bucket = { id: "weekly", name: "Weekly", window: "7d", remainingPercent: 62.5 };
  const api = await h.serve(
    {},
    {
      readVoiceQuota: () =>
        Promise.resolve({
          tier: "creator",
          status: "active",
          nextResetAt: SINCE,
          fetchedAt: SINCE,
          ...quota,
        }),
      readAntigravityQuota: () =>
        Promise.resolve({
          groups: [{ name: "Models", buckets: [{ ...bucket, resetAt: SINCE }] }],
          fetchedAt: SINCE,
        }),
    },
  );
  const { code } = api.auth.createPairingCode();
  const pair = await api.post("/v1/auth/pair", { code, deviceName: "Mac", platform: "macos" });
  api.adopt(pair.body);
  const live = api.live();
  await live.waitFor((event) => event.type === "activity.updated");

  const created = await api.post<{ uploadId: string }>("/v1/media/uploads", {
    fileName: "note.m4a",
    mimeType: "audio/mp4",
    sizeBytes: 4,
    kind: "voice",
    durationSeconds: 1.5,
    clientUploadId: "client-upload-1",
  });
  const upload = `/v1/media/uploads/${created.body.uploadId}`;
  const conflict = await api.raw(upload, {
    method: "PATCH",
    headers: { "Upload-Offset": "2" },
    body: "ab",
  });
  await api.raw(upload, { method: "PATCH", headers: { "Upload-Offset": "0" }, body: "abcd" });
  const uploadFinished = (await api.get(upload)).body;
  const { body: completed } = await api.post<{ media: { id: string } }>(`${upload}/complete`);

  const sent = await api.post<{ message: { id: string } }>("/v1/chat/messages", {
    clientMessageId: "client-message-1",
    text: "Hello",
    attachmentIds: [completed.media.id],
    replyToMessageId: null,
    clientCreatedAt: SINCE,
  });
  await h.hub.sendMessage("**Done.** See the [report](https://example.com).");
  h.timeline.touch(sent.body.message.id);
  const updated = await live.waitFor(
    (event) => event.type === "message.updated" && event.data.message?.id === sent.body.message.id,
  );
  live.socket.send('{"type":"ping","id":"p1"}');
  await live.waitFor((event) => event.type === "pong");

  const { body: todos } = await api.get<{ todos: { sections: { items: { id: string }[] }[] } }>(
    "/v1/todos",
  );
  const itemId = todos.todos.sections[0]?.items[0]?.id;
  const document = await api.get<{ etag: string }>("/v1/memory/document?path=MEMORY.md");
  const stale = { path: "MEMORY.md", content: "# Memory\n", expectedEtag: "stale" };
  const payloads = {
    pair: pair.body,
    devices: (await api.get("/v1/auth/devices")).body,
    messages: (await api.get("/v1/chat/messages?limit=2")).body,
    sent: sent.body,
    uploadCreated: created.body,
    uploadConflict: await conflict.json(),
    uploadFinished,
    uploadCompleted: completed,
    hub: (await api.get("/v1/hub")).body,
    workers: (await api.get("/v1/workers")).body,
    worker: (await api.get("/v1/workers/1")).body,
    todos,
    todoAdded: (await api.post("/v1/todos/items", { text: "Call back", section: "Work" })).body,
    todoDeleted: (await api.call("DELETE", `/v1/todos/items/${itemId}`)).body,
    canvas: (await api.get("/v1/canvas")).body,
    canvasVersion: (await api.get("/v1/canvas/versions/roadmap-v1")).body,
    canvasActivated: (await api.post("/v1/canvas/activate", { slug: "roadmap-v1" })).body,
    memorySearch: (await api.get("/v1/memory/search?q=launch")).body,
    memoryItems: (await api.get("/v1/memory/items")).body,
    memoryDocument: document.body,
    memoryConflict: (await api.call("PUT", "/v1/memory/document", stale)).body,
    unauthorized: (
      await api.call("GET", "/v1/hub", undefined, { Authorization: "Bearer rna_invalid" })
    ).body,
  };
  const event = (type: string) => live.waitFor((item) => item.type === type);
  const events = {
    hello: await event("hello"),
    created: await event("message.created"),
    updated,
    activity: await event("activity.updated"),
    hub: await event("hub.updated"),
    canvas: await event("canvas.updated"),
    pong: await event("pong"),
  };
  live.close();
  return { ...payloads, events };
}

test("live payloads match the contract the native client is tested against", async () => {
  const actual = await collect();
  if (Bun.env["UPDATE_CONTRACT"]) {
    const safe = JSON.stringify(actual, null, 2).replace(TOKEN_RE, "rn$1_example_only");
    await Bun.write(FIXTURE, `${safe}\n`);
  }
  const expected = (await Bun.file(FIXTURE).json()) as Record<string, unknown>;
  expect(shape(actual)).toEqual(shape(expected));
});
