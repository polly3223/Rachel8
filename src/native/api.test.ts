import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { MediaJson } from "../lib/media-store.ts";
import type { TimelineMessage } from "../lib/timeline.ts";
import { manageWorker } from "../lib/workers.ts";
import type { HubSnapshot } from "../miniapp/types.ts";
import {
  buildInput,
  type Incoming,
  incomingFor,
  releaseIncoming,
} from "../telegram/handlers/message.ts";
import type { NativeSendResult } from "./intake.ts";
import {
  createHarness,
  type Harness,
  type NativeClient,
  TEST_OWNER,
  until,
} from "./test-harness.ts";

let h: Harness;
let api: NativeClient;
beforeEach(async () => {
  h = await createHarness();
  api = await h.serve();
  await api.pair();
});
afterEach(() => h.close());

const send = (body: Record<string, unknown>, client = api) =>
  client.post<NativeSendResult>("/v1/chat/messages", body);
const runBody = (runId: number | null): Incoming => {
  const run = h.store.get(runId ?? 0);
  if (!run) throw new Error("Expected a run");
  return incomingFor(run.id, run.body);
};

describe("pairing and device auth", () => {
  test("codes are single-use, stored hashed, and expire", async () => {
    const { code } = api.auth.createPairingCode();
    const stored = JSON.stringify(h.store.db.query("SELECT * FROM native_pairing_codes").all());
    expect(stored).not.toContain(code.replace("-", ""));
    const body = {
      code: code.toLowerCase().replace("-", " "),
      deviceName: "Mac",
      platform: "macos",
    };
    const paired = await api.post("/v1/auth/pair", body);
    expect(paired.status).toBe(201);
    expect(paired.body).toMatchObject({ serverInfo: { name: "Rachel", apiVersion: 1 } });
    expect((await api.post("/v1/auth/pair", body)).status).toBe(401);
    const expired = api.auth.createPairingCode(-1);
    expect((await api.post("/v1/auth/pair", { ...body, code: expired.code })).status).toBe(401);
  });

  test("guessing is rate limited", async () => {
    const body = { code: "AAAAA-AAAAA", deviceName: "Mac", platform: "macos" };
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await api.post("/v1/auth/pair", body)).status);
    expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 401));
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  test("every route and the socket reject anonymous and unknown tokens", async () => {
    const anonymous = { headers: { Authorization: "" } };
    for (const path of ["/v1/hub", "/v1/chat/messages", "/v1/ws", "/v1/media/x", "/v1/unknown"]) {
      expect((await api.raw(path, anonymous)).status).toBe(401);
    }
    const forged = await api.raw("/v1/hub", { headers: { Authorization: "Bearer rna_forged" } });
    expect(forged.status).toBe(401);
    // A token in the URL is never accepted, because URLs end up in proxy logs.
    expect((await api.raw(`/v1/hub?access_token=${api.token}`, anonymous)).status).toBe(401);
  });

  test("refresh rotates tokens, tolerates a lost response, and revokes on replay", async () => {
    const original = api.refreshToken;
    const lost = await api.post("/v1/auth/refresh", { refreshToken: original });
    expect(lost.status).toBe(200);
    expect((await api.get("/v1/hub")).status).toBe(401);
    const retried = await api.post("/v1/auth/refresh", { refreshToken: original });
    expect(retried.status).toBe(200);
    api.adopt(retried.body);
    expect((await api.get("/v1/hub")).status).toBe(200);
    expect((await api.post("/v1/auth/refresh", { refreshToken: original })).status).toBe(401);
    expect((await api.get("/v1/hub")).status).toBe(401);
    const dump = JSON.stringify(h.store.db.query("SELECT * FROM native_devices").all());
    expect(dump).not.toContain(api.token);
    expect(dump).not.toContain(api.refreshToken);
  });

  test("a device can be listed and revoked, which also closes its live socket", async () => {
    const other = await h.serve();
    await other.pair("Second Mac");
    const live = other.live();
    await live.waitFor((event) => event.type === "hello");
    const { body } = await api.get<{ devices: { id: string; current: boolean }[] }>(
      "/v1/auth/devices",
    );
    expect(body.devices).toHaveLength(2);
    expect(body.devices.find((device) => device.current)?.id).toBe(api.deviceId);
    expect((await api.call("DELETE", `/v1/auth/devices/${other.deviceId}`)).status).toBe(200);
    expect((await other.get("/v1/hub")).status).toBe(401);
    expect(await until(() => live.closeCode)).toBe(4401);
    expect((await api.post("/v1/auth/revoke")).status).toBe(200);
    expect((await api.get("/v1/hub")).status).toBe(401);
  });

  test("the API stays off unless it is enabled", async () => {
    const { createMiniAppServer } = await import("../miniapp/server.ts");
    const plain = await createMiniAppServer({
      port: 0,
      botToken: "x",
      ownerId: TEST_OWNER,
      todosPath: join(h.dir, "todos.md"),
      sharedDir: h.dir,
      store: h.store,
      model: "test",
    });
    try {
      const base = `http://127.0.0.1:${plain.port}`;
      expect((await fetch(`${base}/v1/hub`)).status).toBe(404);
      expect((await fetch(`${base}/v1/auth/pair`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}/health`)).status).toBe(200);
    } finally {
      await plain.close();
    }
  });
});

describe("chat", () => {
  test("a retried send is idempotent and joins the single owner conversation", async () => {
    const body = { clientMessageId: "client-0001", text: "Hello from the Mac" };
    const [first, second] = await Promise.all([send(body), send(body)]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(first.body.message.id).toBe(second.body.message.id);
    expect(first.body.message).toMatchObject({ role: "user", source: "native", kind: "text" });
    const runs = h.store.recent();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "telegram", key: String(TEST_OWNER), state: "queued" });
  });

  test("text steers a running turn; files and replies queue as their own turn", async () => {
    const steered: string[] = [];
    const client = await h.serve({
      steer: (_run, _chat, text) => {
        steered.push(text);
        return Promise.resolve();
      },
    });
    await client.pair();
    const idle = await send({ clientMessageId: "client-0001", text: "Start" }, client);
    expect(idle.body.disposition).toBe("queued");
    h.store.claim("telegram");
    const live = await send({ clientMessageId: "client-0002", text: "Actually, use blue" }, client);
    expect(live.body.disposition).toBe("steering");
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("Actually, use blue");
    const reply = await send(
      {
        clientMessageId: "client-0003",
        text: "About this",
        replyToMessageId: idle.body.message.id,
      },
      client,
    );
    expect(reply.body.disposition).toBe("queued");
    const input = await buildInput(runBody(reply.body.message.runId));
    expect(input.text).toContain("Quoted message (context)");
    expect(input.text).toContain("Start");
  });

  test("history pages in both directions and rejects bad input", async () => {
    for (let i = 1; i <= 5; i++) {
      h.timeline.append({ role: "assistant", source: "rachel", kind: "text", text: `m${i}` });
    }
    type Page = { messages: TimelineMessage[]; hasMore: boolean; latestSeq: number };
    const latest = await api.get<Page>("/v1/chat/messages?limit=2");
    expect(latest.body.messages.map((message) => message.text)).toEqual(["m4", "m5"]);
    expect(latest.body.hasMore).toBe(true);
    const older = await api.get<Page>(
      `/v1/chat/messages?limit=10&beforeSeq=${latest.body.messages[0]?.seq}`,
    );
    expect(older.body.messages.map((message) => message.text)).toEqual(["m1", "m2", "m3"]);
    const newer = await api.get<Page>("/v1/chat/messages?limit=2&afterSeq=1");
    expect(newer.body.messages.map((message) => message.text)).toEqual(["m2", "m3"]);
    expect((await api.get("/v1/chat/messages?afterSeq=-1")).status).toBe(400);
    expect((await send({ clientMessageId: "client-0001", text: "  " })).status).toBe(400);
    expect((await send({ text: "no id" })).status).toBe(400);
  });

  test("credentials stay in memory for the turn and never reach disk", async () => {
    const secret = `sk-proj-${"a".repeat(40)}`;
    const { body } = await send({ clientMessageId: "client-0001", text: `Use ${secret}` });
    expect(body.message.text).not.toContain(secret);
    expect(h.store.get(body.message.runId ?? 0)?.body).not.toContain(secret);
    expect((await buildInput(runBody(body.message.runId))).text).toContain(secret);
    releaseIncoming(body.message.runId ?? 0);
    expect((await buildInput(runBody(body.message.runId))).text).not.toContain(secret);
  });

  test("typed owner controls act immediately instead of becoming a turn", async () => {
    const stopped: number[] = [];
    const answers: string[] = [];
    const client = await h.serve({
      stop: (id) => stopped.push(id),
      answer: (_key, text) => answers.push(text) > 0,
    });
    await client.pair();
    await send({ clientMessageId: "client-0001", text: "Long task" }, client);
    const running = h.store.claim("telegram");
    const answer = await send(
      { clientMessageId: "client-0002", text: "/answer Allow once" },
      client,
    );
    expect(answer.body.disposition).toBe("command");
    expect(answers).toEqual(["Allow once"]);
    await send({ clientMessageId: "client-0003", text: "/stop" }, client);
    await send({ clientMessageId: "client-0003", text: "/stop" }, client);
    expect(stopped).toEqual([running?.id ?? 0]);
    expect(h.store.recent()).toHaveLength(1);
  });

  test("run controls report conflicts instead of failing silently", async () => {
    const run = h.store.enqueue("telegram", String(TEST_OWNER), { messages: [] });
    expect((await api.post(`/v1/runs/${run.id}/resume`)).status).toBe(409);
    h.store.finish(run.id, "interrupted", { text: "Interrupted" });
    const resumed = await api.post<{ runId: number }>(`/v1/runs/${run.id}/resume`);
    expect(resumed.status).toBe(200);
    expect(h.store.get(resumed.body.runId)?.state).toBe("queued");
    expect((await api.post("/v1/runs/abc/stop")).status).toBe(400);
  });
});

describe("realtime", () => {
  test("reconnecting with afterSeq replays exactly the missed changes, in order", async () => {
    const append = (text: string) =>
      h.timeline.append({ role: "assistant", source: "rachel", kind: "text", text }).row;
    append("before");
    const live = api.live(0);
    await live.waitFor((event) => event.data.message?.text === "before");
    append("live");
    const seen = await live.waitFor((event) => event.data.message?.text === "live");
    live.close();
    await until(() => live.closeCode !== null);
    const missed = append("missed while asleep");
    append("missed again");
    h.timeline.touch(missed.id);

    const resumed = api.live(seen.seq);
    const hello = await resumed.waitFor((event) => event.type === "hello");
    expect(hello.data).toMatchObject({ resync: false });
    await resumed.waitFor((event) => event.type === "message.updated");
    expect(resumed.messages()).toEqual(["missed while asleep", "missed again"]);
    expect(resumed.messages("message.updated")).toEqual(["missed while asleep"]);
    const sequence = resumed.events.map((event) => event.seq);
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
  });

  test("events written by another process arrive on open sockets", async () => {
    const live = api.live();
    await live.waitFor((event) => event.type === "hello");
    const { Timeline } = await import("../lib/timeline.ts");
    const { WorkStore } = await import("../lib/work-store.ts");
    const other = new WorkStore(join(h.dir, "rachel-memory", "rachel.db"));
    new Timeline(other.db, h.media, String(TEST_OWNER)).append({
      role: "assistant",
      source: "rachel",
      kind: "text",
      text: "from the CLI",
    });
    other.db.close();
    await live.waitFor((event) => event.data.message?.text === "from the CLI");
  });

  test("an unusable cursor asks for a resync instead of leaving a silent gap", async () => {
    for (let i = 0; i < 6; i++) {
      h.timeline.append({ role: "assistant", source: "rachel", kind: "text", text: `m${i}` });
    }
    h.timeline.pruneEvents(2);
    for (const cursor of [1, 9_999]) {
      const live = api.live(cursor);
      const hello = await live.waitFor((event) => event.type === "hello");
      expect(hello.data).toMatchObject({ resync: true, latestSeq: 6 });
      live.close();
    }
  });

  test("answers pings and pushes activity, Hub and canvas changes", async () => {
    const live = api.live();
    await live.waitFor((event) => event.type === "hub.updated");
    live.socket.send(JSON.stringify({ type: "ping", id: "p1" }));
    expect((await live.waitFor((event) => event.type === "pong")).data).toEqual({ id: "p1" });
    const run = h.store.enqueue("telegram", String(TEST_OWNER), { messages: [] });
    h.store.claim("telegram");
    h.store.progress(run.id, "Using tool (search)");
    const activity = await live.waitFor(
      (event) =>
        event.type === "activity.updated" && JSON.stringify(event.data).includes("Using tool"),
    );
    expect(activity.data["running"]).toMatchObject([{ kind: "chat", runId: run.id }]);
    await h.write("rachel-memory/canvas/current.html", "<h1>Plan</h1>");
    const canvas = await live.waitFor((event) => event.type === "canvas.updated");
    expect(canvas.data["canvas"]).toMatchObject({ title: "Plan" });
  });
});

describe("media", () => {
  const upload = async (content: string | Uint8Array, headers: Record<string, string>) => {
    const response = await api.raw("/v1/media", {
      method: "POST",
      body: Buffer.from(content),
      headers,
    });
    return { status: response.status, body: (await response.json()) as { media: MediaJson } };
  };

  test("a raw voice message is playable, sendable and described to the model", async () => {
    const { status, body } = await upload("voice-bytes", {
      "Content-Type": "audio/mp4",
      "X-Filename": encodeURIComponent("Messaggio è qui.m4a"),
      "X-Media-Kind": "voice",
      "X-Duration-Seconds": "42.4",
    });
    expect(status).toBe(201);
    expect(body.media).toMatchObject({
      kind: "voice",
      durationSeconds: 42.4,
      fileName: "Messaggio è qui.m4a",
      state: "ready",
    });
    const sent = await send({
      clientMessageId: "client-0001",
      attachmentIds: [body.media.id],
    });
    expect(sent.body.message).toMatchObject({ kind: "voice", attachments: [{ kind: "voice" }] });
    const input = await buildInput(runBody(sent.body.message.runId));
    expect(input.text).toContain("Native audio attachment (42s): call read_file on ");
  });

  test("images reach the model as images and long audio falls back to transcription", async () => {
    const image = await upload("png", { "Content-Type": "image/png", "X-Filename": "shot.png" });
    const audio = await upload("audio", {
      "Content-Type": "audio/mpeg",
      "X-Filename": "call.mp3",
      "X-Duration-Seconds": "900",
    });
    const sent = await send({
      clientMessageId: "client-0001",
      text: "Look at these",
      attachmentIds: [image.body.media.id, audio.body.media.id],
    });
    const input = await buildInput(runBody(sent.body.message.runId), undefined, {
      transcribe: () => Promise.resolve("spoken words"),
    });
    expect(input.images).toHaveLength(1);
    expect(input.images?.[0]).toEndWith("shot.png");
    expect(input.text).toContain("Audio transcript (Groq fallback for long audio, 15m 0s)");
  });

  test("multipart uploads work and unsafe names cannot leave the media directory", async () => {
    const form = new FormData();
    form.set("file", new File(["hello"], "../../../etc/passwd"));
    form.set("kind", "file");
    const response = await api.raw("/v1/media", { method: "POST", body: form });
    const { media } = (await response.json()) as { media: MediaJson };
    expect(response.status).toBe(201);
    expect(media.fileName).toBe("passwd");
    expect(h.media.get(media.id)?.path).toStartWith(join(h.dir, "native-files"));
    expect((await api.raw("/v1/media/..%2F..%2Frachel-memory%2Frachel.db")).status).toBe(404);
  });

  test("downloads honor byte ranges and never serve active content", async () => {
    const { body } = await upload("0123456789", {
      "Content-Type": "audio/mpeg",
      "X-Filename": "a.mp3",
    });
    const range = (value: string) =>
      api.raw(`/v1/media/${body.media.id}`, { headers: { Range: value } });
    const middle = await range("bytes=2-5");
    expect(middle.status).toBe(206);
    expect(middle.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await middle.text()).toBe("2345");
    expect(await (await range("bytes=7-")).text()).toBe("789");
    expect(await (await range("bytes=-3")).text()).toBe("789");
    expect((await range("bytes=50-")).status).toBe(416);
    const full = await api.raw(`/v1/media/${body.media.id}`);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-type")).toBe("audio/mpeg");
    expect(await full.text()).toBe("0123456789");

    const html = await upload("<script>1</script>", {
      "Content-Type": "text/html",
      "X-Filename": "x.html",
    });
    const served = await api.raw(`/v1/media/${html.body.media.id}`);
    expect(served.headers.get("content-type")).toBe("application/octet-stream");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("a chunked upload resumes after a dropped connection", async () => {
    const content = "abcdefghijklmnopqrstuvwxyz";
    const create = {
      fileName: "large.pdf",
      mimeType: "application/pdf",
      sizeBytes: content.length,
      clientUploadId: "upload-0001",
    };
    type Status = { uploadId: string; offset: number; complete: boolean; media: MediaJson | null };
    const created = await api.post<Status>("/v1/media/uploads", create);
    expect(created).toMatchObject({ status: 201, body: { offset: 0, complete: false } });
    const path = `/v1/media/uploads/${created.body.uploadId}`;
    const patch = async (offset: number, chunk: string) => {
      const response = await api.raw(path, {
        method: "PATCH",
        body: chunk,
        headers: { "Upload-Offset": String(offset) },
      });
      return { status: response.status, body: (await response.json()) as { offset: number } };
    };
    expect(await patch(0, content.slice(0, 10))).toMatchObject({
      status: 200,
      body: { offset: 10 },
    });
    expect(await patch(0, content.slice(0, 10))).toMatchObject({
      status: 409,
      body: { offset: 10 },
    });
    expect((await api.post(`${path}/complete`)).status).toBe(409);
    // After a relaunch the client only knows its own id, and learns where to continue.
    const again = await api.post<Status>("/v1/media/uploads", create);
    expect(again.body).toMatchObject({ uploadId: created.body.uploadId, offset: 10 });
    expect((await patch(10, `${content.slice(10)}extra`)).status).toBe(409);
    expect((await patch(10, content.slice(10))).status).toBe(200);
    const done = await api.post<{ media: MediaJson }>(`${path}/complete`);
    expect(done.body.media).toMatchObject({ kind: "pdf", state: "ready", sizeBytes: 26 });
    expect((await api.post(`${path}/complete`)).status).toBe(200);
    expect(await (await api.raw(done.body.media.url)).text()).toBe(content);
  });

  test("an unfinished upload cannot be attached or downloaded", async () => {
    const { body } = await api.post<{ uploadId: string }>("/v1/media/uploads", {
      fileName: "a.bin",
      sizeBytes: 10,
    });
    const sent = await send({ clientMessageId: "client-0001", attachmentIds: [body.uploadId] });
    expect(sent.status).toBe(400);
    expect((await api.raw(`/v1/media/${body.uploadId}`)).status).toBe(404);
    expect(h.store.recent()).toEqual([]);
  });

  test.skipIf(!Bun.which("ffmpeg"))("Ogg voice notes have an AAC rendition", async () => {
    const path = join(h.dir, "tone.ogg");
    const tone = ["-f", "lavfi", "-i", "sine=duration=1", "-c:a", "libopus", path];
    expect(await Bun.spawn(["ffmpeg", "-v", "error", ...tone]).exited).toBe(0);
    await h.hub.sendVoice(path, { transcript: "Hello" });
    const media = h.timeline.list({ limit: 1 }).messages[0]?.attachments[0];
    expect(media).toMatchObject({ kind: "voice", mimeType: "audio/ogg", transcript: "Hello" });
    expect(media?.durationSeconds).toBeCloseTo(1, 0);
    const playable = await api.raw(`${media?.url}?format=m4a`, {
      headers: { Range: "bytes=4-7" },
    });
    expect(playable.status).toBe(206);
    expect(playable.headers.get("content-type")).toBe("audio/mp4");
    expect(await playable.text()).toBe("ftyp");
  });
});

describe("control center", () => {
  test("the Hub keeps its shape and adds the sync cursor", async () => {
    h.timeline.append({ role: "assistant", source: "rachel", kind: "text", text: "Hi" });
    const { body } = await api.get<HubSnapshot & { latestSeq: number }>("/v1/hub");
    expect(Object.keys(body).sort()).toEqual([
      "canvas",
      "generatedAt",
      "latestSeq",
      "status",
      "todos",
    ]);
    expect(body.latestSeq).toBe(1);
  });

  test("settings persist and reject unknown values", async () => {
    expect((await api.post("/v1/settings/effort", { effort: "low" })).body).toEqual({
      effort: "low",
    });
    expect((await api.post("/v1/settings/effort", { effort: "max" })).status).toBe(400);
    expect((await api.post("/v1/settings/voice-replies", { enabled: true })).body).toEqual({
      voiceReplies: true,
    });
    const { body } = await api.get<HubSnapshot>("/v1/hub");
    expect(body.status).toMatchObject({ effort: "low", voiceReplies: true });
  });

  test("workers can be inspected, messaged once and stopped", async () => {
    const chief = h.store.enqueue("telegram", String(TEST_OWNER), { messages: [] });
    h.store.claim("telegram");
    manageWorker(h.store, chief.id, { action: "start", name: "research", prompt: "Look it up" });
    const report = await h.write("reports/result.md", "# Result");
    await h.write("vault/keys.json", "{}");
    const run = h.store.claim("task");
    h.store.finish(run?.id ?? 0, "succeeded", {
      text: `Wrote ${report}. Keys are in ${join(h.dir, "vault/keys.json")} and /etc/hosts.`,
    });
    const list = await api.get<{ workers: { id: number; turns: number }[] }>("/v1/workers");
    expect(list.body.workers).toMatchObject([{ name: "research", turns: 1, state: "succeeded" }]);
    type Detail = {
      worker: { runs: { report: string; artifacts: { path: string; media: MediaJson }[] }[] };
    };
    const detail = await api.get<Detail>("/v1/workers/1");
    const artifacts = detail.body.worker.runs[0]?.artifacts ?? [];
    expect(artifacts.map((artifact) => artifact.path)).toEqual(["reports/result.md"]);
    expect(await (await api.raw(artifacts[0]?.media.url ?? "")).text()).toBe("# Result");

    const message = { requestId: "follow-up-1", message: "Check one more source" };
    const first = await api.post("/v1/workers/1/message", message);
    expect(first).toMatchObject({ status: 201, body: { duplicate: false } });
    const repeat = await api.post("/v1/workers/1/message", message);
    expect(repeat).toMatchObject({ status: 200, body: { duplicate: true } });
    expect((await api.post("/v1/workers/1/stop")).status).toBe(200);
    expect(
      (await api.post("/v1/workers/1/message", { ...message, requestId: "late" })).status,
    ).toBe(409);
    expect((await api.get("/v1/workers/99")).status).toBe(404);
  });

  test("unknown routes and methods are distinguishable once signed in", async () => {
    expect((await api.get("/v1/nope")).status).toBe(404);
    expect((await api.call("DELETE", "/v1/hub")).status).toBe(405);
  });
});
