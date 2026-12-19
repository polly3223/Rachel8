import { REASONING_EFFORTS, type ReasoningEffort } from "../lib/reasoning-effort.ts";

const EFFORT_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  low: "Fast responses with lighter reasoning",
  medium: "Balances speed and reasoning depth for everyday tasks",
  high: "Greater reasoning depth for complex problems",
  xhigh: "Extra high reasoning depth for complex problems",
};

export const EFFORT_SET_COMMANDS = REASONING_EFFORTS.map((effort) => ({
  command: `effort_${effort}`,
  description: EFFORT_DESCRIPTIONS[effort],
  effort,
}));

export const BOT_COMMANDS = [
  { command: "help", description: "Explain all commands" },
  { command: "refresh", description: "Save context and start a fresh thread" },
  { command: "effort", description: "Show current thinking effort" },
  ...EFFORT_SET_COMMANDS.map(({ command, description }) => ({
    command,
    description,
  })),
];

export function buildHelpText(): string {
  return [
    "Rachel commands",
    "",
    "/start - Start Rachel.",
    "/help - Show this guide.",
    "/status - Show active work and recent results.",
    "/workers - Show the persistent worker roster and review status.",
    "/stop [work ID] - Stop this chat or a selected job; cancel queued chat requests.",
    "/resume <work ID> - Recover interrupted work after checking completed actions.",
    "/answer <text> - Answer a question from an active task.",
    "/retry_delivery <work ID> - Retry sending a saved result without rerunning it.",
    "/capabilities - Discover configured connectors and tool availability.",
    "Messages sent during an active task steer it live.",
    "/refresh - Save the active work, start a fresh thread, and load the handoff.",
    "",
    "Antigravity login",
    "/login - Sign in to Antigravity.",
    "/login_status - Check Antigravity sign-in status.",
    "/login_code <code> - Submit the Google authorization code.",
    "/login_cancel - Cancel an active login.",
    "",
    "MCP connectors",
    "Direct Model Context Protocol (MCP) connectors (linear, atlassian, attio, posthog) and Fluso Cloud (for Gmail, Slack, Google Workspace, etc.).",
    "/connector_connect <name> [https://url | fluso-token] - Connect a direct MCP preset, custom Streamable HTTP MCP, or Fluso.",
    "/connector_status [name] - Check connector auth status.",
    "/connector_callback <URL> - Complete OAuth authorization by pasting the redirected localhost callback URL.",
    "/connector_cancel [name] - Cancel a pending connector authorization.",
    "",
    "Thinking effort",
    "/effort - Show the current persistent effort.",
    ...EFFORT_SET_COMMANDS.map(
      ({ command, description }) => `/${command} - ${description}. Applies from the next turn.`,
    ),
  ].join("\n");
}
