import { basename } from "node:path";

import { Api, GrammyError, InputFile } from "grammy";

import { env } from "../config/env.ts";
import { splitTelegramMessage, TELEGRAM_MESSAGE_LIMIT } from "./message-chunks.ts";

const NO_RESPONSE_RE = /^(?:no response (?:requested|needed)\.?\s*)?$/i;
const RICH_FORMAT_ERROR_RE =
  /parse|can't find end|rich.message|too many (?:blocks|columns)|nesting|button_|entity|markdown/i;
const FENCED_CODE_RE =
  /(^```[^\n]*\n[\s\S]*?(?:\n```[ \t]*(?=\n|$)|(?![\s\S]))|^~~~[^\n]*\n[\s\S]*?(?:\n~~~[ \t]*(?=\n|$)|(?![\s\S])))/gm;
const INLINE_PROTECTED_RE = /(\$\$[\s\S]*?\$\$|`+[^`\n]+`+)/g;
const WRAPPED_CODE_RE =
  /\*\*(`+[^`\n]+`+)\*\*|(?<!\*)\*(`+[^`\n]+`+)\*(?!\*)|(?<!\w)_(`+[^`\n]+`+)_(?!\w)/g;
const CURRENCY_DOLLAR_RE = /(?<![\\$])\$(?=\d(?![0-9.,]*[\^_=<>\\]))/g;
const GIF_EXT_RE = /\.gif$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov)$/i;
const VOICE_EXT_RE = /\.(ogg|oga|opus)$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a)$/i;

export const telegram = new Api(env.TELEGRAM_BOT_TOKEN);
export const shouldSend = (text: string) => !NO_RESPONSE_RE.test(text.trim());

function sanitizeProse(text: string): string {
  const unwrapped = text.replace(WRAPPED_CODE_RE, "$1$2$3");
  return unwrapped
    .split(INLINE_PROTECTED_RE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(CURRENCY_DOLLAR_RE, "\\$$")))
    .join("");
}

export function sanitizeRichMarkdown(text: string): string {
  return text
    .split(FENCED_CODE_RE)
    .map((part, i) => (i % 2 === 1 ? part : sanitizeProse(part)))
    .join("");
}

export async function sendText(chat: number, text: string, markdown = true): Promise<number> {
  if (!markdown) return (await telegram.sendMessage(chat, text)).message_id;
  try {
    return (await telegram.sendRichMessage(chat, { markdown: sanitizeRichMarkdown(text) }))
      .message_id;
  } catch (error) {
    if (
      !(error instanceof GrammyError) ||
      error.error_code !== 400 ||
      !RICH_FORMAT_ERROR_RE.test(error.description)
    )
      throw error;
    // One successful message/receipt per outbox item, even when formatting is rejected.
    return (
      await telegram.sendRichMessage(chat, {
        blocks: [{ type: "paragraph", text }],
      })
    ).message_id;
  }
}

export async function sendChunks(chat: number, text: string, markdown = true): Promise<void> {
  if (shouldSend(text))
    for (const chunk of splitTelegramMessage(text, markdown ? undefined : TELEGRAM_MESSAGE_LIMIT))
      await sendText(chat, chunk, markdown);
}

export function fileMethod(
  path: string,
  original = false,
): "sendDocument" | "sendAnimation" | "sendPhoto" | "sendVideo" | "sendAudio" | "sendVoice" {
  if (original) return "sendDocument";
  if (GIF_EXT_RE.test(path)) return "sendAnimation";
  if (IMAGE_EXT_RE.test(path)) return "sendPhoto";
  if (VIDEO_EXT_RE.test(path)) return "sendVideo";
  if (VOICE_EXT_RE.test(path)) return "sendVoice";
  if (AUDIO_EXT_RE.test(path)) return "sendAudio";
  return "sendDocument";
}

export async function sendArtifact(
  chat: number,
  path: string,
  caption?: string,
  original = false,
): Promise<number> {
  if (!(await Bun.file(path).exists())) throw new Error(`File not found: ${path}`);
  const file = new InputFile(path, basename(path));
  const result = await telegram[fileMethod(path, original)](chat, file, { caption });
  return result.message_id;
}
