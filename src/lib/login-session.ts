import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

import { getProviderAuthStatus } from "../ai/auth.ts";
import { resolveCliPath } from "../ai/cli-path.ts";
import { type AIProvider, formatProviderName, normalizeProvider } from "../ai/provider.ts";
import { env } from "../config/env.ts";
import { errorMessage } from "./errors.ts";
import { logger } from "./logger.ts";
import { cleanTerminalOutput, outputTail } from "./terminal-output.ts";

const LOGIN_TIMEOUT_MS = 20 * 60 * 1000;
const CODEX_URL_RE = /https:\/\/auth\.openai\.com\/codex\/device/;
const CODEX_CODE_RE = /\b[A-Z0-9]{4,5}-[A-Z0-9]{5}\b/;
const ANTIGRAVITY_URL_RE = /https:\/\/accounts\.google\.com\/[^\s]+/;
const SINGLE_QUOTE_RE = /'/g;
const WHITESPACE_RE = /\s+/g;

type LoginNotifier = (text: string) => Promise<void>;

interface ActiveLoginSession {
  provider: AIProvider;
  process: ChildProcessWithoutNullStreams;
  timeout: ReturnType<typeof setTimeout>;
  output: string;
  url?: string;
  code?: string;
  promptSent: boolean;
  completed: boolean;
}

let notifier: LoginNotifier | null = null;
let activeSession: ActiveLoginSession | null = null;

export function setLoginNotifier(send: LoginNotifier): void {
  notifier = send;
}

async function buildCommand(provider: AIProvider): Promise<{ cmd: string; args: string[] }> {
  if (provider === "antigravity")
    return { cmd: await resolveCliPath(provider), args: ["acp", "--login"] };
  if (provider === "claudecode") {
    const claude = await resolveCliPath("claudecode");
    return {
      cmd: "script",
      args:
        process.platform === "darwin"
          ? ["-q", "/dev/null", claude, "setup-token"]
          : ["-q", "-c", `'${claude.replace(SINGLE_QUOTE_RE, "'\\''")}' setup-token`, "/dev/null"],
    };
  }

  const codex = await resolveCliPath("codex");
  return {
    cmd: codex,
    args: ["login", "--device-auth"],
  };
}

function extractClaudeLoginUrl(output: string): string | undefined {
  const start = output.indexOf("https://claude.ai/oauth/authorize?");
  if (start < 0) return undefined;

  const rest = output.slice(start);
  const untilPrompt = rest.split("Paste code here if prompted")[0] ?? rest;
  const collapsed = untilPrompt.replace(WHITESPACE_RE, "");
  return collapsed || undefined;
}

async function notify(text: string): Promise<void> {
  if (!notifier) {
    logger.warn("Login notifier not configured");
    return;
  }

  await notifier(text);
}

async function flushPromptIfReady(session: ActiveLoginSession): Promise<void> {
  if (session.promptSent) return;

  if (session.provider === "antigravity") {
    if (!session.output.includes("Then paste the authorization code")) return;
    const url = session.output.match(ANTIGRAVITY_URL_RE)?.[0];
    if (!url) return;
    session.url = url;
    session.promptSent = true;
    await notify(`Open this Google link:
${url}

Return the code with /login_code <code>.`);
    return;
  }
  if (session.provider === "claudecode") {
    const url = extractClaudeLoginUrl(session.output);
    const waitingForCode = session.output.includes("Paste code here if prompted");
    if (!url) return;

    session.url = url;
    session.promptSent = true;
    await notify(
      [
        "Claude Code login started.",
        url,
        waitingForCode
          ? "After you authorize in the browser, if Claude Code asks for a code, send `/login_code <code>` here."
          : "Complete the browser flow. If Claude Code later asks for a code, send `/login_code <code>` here.",
        "Use `/login_cancel` to abort.",
      ].join("\n\n"),
    );
    return;
  }

  const url = session.output.match(CODEX_URL_RE)?.[0];
  const code = session.output.match(CODEX_CODE_RE)?.[0];
  if (!(url && code)) return;

  session.url = url;
  session.code = code;
  session.promptSent = true;
  await notify(
    [
      "Codex login started.",
      `Open: ${url}`,
      `Enter this code: ${code}`,
      "After you finish the browser flow, wait here for confirmation. Use `/login_cancel` to abort.",
    ].join("\n\n"),
  );
}

function finishSession(): void {
  if (!activeSession) return;
  clearTimeout(activeSession.timeout);
  activeSession = null;
}

async function handleExit(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
  const session = activeSession;
  if (!session || session.completed) return;

  session.completed = true;

  const tail = outputTail(session.output);
  const providerName = formatProviderName(session.provider);

  if (code === 0) {
    await notify(`${providerName} login completed. You can continue using Rachel.`);
  } else if (signal === "SIGINT" || signal === "SIGTERM") {
    await notify(`${providerName} login cancelled.`);
  } else {
    const fallback =
      session.provider === "antigravity"
        ? "Restart with /login antigravity."
        : tail || `${providerName} login failed.`;
    await notify(`${providerName} login failed.\n\n${fallback}`);
  }

  finishSession();
}

function attachStream(session: ActiveLoginSession, stream: NodeJS.ReadableStream): void {
  stream.on("data", (chunk: Buffer | string) => {
    if (session.provider === "antigravity") {
      // The non-TTY OAuth URL may span multiple pipe chunks.
      session.output += String(chunk);
    } else {
      const cleaned = cleanTerminalOutput(String(chunk));
      if (!cleaned) return;
      session.output = cleanTerminalOutput(`${session.output}\n${cleaned}`);
    }
    flushPromptIfReady(session).catch((error) => {
      logger.error("Failed to send login prompt", { error: errorMessage(error) });
    });
  });
}

export async function startLoginSession(providerArg?: string): Promise<string> {
  const provider = normalizeProvider(providerArg) ?? env.AI_PROVIDER;

  if (activeSession) {
    if (activeSession.provider === provider) {
      return `${formatProviderName(provider)} login is already in progress. Use /login_status or /login_cancel.`;
    }

    return `A ${formatProviderName(activeSession.provider)} login is already in progress. Cancel it first with /login_cancel.`;
  }

  const { cmd, args } = await buildCommand(provider);
  const child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      ...(provider === "antigravity" ? { SSH_TTY: "remote" } : {}),
      COLUMNS: "240",
      LINES: "60",
      TERM: process.env["TERM"] ?? "xterm-256color",
    },
  });

  const timeout = setTimeout(() => {
    if (!activeSession) return;
    activeSession.process.kill("SIGTERM");
  }, LOGIN_TIMEOUT_MS);

  activeSession = {
    provider,
    process: child,
    timeout,
    output: "",
    promptSent: false,
    completed: false,
  };

  attachStream(activeSession, child.stdout);
  attachStream(activeSession, child.stderr);

  child.on("error", (error) => {
    logger.error("Login session process error", { error: errorMessage(error) });
    if (activeSession?.completed) return;
    notify(`${formatProviderName(provider)} login failed to start.\n\n${errorMessage(error)}`)
      .catch((notifyError) => {
        logger.error("Failed to report login session error", { error: errorMessage(notifyError) });
      })
      .finally(() => {
        finishSession();
      });
  });

  child.on("exit", (code, signal) => {
    handleExit(code, signal).catch((error) => {
      logger.error("Failed to handle login session exit", { error: errorMessage(error) });
    });
  });

  return `Starting ${formatProviderName(provider)} login...`;
}

export function submitLoginCode(code: string): Promise<string> {
  const session = activeSession;
  if (!session) {
    return Promise.resolve("No login is in progress.");
  }

  session.process.stdin.write(`${code.trim()}\n`);
  return Promise.resolve(`Sent code to ${formatProviderName(session.provider)} login flow.`);
}

export function cancelLoginSession(): Promise<string> {
  const session = activeSession;
  if (!session) {
    return Promise.resolve("No login is in progress.");
  }

  session.process.kill("SIGINT");
  return Promise.resolve(`Cancelling ${formatProviderName(session.provider)} login...`);
}

export function shutdownLoginSession(): void {
  const session = activeSession;
  if (!session) return;
  session.completed = true;
  session.process.kill("SIGTERM");
  finishSession();
}

export async function getLoginStatusMessage(providerArg?: string): Promise<string> {
  const provider = normalizeProvider(providerArg) ?? env.AI_PROVIDER;
  const status = await getProviderAuthStatus(provider);
  const lines = [`${formatProviderName(provider)}: ${status.detail}`];

  if (activeSession) {
    const sameProvider = activeSession.provider === provider;
    lines.push(
      sameProvider
        ? `${formatProviderName(provider)} login is currently in progress.`
        : `${formatProviderName(activeSession.provider)} login is currently in progress.`,
    );
    if (sameProvider && activeSession.url) {
      lines.push(activeSession.url);
    }
    if (sameProvider && activeSession.code) {
      lines.push(`Code: ${activeSession.code}`);
    }
  }

  return lines.join("\n\n");
}
