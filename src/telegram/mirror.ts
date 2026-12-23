import type { Message } from "grammy/types";

import { env } from "../config/env.ts";
import { getChannels } from "../lib/channels.ts";
import { logger } from "../lib/logger.ts";
import type { MediaKind } from "../lib/media-store.ts";
import { redactSecrets } from "../lib/memory.ts";
import type { TimelineKind } from "../lib/timeline.ts";
import { telegram } from "./delivery.ts";
import { downloadTelegramFile } from "./handlers/file.ts";
import { type ExtractedMedia, extractMessageMedia } from "./media-extract.ts";

const RETRY_DELAYS_MS = [0, 3_000, 20_000];
const PENDING_WINDOW_MS = 23 * 60 * 60 * 1000;

const inflight = new Map<string, Promise<string>>();
let downloadsEnabled = false;

function collectRichText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(collectRichText).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const { text, blocks } = value as { text?: unknown; blocks?: unknown };
  return [collectRichText(text), collectRichText(blocks)].filter(Boolean).join("\n");
}

function visibleText(message: Message): string {
  const written =
    message.text ??
    message.caption ??
    (message.rich_message ? collectRichText(message.rich_message) : "");
  if (written) return written;
  if (message.sticker) return message.sticker.emoji ?? "Sticker";
  if (message.location)
    return `Location: ${message.location.latitude}, ${message.location.longitude}`;
  if (message.contact) return `Contact: ${message.contact.first_name}`;
  return message.poll ? `Poll: ${message.poll.question}` : "";
}

function mediaKind(message: Message, extracted: ExtractedMedia): MediaKind | undefined {
  if (message.voice) return "voice";
  if (extracted.image) return "image";
  if (extracted.audio) return "audio";
  return extracted.video ? "video" : undefined;
}

function mirrorAttachment(message: Message): { ids: string[]; kind: TimelineKind } {
  const extracted = extractMessageMedia(message);
  if (!extracted) return { ids: [], kind: "text" };
  const { media } = getChannels();
  const row = media.createPending(
    {
      fileName: extracted.name,
      mimeType: extracted.media.mime_type,
      kind: mediaKind(message, extracted),
      durationSeconds: extracted.media.duration,
      externalId: extracted.media.file_id,
    },
    extracted.media.file_size,
  );
  return { ids: [row.id], kind: row.kind === "voice" ? "voice" : "attachment" };
}

/** Reflect the owner's Telegram message on the native timeline. Intake never depends on it. */
export function mirrorTelegramMessage(message: Message, chatId: number, runId: number): void {
  if (chatId !== env.OWNER_TELEGRAM_USER_ID) return;
  try {
    const { timeline } = getChannels();
    const dedupeKey = `telegram:${chatId}:${message.message_id}`;
    if (timeline.byDedupeKey(dedupeKey)) return;
    const attachment = mirrorAttachment(message);
    timeline.append({
      role: "user",
      source: "telegram",
      kind: attachment.kind,
      text: redactSecrets(visibleText(message)),
      attachmentIds: attachment.ids,
      runId,
      replyTo: message.reply_to_message
        ? timeline.byTelegram(chatId, message.reply_to_message.message_id)
        : null,
      dedupeKey,
      createdAt: message.date * 1000,
      telegram: { state: "sent", messageId: message.message_id },
    });
    const extracted = extractMessageMedia(message);
    if (extracted && downloadsEnabled) {
      startDownload(extracted.media.file_id, extracted.name).catch(() => undefined);
    }
  } catch (error) {
    logger.warn("Could not mirror a Telegram message", { error: String(error) });
  }
}

async function settleMirrors(fileId: string, path: string | null): Promise<void> {
  const { media, timeline } = getChannels();
  for (const row of media.byExternalId(fileId)) {
    if (row.state === "ready") continue;
    if (path) await media.markReady(row.id, path);
    else media.markFailed(row.id);
    timeline.touchForMedia(row.id);
  }
}

async function downloadWithRetries(fileId: string, name: string): Promise<string> {
  let failure: unknown;
  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await Bun.sleep(delay);
    try {
      const path = await downloadTelegramFile({ api: telegram }, fileId, name);
      await settleMirrors(fileId, path);
      return path;
    } catch (error) {
      failure = error;
    }
  }
  await settleMirrors(fileId, null);
  throw failure;
}

/** One shared download per file: the Mac sees it right away and the turn reuses the same copy. */
function startDownload(fileId: string, name: string): Promise<string> {
  const running = inflight.get(fileId);
  if (running) return running;
  const job = downloadWithRetries(fileId, name).finally(() => inflight.delete(fileId));
  inflight.set(fileId, job);
  return job;
}

function abortable<Result>(work: Promise<Result>, signal?: AbortSignal): Promise<Result> {
  if (!signal) return work;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException("Stopped", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Path of a Telegram attachment for the current turn, reusing the mirrored copy when possible. */
export async function resolveTelegramMedia(
  fileId: string,
  name: string,
  signal?: AbortSignal,
): Promise<string> {
  const running = inflight.get(fileId);
  if (running) {
    const path = await abortable(
      running.catch(() => null),
      signal,
    );
    if (path) return path;
  }
  for (const row of getChannels().media.byExternalId(fileId)) {
    if (row.state === "ready" && row.path && (await Bun.file(row.path).exists())) return row.path;
  }
  const path = await downloadTelegramFile({ api: telegram }, fileId, name, signal);
  await settleMirrors(fileId, path);
  return path;
}

/** Called once by the service. CLI helpers and tests never start background downloads. */
export function enableTelegramMediaMirror(): void {
  downloadsEnabled = true;
  for (const row of getChannels().media.pendingExternal(Date.now() - PENDING_WINDOW_MS)) {
    if (row.external_id) startDownload(row.external_id, row.file_name).catch(() => undefined);
  }
}
