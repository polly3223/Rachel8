#!/usr/bin/env bun
import { getChannels } from "../lib/channels.ts";

const args = process.argv.slice(2);
const original = args.includes("--original");
const [path, ...caption] = args.filter((a) => a !== "--original");
if (!path)
  throw new Error("Usage: bun run src/telegram/send-file.ts <path> [caption] [--original]");
const receipt = await getChannels().hub.sendFile(path, {
  caption: caption.join(" ") || undefined,
  original,
  telegramWaitMs: Number.POSITIVE_INFINITY,
});
console.log(
  receipt.messageId === null
    ? `File is on the native timeline; Telegram delivery is ${receipt.telegram}.`
    : `File delivered (Telegram message ${receipt.messageId}).`,
);
