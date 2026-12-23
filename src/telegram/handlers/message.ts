import type { Message } from "grammy/types";

import { steerConversation } from "../../ai/index.ts";
import { getStore } from "../../ai/session-store.ts";
import type { Input } from "../../ai/turn.ts";
import { logger } from "../../lib/logger.ts";
import { redactRecord } from "../../lib/memory.ts";
import type { BotContext } from "../bot.ts";
import {
  classifyFile,
  type ExtractedMedia,
  extractMessageMedia,
  messageText,
} from "../media-extract.ts";
import { mirrorTelegramMessage, resolveTelegramMedia } from "../mirror.ts";
import { transcribeAudio } from "./transcribe.ts";

export const NATIVE_AUDIO_MAX_SECONDS = 600;
export const NATIVE_VIDEO_MAX_SECONDS = 300;
export const NATIVE_MEDIA_MAX_BYTES = 15 * 1024 * 1024;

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
  transcribe?: (filePath: string, signal?: AbortSignal) => Promise<string>;
  fileSize?: (filePath: string) => Promise<number | undefined>;
}

export interface NativeFile {
  path: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds?: number;
}

export interface NativeQuote {
  label: string;
  text: string;
  sentAt: number;
  files: NativeFile[];
}

export interface NativeIncoming {
  id: string;
  text: string;
  sentAt: number;
  files: NativeFile[];
  quoted?: NativeQuote;
}

export interface Incoming {
  messages: Message[];
  native?: NativeIncoming[];
  album?: string;
  resumeOf?: number;
  refresh?: boolean;
}

const ephemeral = new Map<number, Incoming>();

/** Keep the unredacted original in memory only, for the one turn that needs it. */
export function rememberIncoming(id: number, incoming: Incoming): void {
  ephemeral.set(id, incoming);
}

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

async function describeAudioAttachment(params: {
  path: string;
  duration?: number;
  size?: number;
  transcribe: (filePath: string, signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
}): Promise<string> {
  const dur = formatDuration(params.duration);
  if (useNativeMedia("audio", params.duration, params.size)) {
    return `Native audio attachment${dur ? ` (${dur})` : ""}: call read_file on ${params.path} to listen directly before replying.`;
  }
  try {
    const transcript = await params.transcribe(params.path, params.signal);
    return `Audio transcript (Groq fallback for long audio${dur ? `, ${dur}` : ""}): ${transcript}`;
  } catch {
    params.signal?.throwIfAborted();
    return "Automatic transcription failed; the original audio is saved above.";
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
  transcribe: NonNullable<BuildInputDeps["transcribe"]>;
  fileSize: NonNullable<BuildInputDeps["fileSize"]>;
  signal?: AbortSignal;
}): Promise<void> {
  const { extracted, visited, texts, images, download, transcribe, fileSize, signal } = params;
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
        transcribe,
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
      resolveTelegramMedia(fileId, name, abort));
  const transcribe = deps.transcribe ?? transcribeAudio;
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
        transcribe,
        fileSize,
        signal,
      });
    }
    if ("location" in message) texts.push(`Location: ${JSON.stringify(message.location)}`);
    if ("contact" in message) texts.push(`Shared contact: ${JSON.stringify(message.contact)}`);
    if ("poll" in message) texts.push(`Poll: ${JSON.stringify(message.poll)}`);
  }

  async function readNativeFiles(files: NativeFile[]): Promise<void> {
    for (const file of files) {
      const media = {
        file_id: file.path,
        duration: file.durationSeconds,
        file_size: file.sizeBytes,
      };
      await appendMediaAttachment({
        extracted: { media, name: file.name, ...classifyFile(file.name, file.mimeType) },
        visited,
        texts,
        images,
        download: () => Promise.resolve(file.path),
        transcribe,
        fileSize,
        signal,
      });
    }
  }

  async function readNative(message: NativeIncoming): Promise<void> {
    signal?.throwIfAborted();
    texts.push(
      `${messageTime(message.sentAt / 1000)} [Native message ${message.id}] ${message.text}`,
    );
    if (message.quoted) {
      const { label, sentAt, text, files } = message.quoted;
      texts.push(
        `Quoted message (context): ${messageTime(sentAt / 1000)} [Native message ${label}] ${text}`,
      );
      await readNativeFiles(files);
    }
    await readNativeFiles(message.files);
  }

  for (const message of incoming.messages) await read(message);
  for (const message of incoming.native ?? []) await readNative(message);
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
  mirrorTelegramMessage(message, chatId, result.id);
  return album ? null : { ...result, body: redacted };
}

/** Try to steer the live turn with an already persisted message; otherwise leave it queued. */
export function steerOrQueue(runId: number, chatId: number, text: string): Promise<void> {
  const store = getStore();
  // Native steering has its own acknowledgement; ambiguous interruptions are never replayed.
  store.db.run("UPDATE runs SET state='steering' WHERE id=?", [runId]);
  return steerConversation(chatId, { text }).then(
    (steered) => {
      store.db.run("UPDATE runs SET state=?,delivered=? WHERE id=? AND state='steering'", [
        steered ? "steered" : "queued",
        steered ? -1 : 0,
        runId,
      ]);
      if (steered) ephemeral.delete(runId);
    },
    (error) => {
      if (store.get(runId)?.state !== "steering") return;
      if (STEER_INACTIVE_RE.test(String(error)))
        store.db.run("UPDATE runs SET state='queued' WHERE id=?", [runId]);
      else
        store.finish(runId, "interrupted", {
          text: `I couldn't confirm delivery of the follow-up (#${runId}). Use /status before resuming it.`,
        });
    },
  );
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
  steerOrQueue(run.id, chatId, `${messageTime(message.date)} ${message.text}`).catch((error) =>
    logger.error("Follow-up steering failed", { runId: run.id, error: String(error) }),
  );
}
