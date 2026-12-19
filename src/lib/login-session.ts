import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

import { getAntigravityAuthStatus } from "../ai/auth.ts";
import { resolveCliPath } from "../ai/cli-path.ts";
import { errorMessage } from "./errors.ts";
import { logger } from "./logger.ts";

const LOGIN_TIMEOUT_MS = 20 * 60 * 1000;
const ANTIGRAVITY_URL_RE = /https:\/\/accounts\.google\.com\/[^\s]+/;

type LoginNotifier = (text: string) => Promise<void>;

interface ActiveLoginSession {
  process: ChildProcessWithoutNullStreams;
  timeout: ReturnType<typeof setTimeout>;
  output: string;
  url?: string;
  promptSent: boolean;
  completed: boolean;
}

let notifier: LoginNotifier | null = null;
let activeSession: ActiveLoginSession | null = null;

export function setLoginNotifier(send: LoginNotifier): void {
  notifier = send;
}

export function extractAntigravityLoginUrl(output: string): string | undefined {
  if (!output.includes("Then paste the authorization code")) return undefined;
  return output.match(ANTIGRAVITY_URL_RE)?.[0];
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
  const url = extractAntigravityLoginUrl(session.output);
  if (!url) return;
  session.url = url;
  session.promptSent = true;
  await notify(`Open this Google link:
${url}

Return the code with /login_code <code>.`);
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

  if (code === 0) {
    await notify("Antigravity login completed. You can continue using Rachel.");
  } else if (signal === "SIGINT" || signal === "SIGTERM") {
    await notify("Antigravity login cancelled.");
  } else {
    await notify("Antigravity login failed.\n\nRestart with /login.");
  }

  finishSession();
}

function attachStream(session: ActiveLoginSession, stream: NodeJS.ReadableStream): void {
  stream.on("data", (chunk: Buffer | string) => {
    // The non-TTY OAuth URL may span multiple pipe chunks.
    session.output += String(chunk);
    flushPromptIfReady(session).catch((error) => {
      logger.error("Failed to send login prompt", { error: errorMessage(error) });
    });
  });
}

export async function startLoginSession(): Promise<string> {
  if (activeSession) {
    return "Antigravity login is already in progress. Use /login_status or /login_cancel.";
  }

  const cmd = await resolveCliPath();
  const child = spawn(cmd, ["acp", "--login"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      SSH_TTY: "remote",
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
    notify(`Antigravity login failed to start.\n\n${errorMessage(error)}`)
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

  return "Starting Antigravity login...";
}

export function submitLoginCode(code: string): Promise<string> {
  const session = activeSession;
  if (!session) {
    return Promise.resolve("No login is in progress.");
  }

  session.process.stdin.write(`${code.trim()}\n`);
  return Promise.resolve("Sent code to Antigravity login flow.");
}

export function cancelLoginSession(): Promise<string> {
  const session = activeSession;
  if (!session) {
    return Promise.resolve("No login is in progress.");
  }

  session.process.kill("SIGINT");
  return Promise.resolve("Cancelling Antigravity login...");
}

export function shutdownLoginSession(): void {
  const session = activeSession;
  if (!session) return;
  session.completed = true;
  session.process.kill("SIGTERM");
  finishSession();
}

export async function getLoginStatusMessage(): Promise<string> {
  const status = await getAntigravityAuthStatus();
  const lines = [`Antigravity: ${status.detail}`];

  if (activeSession) {
    lines.push("Antigravity login is currently in progress.");
    if (activeSession.url) {
      lines.push(activeSession.url);
    }
  }

  return lines.join("\n\n");
}
