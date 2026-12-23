import type { Message } from "grammy/types";

import { steerConversation } from "../../ai/index.ts";
import { getStore } from "../../ai/session-store.ts";
import type { Input } from "../../ai/turn.ts";
import { errorMessage } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { redactRecord } from "../../lib/memory.ts";
import type { BotContext } from "../bot.ts";
import { telegram } from "../delivery.ts";
import { splitAudioFile } from "./audio-split.ts";
import { downloadTelegramFile } from "./file.ts";

export const NATIVE_AUDIO_MAX_SECONDS = 600;
export const NATIVE_VIDEO_MAX_SECONDS = 300;
export const NATIVE_MEDIA_MAX_BYTES = 15 * 1024 * 1024;

const DOC_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const DOC_AUDIO_RE = /\.(ogg|opus|mp3|m4a|wav|aac|flac)$/i;
const AUDIO_MIME_RE = /^audio\//i;
const DOC_VIDEO_RE = /\.(mp4|mov|webm|m4v)$/i;
const VIDEO_MIME_RE = /^video\//i;
const STEER_INACTIVE_RE = /no active turn|not in progress|expected turn|turn.*mismatch/i;

export function useNativeMedia(
  kind: "audio" | "video",
  durationSeconds?: number,
  fileBytes?: number,
): boolean {
  const maxSeconds = kind === "audio" ? NATIVE_AUDIO_MAX_SECONDS : NATIVE_VIDEO_MAX_SECONDS;
  if (durationSeconds !== undefined && durationSeconds > maxSeconds) return false;
  if (fileBytes !== undefined && fileBytes > NATIVE_MEDIA_MAX_BYTES) return false;
  return true;
}

function formatDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

export interface BuildInputDeps {
  download?: (fileId: string, name: string, signal?: AbortSignal) => Promise<string>;
  splitAudio?: (filePath: string, signal?: AbortSignal) => Promise<string[]>;
  fileSize?: (filePath: string) => Promise<number | undefined>;
}

export interface Incoming {
  messages: Message[];
  album?: string;
  resumeOf?: number;
  refresh?: boolean;
}

interface ExtractedMedia {
  media: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    duration?: number;
    file_size?: number;
  };
  name: string;
  image: boolean;
  audio: boolean;
  video: boolean;
  stickerNote?: string;
}

const ephemeral = new Map<number, Incoming>();

export function releaseIncoming(id: number): void {
  ephemeral.delete(id);
}

export function incomingFor(id: number, body: string): Incoming {
  return ephemeral.get(id) ?? (JSON.parse(body) as Incoming);
}

export function messageTime(seconds: number): string {
  const date = new Date(seconds * 1000);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Rome",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    hour12: false,
  }).format(date);
  return parts.replace(", ", " ");
}

export function messageText(message: Message): string {
  return (
    message.text ??
    message.caption ??
    (message.rich_message ? JSON.stringify(message.rich_message) : "")
  );
}

function extractPhotoOrDocument(message: Message): ExtractedMedia | null {
  if (message.photo) {
    const largest = message.photo.at(-1);
    return largest
      ? { media: largest, name: "photo.jpg", image: true, audio: false, video: false }
      : null;
  }
  if (!message.document) return null;
  const media = message.document;
  const name = media.file_name ?? "file";
  const mime = media.mime_type ?? "";
  return {
    media,
    name,
    image: DOC_IMAGE_RE.test(name),
    audio: DOC_AUDIO_RE.test(name) || AUDIO_MIME_RE.test(mime),
    video: DOC_VIDEO_RE.test(name) || VIDEO_MIME_RE.test(mime),
  };
}

function extractStickerMedia(message: Message): ExtractedMedia | null {
  if (!message.sticker) return null;
  const name = message.sticker.is_animated
    ? "sticker.tgs"
    : message.sticker.is_video
      ? "sticker.webm"
      : "sticker.webp";
  return {
    media: message.sticker,
    name,
    image: name.endsWith("webp"),
    audio: false,
    video: false,
    stickerNote: `Sticker: ${message.sticker.emoji ?? ""}`,
  };
}

function extractMessageMedia(message: Message): ExtractedMedia | null {
  const photoOrDoc = extractPhotoOrDocument(message);
  if (photoOrDoc) return photoOrDoc;
  if (message.voice) {
    return { media: message.voice, name: "voice.ogg", image: false, audio: true, video: false };
  }
  if (message.audio) {
    return {
      media: message.audio,
      name: message.audio.file_name ?? "audio.mp3",
      image: false,
      audio: true,
      video: false,
    };
  }
  const video = message.video ?? message.video_note ?? message.animation;
  if (video) {
    const fallbackName = message.video_note
      ? "video-note.mp4"
      : message.animation
        ? "animation.mp4"
        : "video.mp4";
    return {
      media: video,
      name: ("file_name" in video ? video.file_name : undefined) ?? fallbackName,
      image: false,
      audio: false,
      video: true,
    };
  }
  return extractStickerMedia(message);
}

function formatLongAudioFallback(path: string, dur: string): string {
  return `Long native audio attachment${dur ? ` (${dur})` : ""}: call read_file on ${path} in 10-minute AudioOptions windows (StartTime/EndTime) to listen directly before replying.`;
}

async function describeAudioAttachment(params: {
  path: string;
  duration?: number;
  size?: number;
  splitAudio: (filePath: string, signal?: AbortSignal) => Promise<string[]>;
  signal?: AbortSignal;
}): Promise<string> {
  const dur = formatDuration(params.duration);
  if (useNativeMedia("audio", params.duration, params.size)) {
    return `Native audio attachment${dur ? ` (${dur})` : ""}: call read_file on ${params.path} to listen directly before replying.`;
  }
  try {
    const parts = await params.splitAudio(params.path, params.signal);
    const [firstPart] = parts;
    if (!firstPart) return formatLongAudioFallback(params.path, dur);
    if (parts.length === 1) {
      return `Native audio attachment${dur ? ` (${dur})` : ""}: call read_file on ${firstPart} to listen directly before replying.`;
    }
    const list = parts.map((part, index) => `- Part ${index + 1}: ${part}`).join("\n");
    return `Native audio attachment${dur ? ` (${dur})` : ""} split into ${parts.length} parts: call read_file on each part in order to listen directly before replying:\n${list}`;
  } catch (error) {
    params.signal?.throwIfAborted();
    logger.warn("Failed to split long audio attachment; falling back to windowed read_file", {
      path: params.path,
      error: errorMessage(error),
    });
    return formatLongAudioFallback(params.path, dur);
  }
}

function describeVideoAttachment(path: string, duration?: number, size?: number): string {
  const dur = formatDuration(duration);
  if (useNativeMedia("video", duration, size)) {
    return `Native video attachment${dur ? ` (${dur})` : ""}: call read_file on ${path} to inspect it directly before replying.`;
  }
  return `Video attachment${dur ? ` (${dur})` : ""} exceeds the inline native limit; inspect it selectively if needed.`;
}

async function appendMediaAttachment(params: {
  extracted: ExtractedMedia;
  visited: Set<string>;
  texts: string[];
  images: string[];
  download: NonNullable<BuildInputDeps["download"]>;
  splitAudio: NonNullable<BuildInputDeps["splitAudio"]>;
  fileSize: NonNullable<BuildInputDeps["fileSize"]>;
  signal?: AbortSignal;
}): Promise<void> {
  const { extracted, visited, texts, images, download, splitAudio, fileSize, signal } = params;
  if (extracted.stickerNote) texts.push(extracted.stickerNote);
  if (visited.has(extracted.media.file_id)) return;
  visited.add(extracted.media.file_id);
  const path = await download(extracted.media.file_id, extracted.name, signal);
  texts.push(`Attachment saved at: ${path}`);
  if (extracted.image) images.push(path);
  if (!(extracted.audio || extracted.video)) return;
  const size = extracted.media.file_size ?? (await fileSize(path));
  if (extracted.audio) {
    texts.push(
      await describeAudioAttachment({
        path,
        duration: extracted.media.duration,
        size,
        splitAudio,
        signal,
      }),
    );
    return;
  }
  texts.push(describeVideoAttachment(path, extracted.media.duration, size));
}

export async function buildInput(
  incoming: Incoming,
  signal?: AbortSignal,
  deps: BuildInputDeps = {},
): Promise<Input> {
  const download =
    deps.download ??
    ((fileId: string, name: string, abort?: AbortSignal) =>
      downloadTelegramFile({ api: telegram }, fileId, name, abort));
  const splitAudio =
    deps.splitAudio ??
    ((filePath: string, abort?: AbortSignal) => splitAudioFile(filePath, { signal: abort }));
  const fileSize =
    deps.fileSize ??
    (async (filePath: string) => {
      const file = Bun.file(filePath);
      return (await file.exists()) ? file.size : undefined;
    });
  const texts: string[] = [];
  const images: string[] = [];
  const visited = new Set<string>();

  async function read(message: Message, quoted = false): Promise<void> {
    signal?.throwIfAborted();
    texts.push(
      `${quoted ? "Quoted message (context): " : ""}${messageTime(message.date)} [Telegram message ${message.message_id}] ${messageText(message)}`,
    );
    if (!quoted && message.reply_to_message) await read(message.reply_to_message, true);
    const extracted = extractMessageMedia(message);
    if (extracted) {
      await appendMediaAttachment({
        extracted,
        visited,
        texts,
        images,
        download,
        splitAudio,
        fileSize,
        signal,
      });
    }
    if ("location" in message) texts.push(`Location: ${JSON.stringify(message.location)}`);
    if ("contact" in message) texts.push(`Shared contact: ${JSON.stringify(message.contact)}`);
    if ("poll" in message) texts.push(`Poll: ${JSON.stringify(message.poll)}`);
  }

  for (const message of incoming.messages) await read(message);
  return { text: texts.join("\n\n"), images };
}

function persistIncomingUpdate(
  store: ReturnType<typeof getStore>,
  chatId: number,
  updateId: number,
  message: Message,
) {
  if (store.db.query("SELECT id FROM telegram_updates WHERE id=?").get(updateId)) return null;
  const album = "media_group_id" in message ? message.media_group_id : undefined;
  const existing = album
    ? (store.db
        .query(
          "SELECT id,body FROM runs WHERE kind='telegram' AND key=? AND state='queued' AND json_extract(body,'$.album')=?",
        )
        .get(String(chatId), album) as { id: number; body: string } | null)
    : null;
  const body: Incoming = existing
    ? incomingFor(existing.id, existing.body)
    : { messages: [], ...(album ? { album } : {}) };
  body.messages.push(message);
  const raw = JSON.stringify(body);
  const redacted = JSON.stringify(redactRecord(body));
  const dueAt = Date.now() + (album ? 1200 : 0);
  const existingRun = existing ? store.get(existing.id) : null;
  const result =
    existingRun ?? store.enqueue("telegram", String(chatId), redactRecord(body), null, dueAt);
  store.db.run("UPDATE runs SET body=?,created_at=? WHERE id=?", [redacted, dueAt, result.id]);
  store.db.run("INSERT INTO telegram_updates(id,run_id) VALUES(?,?)", [updateId, result.id]);
  if (raw !== redacted) ephemeral.set(result.id, body);
  return album ? null : { ...result, body: redacted };
}

/** Persist before returning to grammY, so its polling loop can immediately accept controls. */
export function acceptMessage(ctx: BotContext): void {
  if (!(ctx.message && ctx.chat)) return;
  const store = getStore();
  const message = ctx.message;
  const chatId = ctx.chat.id;
  const run = store.db
    .transaction(() => persistIncomingUpdate(store, chatId, ctx.update.update_id, message))
    .immediate();
  if (!(run && message.text) || message.reply_to_message) return;
  // Native steering has its own acknowledgement; ambiguous interruptions are never replayed.
  store.db.run("UPDATE runs SET state='steering' WHERE id=?", [run.id]);
  steerConversation(chatId, {
    text: `${messageTime(message.date)} ${message.text}`,
  }).then(
    (steered) => {
      store.db.run("UPDATE runs SET state=?,delivered=? WHERE id=? AND state='steering'", [
        steered ? "steered" : "queued",
        steered ? -1 : 0,
        run.id,
      ]);
      if (steered) ephemeral.delete(run.id);
    },
    (error) => {
      if (store.get(run.id)?.state !== "steering") return;
      if (STEER_INACTIVE_RE.test(String(error)))
        store.db.run("UPDATE runs SET state='queued' WHERE id=?", [run.id]);
      else
        store.finish(run.id, "interrupted", {
          text: `I couldn't confirm delivery of the follow-up (#${run.id}). Use /status before resuming it.`,
        });
    },
  );
}
