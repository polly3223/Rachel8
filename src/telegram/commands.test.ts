import { describe, expect, test } from "bun:test";

import { REASONING_EFFORTS } from "../lib/reasoning-effort.ts";
import { BOT_COMMANDS, buildHelpText, EFFORT_SET_COMMANDS } from "./commands.ts";

describe("BOT_COMMANDS", () => {
  test("contains the core commands and one-tap Antigravity effort commands", () => {
    const commands = BOT_COMMANDS.map(({ command }) => command);
    expect(new Set(commands).size).toBe(commands.length);
    expect(commands).toEqual([
      "help",
      "refresh",
      "effort",
      "effort_low",
      "effort_medium",
      "effort_high",
      "effort_xhigh",
    ]);
    expect(EFFORT_SET_COMMANDS.map(({ effort }) => effort)).toEqual([...REASONING_EFFORTS]);
  });

  test("help documents every visible command and omits removed effort levels", () => {
    const help = buildHelpText();
    for (const { command } of BOT_COMMANDS) {
      expect(help).toContain(`/${command}`);
    }
    expect(help).not.toContain("/effort <level>");
    expect(help).not.toContain("/effort_max");
    expect(help).not.toContain("/effort_ultra");
    expect(help).toContain("Model Context Protocol (MCP)");
  });
});
