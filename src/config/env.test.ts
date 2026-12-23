import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { envSchema } from "./env.ts";

const VALID_BASE = {
  TELEGRAM_BOT_TOKEN: `123456789:${"a".repeat(35)}`,
  OWNER_TELEGRAM_USER_ID: "42",
};

describe("envSchema", () => {
  test("defaults SHARED_FOLDER_PATH to ./shared when omitted or blank", () => {
    const expected = resolve(process.cwd(), "shared");
    expect(envSchema.parse(VALID_BASE).SHARED_FOLDER_PATH).toBe(expected);
    expect(envSchema.parse({ ...VALID_BASE, SHARED_FOLDER_PATH: "" }).SHARED_FOLDER_PATH).toBe(
      expected,
    );
    expect(envSchema.parse({ ...VALID_BASE, SHARED_FOLDER_PATH: "   " }).SHARED_FOLDER_PATH).toBe(
      expected,
    );
  });

  test("honors an explicit SHARED_FOLDER_PATH", () => {
    expect(
      envSchema.parse({ ...VALID_BASE, SHARED_FOLDER_PATH: "/tmp/custom-shared" })
        .SHARED_FOLDER_PATH,
    ).toBe("/tmp/custom-shared");
  });

  test("requires TELEGRAM_BOT_TOKEN and OWNER_TELEGRAM_USER_ID", () => {
    expect(envSchema.safeParse({ OWNER_TELEGRAM_USER_ID: "42" }).success).toBe(false);
    expect(envSchema.safeParse({ TELEGRAM_BOT_TOKEN: VALID_BASE.TELEGRAM_BOT_TOKEN }).success).toBe(
      false,
    );
  });

  test("ignores legacy provider env keys without failing startup", () => {
    const parsed = envSchema.parse({
      ...VALID_BASE,
      AI_PROVIDER: "antigravity",
      CODEX_MODEL: "gpt-6.2-astra",
      CODEX_REASONING_EFFORT: "high",
      CLAUDE_MODEL: "claude-opus-4-6",
      ANTHROPIC_API_KEY: "sk-ant-legacy",
      ANTIGRAVITY_MODEL: "gemini-4-neon",
      ANTIGRAVITY_CLI_PATH: "/usr/local/bin/agy",
      ANTIGRAVITY_REASONING_EFFORT: "xhigh",
    });
    expect(parsed.ANTIGRAVITY_MODEL).toBe("gemini-4-neon");
    expect(parsed.ANTIGRAVITY_CLI_PATH).toBe("/usr/local/bin/agy");
    expect(parsed.ANTIGRAVITY_REASONING_EFFORT).toBe("xhigh");
  });

  test("keeps the native API off unless it is explicitly enabled", () => {
    for (const value of [undefined, "", "false", "1"]) {
      expect(envSchema.parse({ ...VALID_BASE, NATIVE_API_ENABLED: value }).NATIVE_API_ENABLED).toBe(
        false,
      );
    }
    expect(
      envSchema.parse({ ...VALID_BASE, NATIVE_API_ENABLED: " True " }).NATIVE_API_ENABLED,
    ).toBe(true);
  });
});
