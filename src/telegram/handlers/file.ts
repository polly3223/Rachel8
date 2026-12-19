import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { env } from "../../config/env.ts";
import { logger } from "../../lib/logger.ts";
import type { BotContext } from "../bot.ts";

const DOWNLOADS_DIR = join(env.SHARED_FOLDER_PATH, "telegram-files");
const UNSAFE_FILENAME_RE = /[^A-Za-z0-9._ -]/g;
const LEADING_DOTS_RE = /^\.+/;

export function safeTelegramFileName(fileName: string): string {
  const safeName = basename(fileName)
    .replace(UNSAFE_FILENAME_RE, "_")
    .replace(LEADING_DOTS_RE, "")
    .trim();
  return safeName || "file";
}

async function ensureDownloadsDir(): Promise<void> {
  await mkdir(DOWNLOADS_DIR, { recursive: true });
}

export async function downloadTelegramFile(
  ctx: Pick<BotContext, "api">,
  fileId: string,
  fileName: string,
  signal?: AbortSignal,
): Promise<string> {
  await ensureDownloadsDir();

  // grammY types its compatible AbortSignal through an older DOM shim.
  const file = await ctx.api.getFile(fileId, signal as Parameters<typeof ctx.api.getFile>[1]);
  const filePath = file.file_path;

  if (!filePath) {
    throw new Error("Telegram did not return a file path");
  }

  const url = `https://api.telegram.org/file/bot${ctx.api.token}/${filePath}`;
  const timeout = AbortSignal.timeout(60_000);
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });

  if (!response.ok) {
    throw new Error(`Failed to download file: ${response.statusText}`);
  }

  const buffer = await response.arrayBuffer();
  const safeName = safeTelegramFileName(fileName);
  const localPath = join(
    DOWNLOADS_DIR,
    `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${safeName}`,
  );
  await writeFile(localPath, Buffer.from(buffer), { mode: 0o600 });

  logger.info("File downloaded from Telegram", {
    fileName,
    size: buffer.byteLength,
    localPath,
  });

  return localPath;
}
