import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context } from "grammy";
import type { BotFullInfo, Message } from "grammy/types";

import { getStore } from "../../ai/session-store.ts";
import { bot } from "../bot.ts";
import { telegram } from "../delivery.ts";
import { splitAudioFile } from "./audio-split.ts";
import {
  acceptMessage,
  buildInput,
  messageTime,
  NATIVE_AUDIO_MAX_SECONDS,
  NATIVE_MEDIA_MAX_BYTES,
  NATIVE_VIDEO_MAX_SECONDS,
  useNativeMedia,
} from "./message.ts";

const owner = 123456789;
const me: BotFullInfo = {
  id: 12345,
  is_bot: true,
  first_name: "Test",
  username: "test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};
const message = (id: number, text = "") => ({
  message_id: id,
  date: 1788715620,
  chat: { id: owner, type: "private" as const, first_name: "Owner" },
  from: { id: owner, is_bot: false, first_name: "Owner" },
  text,
});

test("the prompt keeps the Telegram send time and the quoted decision", async () => {
  const original = message(101, "Use the blue background");
  const followup = {
    ...message(102, "Apply that choice"),
    reply_to_message: { ...original, reply_to_message: undefined },
  };
  const input = await buildInput({ messages: [followup] });
  expect(input.text).toContain("Use the blue background");
  expect(input.text).toContain("Apply that choice");
  expect(input.text).toContain(messageTime(original.date));
  expect(input.text).toContain("Telegram message 101");
});
test("replies to rich messages retain structured formatted text as context", async () => {
  const original: Message.RichMessageMessage = {
    message_id: 103,
    date: 1788715620,
    chat: message(103).chat,
    rich_message: {
      blocks: [
        { type: "heading", size: 2, text: "Results" },
        { type: "paragraph", text: { type: "bold", text: "Use Sonnet" } },
      ],
    },
  };
  const input = await buildInput({
    messages: [
      {
        ...message(104, "Use that one"),
        reply_to_message: { ...original, reply_to_message: undefined },
      },
    ],
  });
  expect(input.text).toContain("Quoted message (context)");
  expect(input.text).toContain("Telegram message 103");
  expect(input.text).toContain("Use Sonnet");
  expect(input.text).toContain('"type":"bold"');
});
test("album intake is durable and deduplicated before any media processing", () => {
  const photo = (id: number) =>
    new Context(
      {
        update_id: id,
        message: {
          ...message(id),
          photo: [{ file_id: `photo-${id}`, file_unique_id: `u${id}`, width: 10, height: 10 }],
          media_group_id: "album-test",
        },
      },
      telegram,
      me,
    );
  acceptMessage(photo(200));
  acceptMessage(photo(201));
  acceptMessage(photo(200));
  const runs = getStore()
    .recent(20)
    .filter((r) => r.body.includes("album-test"));
  expect(runs).toHaveLength(1);
  const firstRun = runs[0];
  if (!firstRun) throw new Error("Expected album run");
  expect((JSON.parse(firstRun.body) as { messages: unknown[] }).messages).toHaveLength(2);
  expect(firstRun.state).toBe("queued");
});
test("Telegram command intake completes even while work is recorded as running", async () => {
  bot.botInfo = me;
  let replied = false;
  bot.api.config.use((_prev, method) => {
    if (method === "sendMessage") replied = true;
    return Promise.resolve({ ok: true, result: message(333, "status") } as never);
  });
  const run = getStore().enqueue("telegram", String(owner), { messages: [] });
  getStore().db.run(
    "UPDATE runs SET state='running',activity='Waiting on a slow tool' WHERE id=?",
    [run.id],
  );
  const update = {
    update_id: 300,
    message: {
      ...message(300, "/status"),
      entities: [{ type: "bot_command" as const, offset: 0, length: 7 }],
    },
  };
  await bot.handleUpdate(update);
  expect(replied).toBe(true);
  expect(getStore().get(run.id)?.state).toBe("running");
});
test("credential masking cannot corrupt a persisted JSON envelope", () => {
  const secret = `sk-proj-${"a".repeat(40)}`;
  const incoming = new Context(
    { update_id: 400, message: message(400, `Use api_key="${secret}" for this task`) },
    telegram,
    me,
  );
  acceptMessage(incoming);
  const run = getStore().recent(1)[0];
  if (!run) throw new Error("Expected persisted run");
  expect(() => JSON.parse(run.body) as unknown).not.toThrow();
  expect(run.body).not.toContain(secret);
});
test("status keeps older active work visible and splits a full queue into valid Telegram messages", async () => {
  bot.botInfo = me;
  const sent: string[] = [];
  bot.api.config.use((_prev, method, payload) => {
    if (method === "sendMessage") sent.push((payload as { text: string }).text);
    return Promise.resolve({ ok: true, result: message(444) } as never);
  });
  const store = getStore();
  const old = store.enqueue("task", "old-worker", {});
  store.db.run("UPDATE runs SET state='running' WHERE id=?", [old.id]);
  const queued = Array.from({ length: 32 }, (_, i) =>
    store.enqueue("task", `worker-${i}-${"x".repeat(100)}`, {}),
  );
  await bot.handleUpdate({
    update_id: 500,
    message: {
      ...message(500, "/status"),
      entities: [{ type: "bot_command", offset: 0, length: 7 }],
    },
  });
  expect(sent.length).toBeGreaterThan(1);
  expect(sent.every((text) => text.length <= 4096)).toBe(true);
  expect(sent.join("\n")).toContain(`#${old.id} old-worker: running`);
  for (const run of [old, ...queued]) store.finish(run.id, "succeeded", { text: "" });
});

test("useNativeMedia enables native audio/video within duration and size limits", () => {
  expect(useNativeMedia("audio", 45, 50_000)).toBe(true);
  expect(useNativeMedia("audio", NATIVE_AUDIO_MAX_SECONDS, NATIVE_MEDIA_MAX_BYTES)).toBe(true);
  expect(useNativeMedia("audio", NATIVE_AUDIO_MAX_SECONDS + 1, 50_000)).toBe(false);
  expect(useNativeMedia("audio", 30, NATIVE_MEDIA_MAX_BYTES + 1)).toBe(false);
  expect(useNativeMedia("video", NATIVE_VIDEO_MAX_SECONDS, 2_000_000)).toBe(true);
  expect(useNativeMedia("video", NATIVE_VIDEO_MAX_SECONDS + 1, 2_000_000)).toBe(false);
});

test("skips audio splitting for short voice notes and instructs native read_file", async () => {
  let splitCalls = 0;
  const voiceMsg = {
    ...message(601),
    text: undefined,
    voice: { file_id: "voice-short", file_unique_id: "vs1", duration: 42, file_size: 80_000 },
  } as unknown as Message;
  const input = await buildInput({ messages: [voiceMsg] }, undefined, {
    download: (_id, name) => Promise.resolve(`/shared/telegram-files/${name}`),
    splitAudio: () => {
      splitCalls += 1;
      return Promise.resolve(["/shared/telegram-files/unused-part-01.ogg"]);
    },
  });
  expect(splitCalls).toBe(0);
  expect(input.text).toContain("Attachment saved at: /shared/telegram-files/voice.ogg");
  expect(input.text).toContain(
    "Native audio attachment (42s): call read_file on /shared/telegram-files/voice.ogg to listen directly before replying.",
  );
  expect(input.text).not.toContain("split into");
});

test("splits long or oversized audio recordings into ordered Opus parts for native read_file", async () => {
  const calls: string[] = [];
  const longAudio = {
    ...message(602),
    text: undefined,
    audio: {
      file_id: "audio-long",
      file_unique_id: "al1",
      duration: 750,
      file_name: "meeting.mp3",
      file_size: 5_000_000,
    },
  } as unknown as Message;
  const oversizedDoc = {
    ...message(603),
    text: undefined,
    document: {
      file_id: "audio-big",
      file_unique_id: "ab1",
      file_name: "export.m4a",
      mime_type: "audio/mp4",
    },
  } as unknown as Message;
  const oversizedShort = {
    ...message(604),
    text: undefined,
    audio: {
      file_id: "audio-wav",
      file_unique_id: "aw1",
      duration: 90,
      file_name: "clip.wav",
      file_size: NATIVE_MEDIA_MAX_BYTES + 2048,
    },
  } as unknown as Message;
  const input = await buildInput(
    { messages: [longAudio, oversizedDoc, oversizedShort] },
    undefined,
    {
      download: (_id, name) => Promise.resolve(`/shared/telegram-files/${name}`),
      fileSize: () => Promise.resolve(NATIVE_MEDIA_MAX_BYTES + 1024),
      splitAudio: (path) => {
        calls.push(path);
        if (path.endsWith("clip.wav")) {
          return Promise.resolve(["/shared/telegram-files/clip-part-01.ogg"]);
        }
        const stem = path.replace(/\.[^.]+$/, "");
        return Promise.resolve([`${stem}-part-01.ogg`, `${stem}-part-02.ogg`]);
      },
    },
  );
  expect(calls).toEqual([
    "/shared/telegram-files/meeting.mp3",
    "/shared/telegram-files/export.m4a",
    "/shared/telegram-files/clip.wav",
  ]);
  expect(input.text).toContain(
    [
      "Native audio attachment (12m 30s) split into 2 parts: call read_file on each part in order to listen directly before replying:",
      "- Part 1: /shared/telegram-files/meeting-part-01.ogg",
      "- Part 2: /shared/telegram-files/meeting-part-02.ogg",
    ].join("\n"),
  );
  expect(input.text).toContain(
    [
      "Native audio attachment split into 2 parts: call read_file on each part in order to listen directly before replying:",
      "- Part 1: /shared/telegram-files/export-part-01.ogg",
      "- Part 2: /shared/telegram-files/export-part-02.ogg",
    ].join("\n"),
  );
  expect(input.text).toContain(
    "Native audio attachment (1m 30s): call read_file on /shared/telegram-files/clip-part-01.ogg to listen directly before replying.",
  );
});

test("degrades gracefully to windowed read_file when audio splitting fails and propagates aborts", async () => {
  const longAudio = {
    ...message(607),
    text: undefined,
    audio: {
      file_id: "audio-fail",
      file_unique_id: "af1",
      duration: 750,
      file_name: "meeting.mp3",
      file_size: 5_000_000,
    },
  } as unknown as Message;
  const fallback = await buildInput({ messages: [longAudio] }, undefined, {
    download: (_id, name) => Promise.resolve(`/shared/telegram-files/${name}`),
    splitAudio: () => Promise.reject(new Error("ffmpeg unavailable")),
  });
  expect(fallback.text).toContain(
    "Long native audio attachment (12m 30s): call read_file on /shared/telegram-files/meeting.mp3 in 10-minute AudioOptions windows (StartTime/EndTime) to listen directly before replying.",
  );

  const emptyPartsDoc = {
    ...message(609),
    text: undefined,
    document: {
      file_id: "audio-empty",
      file_unique_id: "ae1",
      file_name: "export.m4a",
      mime_type: "audio/mp4",
    },
  } as unknown as Message;
  const emptyFallback = await buildInput({ messages: [emptyPartsDoc] }, undefined, {
    download: (_id, name) => Promise.resolve(`/shared/telegram-files/${name}`),
    fileSize: () => Promise.resolve(NATIVE_MEDIA_MAX_BYTES + 1024),
    splitAudio: () => Promise.resolve([]),
  });
  expect(emptyFallback.text).toContain(
    "Long native audio attachment: call read_file on /shared/telegram-files/export.m4a in 10-minute AudioOptions windows (StartTime/EndTime) to listen directly before replying.",
  );

  const controller = new AbortController();
  await expect(
    buildInput({ messages: [longAudio] }, controller.signal, {
      download: (_id, name) => Promise.resolve(`/shared/telegram-files/${name}`),
      splitAudio: () => {
        controller.abort(new Error("stopped"));
        return Promise.reject(new Error("ffmpeg killed"));
      },
    }),
  ).rejects.toThrow("stopped");
});

test("splitAudioFile splits a real audio fixture into ordered OGG Opus parts via ffmpeg", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rachel-audio-split-"));
  try {
    const wavPath = join(dir, "meeting.wav");
    const gen = Bun.spawn(
      [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2.5",
        "-ar",
        "16000",
        "-ac",
        "1",
        wavPath,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    expect(await gen.exited).toBe(0);

    const parts = await splitAudioFile(wavPath, { segmentSeconds: 1 });
    expect(parts).toEqual([
      join(dir, "meeting-part-01.ogg"),
      join(dir, "meeting-part-02.ogg"),
      join(dir, "meeting-part-03.ogg"),
    ]);
    for (const part of parts) {
      const file = Bun.file(part);
      expect(await file.exists()).toBe(true);
      expect(file.size).toBeGreaterThan(100);
      const header = new TextDecoder().decode(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
      expect(header).toBe("OggS");
    }

    const longAudio = {
      ...message(608),
      text: undefined,
      audio: {
        file_id: "audio-real",
        file_unique_id: "ar1",
        duration: 750,
        file_name: "meeting.wav",
        file_size: 80_000,
      },
    } as unknown as Message;
    const input = await buildInput({ messages: [longAudio] }, undefined, {
      download: () => Promise.resolve(wavPath),
      splitAudio: (path, signal) => splitAudioFile(path, { segmentSeconds: 1, signal }),
    });
    expect(input.text).toContain("Native audio attachment (12m 30s) split into 3 parts:");
    expect(input.text).toContain(`- Part 1: ${join(dir, "meeting-part-01.ogg")}`);
    expect(input.text).toContain(`- Part 3: ${join(dir, "meeting-part-03.ogg")}`);

    await expect(
      splitAudioFile(wavPath, { ffmpegPath: "/nonexistent/ffmpeg-missing" }),
    ).rejects.toThrow();
    await expect(
      splitAudioFile(wavPath, { signal: AbortSignal.abort(new Error("cancelled")) }),
    ).rejects.toThrow("cancelled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("routes short videos natively via read_file and flags oversized videos", async () => {
  let splitCalls = 0;
  const shortVideo = {
    ...message(605),
    text: undefined,
    video_note: {
      file_id: "vn-short",
      file_unique_id: "vn1",
      length: 240,
      duration: 18,
      file_size: 900_000,
    },
  } as unknown as Message;
  const longVideo = {
    ...message(606),
    text: undefined,
    video: {
      file_id: "vid-long",
      file_unique_id: "vl1",
      width: 1280,
      height: 720,
      duration: 420,
      file_name: "demo.mp4",
      file_size: 4_000_000,
    },
  } as unknown as Message;
  const input = await buildInput({ messages: [shortVideo, longVideo] }, undefined, {
    download: (_id, name) => Promise.resolve(`/shared/telegram-files/${name}`),
    splitAudio: () => {
      splitCalls += 1;
      return Promise.resolve([]);
    },
  });
  expect(splitCalls).toBe(0);
  expect(input.text).toContain(
    "Native video attachment (18s): call read_file on /shared/telegram-files/video-note.mp4",
  );
  expect(input.text).toContain("Video attachment (7m 0s) exceeds the inline native limit");
});
