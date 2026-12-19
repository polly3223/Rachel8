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

  test("normalizes legacy AI_PROVIDER=claude to claudecode", () => {
    expect(envSchema.parse({ ...VALID_BASE, AI_PROVIDER: "claude" }).AI_PROVIDER).toBe(
      "claudecode",
    );
  });
});
