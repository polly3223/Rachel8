import { existsSync } from "node:fs";
import { env } from "./config/env.ts";
import { logger } from "./lib/logger.ts";
import { setLoginNotifier, shutdownLoginSession } from "./lib/login-session.ts";
import { shutdownMcpHub } from "./lib/mcp-hub.ts";
import { initializeMemorySystem } from "./lib/memory.ts";
import { shutdownRuntime, startRuntime } from "./lib/runtime.ts";
import { shutdownMiniApp, startMiniApp } from "./miniapp/index.ts";
import { bot } from "./telegram/bot.ts";
import { botCommandsForProvider } from "./telegram/commands.ts";
import { sendChunks } from "./telegram/delivery.ts";

if (existsSync("/.dockerenv") || Bun.env["RACHEL_CLOUD"] === "true")
  throw new Error("Rachel8 polling requires a standalone host and its own Telegram bot.");
await initializeMemorySystem();
await bot.init();
await bot.api
  .setMyCommands([...botCommandsForProvider(env.AI_PROVIDER)])
  .catch(() => logger.warn("Could not sync Telegram command menu"));
const notify = (text: string) => sendChunks(env.OWNER_TELEGRAM_USER_ID, text, false);
setLoginNotifier(notify);
startRuntime();
await startMiniApp(bot.api).catch((error) =>
  logger.error("Mini App failed to start", { error: String(error) }),
);
let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  shutdownLoginSession();
  shutdownMiniApp();
  await Promise.allSettled([shutdownRuntime(), shutdownMcpHub(), bot.stop()]);
  process.exit(0);
}
const handleSignal = () => {
  shutdown().catch((error) => logger.error("Shutdown failed", { error: String(error) }));
};
process.once("SIGTERM", handleSignal);
process.once("SIGINT", handleSignal);
const startupLock = Bun.file("/tmp/rachel8-startup.lock");
const lastStartup = Number(await startupLock.text().catch(() => "0"));
if (Date.now() - lastStartup > 30_000) {
  await notify("I'm back online!")
    .then(() => Bun.write(startupLock, String(Date.now())))
    .catch(() => logger.warn("Startup notification failed"));
}
await bot.start({ onStart: () => logger.info("Rachel8 is running (polling mode)") });
