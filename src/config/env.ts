import { resolve } from "node:path";

import { z } from "zod";

const optionalFlag = z
  .string()
  .optional()
  .transform((value) => value?.trim().toLowerCase() === "true");

export const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d{8,}:[A-Za-z0-9_-]{35,}$/, {
    message: "Invalid format. Expected: 123456789:ABCdef... Get yours from @BotFather on Telegram",
  }),
  OWNER_TELEGRAM_USER_ID: z.coerce.number().int().positive({
    message:
      "Must be a positive integer. Send /start to @userinfobot on Telegram to find your user ID",
  }),
  SHARED_FOLDER_PATH: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : resolve(process.cwd(), "shared");
    }),
  NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  ANTIGRAVITY_MODEL: z.string().optional(),
  ANTIGRAVITY_CLI_PATH: z.string().optional(),
  ANTIGRAVITY_REASONING_EFFORT: z.string().optional(),
  ANTIGRAVITY_AUTO_APPROVE_TOOLS: z.string().optional(),
  ELEVENLABS_API_KEY: z.string().optional(),
  ELEVENLABS_VOICE_ID: z.string().optional(),
  ELEVENLABS_MODEL_ID: z.string().optional(),
  ELEVENLABS_VOICE_SPEED: z.string().optional(),
  ELEVENLABS_AMBIENT_PATH: z.string().optional(),
  MINIAPP_URL: z.url().optional(),
  MINIAPP_PORT: z.coerce.number().int().min(1024).max(65535).default(4328),
  MINIAPP_BUTTON_TEXT: z.string().min(1).max(24).default("Hub"),
  MINIAPP_TODOS_PATH: z.string().optional(),
  NATIVE_API_ENABLED: optionalFlag,
  NATIVE_ECHO_TO_TELEGRAM: optionalFlag,
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const result = envSchema.safeParse(Bun.env);

  if (!result.success) {
    console.error("Invalid environment configuration:");
    for (const issue of result.error.issues) {
      console.error(`  ${issue.path.join(".")}: ${issue.message}`);
    }
    console.error(
      "\nCopy .env.example to .env and set TELEGRAM_BOT_TOKEN and OWNER_TELEGRAM_USER_ID.",
    );
    process.exit(1);
  }

  return result.data;
}

export const env: Env = loadEnv();
