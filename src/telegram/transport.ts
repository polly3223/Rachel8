import { GrammyError } from "grammy";

import type { TelegramTransport } from "../lib/delivery-hub.ts";
import { sendArtifact, sendText, shouldSend } from "./delivery.ts";
import { splitTelegramMessage, TELEGRAM_MESSAGE_LIMIT } from "./message-chunks.ts";

const PERMANENT_CODES = new Set([400, 401, 403, 413]);

export const telegramTransport: TelegramTransport = {
  shouldSend,
  split: (text, markdown) =>
    splitTelegramMessage(text, markdown ? undefined : TELEGRAM_MESSAGE_LIMIT),
  sendText,
  sendFile: sendArtifact,
  isPermanentFailure: (error) =>
    error instanceof GrammyError && PERMANENT_CODES.has(error.error_code),
};
