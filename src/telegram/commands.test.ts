import { describe, expect, test } from "bun:test";

import { REASONING_EFFORTS } from "../lib/reasoning-effort.ts";
import {
  BOT_COMMANDS,
  botCommandsForProvider,
  buildHelpText,
  EFFORT_SET_COMMANDS,
} from "./commands.ts";

describe("BOT_COMMANDS", () => {
  test("contains the core commands and one-tap effort commands", () => {
    const commands = BOT_COMMANDS.map(({ command }) => command);
    expect(new Set(commands).size).toBe(commands.length);
    expect(commands).toEqual([
      "help",
      "refresh",
      "effort",
      ...REASONING_EFFORTS.map((effort) => `effort_${effort}`),
    ]);
    expect(EFFORT_SET_COMMANDS.map(({ effort }) => effort)).toEqual([...REASONING_EFFORTS]);
  });

  test("omits unsupported max/ultra effort commands for Antigravity", () => {
    const commands = botCommandsForProvider("antigravity").map(({ command }) => command);
    expect(commands).toEqual([
      "help",
      "refresh",
      "effort",
      "effort_low",
      "effort_medium",
      "effort_high",
      "effort_xhigh",
    ]);
    const help = buildHelpText("antigravity");
    expect(help).toContain("/effort_xhigh");
    expect(help).not.toContain("/effort_max");
    expect(help).not.toContain("/effort_ultra");
    expect(help).toContain("Codex or Antigravity");
  });

  test("help documents every visible command and advanced commands", () => {
    const help = buildHelpText();
    for (const { command } of BOT_COMMANDS) {
      expect(help).toContain(`/${command}`);
    }
    expect(help).not.toContain("/effort <level>");
    expect(help).toContain("Model Context Protocol (MCP)");
  });
});
