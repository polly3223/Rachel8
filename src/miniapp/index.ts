import { join } from "node:path";

import type { Api } from "grammy";

import { getStore } from "../ai/session-store.ts";
import { env } from "../config/env.ts";
import { logger } from "../lib/logger.ts";
import { createMiniAppServer, type MiniAppServerHandle } from "./server.ts";

let handle: MiniAppServerHandle | null = null;

function activeModelLabel(): string {
  if (env.AI_PROVIDER === "antigravity") return env.ANTIGRAVITY_MODEL ?? "gemini-4-neon";
  if (env.AI_PROVIDER === "codex") return env.CODEX_MODEL ?? "default";
  return env.AI_PROVIDER;
}

export async function startMiniApp(api: Api): Promise<void> {
  if (!env.MINIAPP_URL) return;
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
    provider: env.AI_PROVIDER,
    model: activeModelLabel(),
    defaultEffort:
      env.AI_PROVIDER === "antigravity" ? "xhigh" : (Bun.env["CODEX_REASONING_EFFORT"] ?? "medium"),
  });

  logger.info("Mini App server started", { port: handle.port, url: env.MINIAPP_URL });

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
