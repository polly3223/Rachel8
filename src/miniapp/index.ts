import { join } from "node:path";

import type { Api } from "grammy";

import { answerConversation } from "../ai/index.ts";
import { getStore } from "../ai/session-store.ts";
import { env } from "../config/env.ts";
import { getChannels } from "../lib/channels.ts";
import { logger } from "../lib/logger.ts";
import { retryDelivery, stopWork, wakeRuntime } from "../lib/runtime.ts";
import type { NativeApiOptions } from "../native/api.ts";
import { steerOrQueue } from "../telegram/handlers/message.ts";
import { createMiniAppServer, type MiniAppServerHandle } from "./server.ts";

let handle: MiniAppServerHandle | null = null;

function nativeOptions(): NativeApiOptions | undefined {
  if (!env.NATIVE_API_ENABLED) return undefined;
  return {
    ...getChannels(),
    steer: steerOrQueue,
    answer: answerConversation,
    stop: stopWork,
    resume: (id) => getStore().resume(id),
    retryDelivery,
    wake: wakeRuntime,
    echoToTelegram: env.NATIVE_ECHO_TO_TELEGRAM,
  };
}

/** One loopback server for both the Telegram Mini App and the native API; either can be enabled. */
export async function startMiniApp(api: Api): Promise<void> {
  if (!(env.MINIAPP_URL || env.NATIVE_API_ENABLED)) return;
  if (handle) return;

  const todosPath =
    env.MINIAPP_TODOS_PATH ?? join(env.SHARED_FOLDER_PATH, "rachel-memory", "context", "todos.md");

  handle = await createMiniAppServer({
    port: env.MINIAPP_PORT,
    botToken: env.TELEGRAM_BOT_TOKEN,
    ownerId: env.OWNER_TELEGRAM_USER_ID,
    todosPath,
    sharedDir: env.SHARED_FOLDER_PATH,
    store: getStore(),
    model: env.ANTIGRAVITY_MODEL ?? "gemini-4-neon",
    defaultEffort: env.ANTIGRAVITY_REASONING_EFFORT,
    native: nativeOptions(),
  });

  logger.info("Hub server started", {
    port: handle.port,
    miniApp: env.MINIAPP_URL ?? "disabled",
    nativeApi: env.NATIVE_API_ENABLED ? "enabled" : "disabled",
  });
  if (!env.MINIAPP_URL) return;

  await api
    .setChatMenuButton({
      chat_id: env.OWNER_TELEGRAM_USER_ID,
      menu_button: {
        type: "web_app",
        text: env.MINIAPP_BUTTON_TEXT,
        web_app: { url: env.MINIAPP_URL },
      },
    })
    .catch((error) =>
      logger.warn("Could not sync Telegram Mini App menu button", { error: String(error) }),
    );
}

export async function shutdownMiniApp(): Promise<void> {
  const current = handle;
  handle = null;
  await current?.close();
}
