import { env } from "../config/env.ts";
import { errorMessage } from "../lib/errors.ts";
import { resolveCliPath } from "./cli-path.ts";
import { type AIProvider, formatProviderName } from "./provider.ts";

const ANTIGRAVITY_AUTH_FAILURE_RE =
  /authentication required|not (logged|signed) in|unauthenticated|please (log|sign) in/;

class CommandFailure extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;

  constructor(message: string, stdout: string, stderr: string, exitCode: number) {
    super(message);
    this.stdout = stdout;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export class ProviderAuthError extends Error {
  readonly provider: AIProvider;

  constructor(provider: AIProvider, detail?: string) {
    const providerName = formatProviderName(provider);
    super(
      `${providerName} is logged out. Run /login to reconnect.${detail ? ` ${detail}` : ""}`.trim(),
    );
    this.provider = provider;
  }
}

async function runCommand(
  cmd: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
}

async function runCommandOrThrow(cmd: string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await runCommand(cmd);

  if (exitCode !== 0) {
    const detail = [stdout, stderr].filter(Boolean).join("\n").trim();
    throw new CommandFailure(detail || `${cmd.join(" ")} failed`, stdout, stderr, exitCode);
  }

  return stdout;
}

async function assertClaudeAuthenticated(): Promise<void> {
  try {
    const claude = await resolveCliPath("claudecode");
    const stdout = await runCommandOrThrow([claude, "auth", "status"]);
    const parsed = JSON.parse(stdout) as { loggedIn?: boolean };
    if (!parsed.loggedIn) {
      throw new ProviderAuthError("claudecode");
    }
  } catch (error) {
    if (error instanceof ProviderAuthError) {
      throw error;
    }

    const msg = errorMessage(error).toLowerCase();
    if (msg.includes("not logged in") || msg.includes("run /login")) {
      throw new ProviderAuthError("claudecode");
    }

    throw error;
  }
}

async function assertCodexAuthenticated(): Promise<void> {
  const codex = await resolveCliPath("codex");
  const { stdout, stderr, exitCode } = await runCommand([codex, "login", "status"]);
  const combined = `${stdout}\n${stderr}`.toLowerCase();

  if (exitCode !== 0 || combined.includes("not logged in")) {
    throw new ProviderAuthError("codex");
  }
}

export async function assertProviderAuthenticated(
  provider: AIProvider = env.AI_PROVIDER,
): Promise<void> {
  if (provider === "claudecode") {
    await assertClaudeAuthenticated();
    return;
  }

  // ACP authenticates during session creation. Avoid a separate network probe each turn.
  if (provider === "codex") await assertCodexAuthenticated();
}

export function isProviderAuthFailure(provider: AIProvider, error: unknown): boolean {
  if (error instanceof ProviderAuthError) {
    return true;
  }

  const msg = errorMessage(error).toLowerCase();
  if (provider === "antigravity") return ANTIGRAVITY_AUTH_FAILURE_RE.test(msg);

  if (provider === "claudecode") {
    return msg.includes("not logged in") || msg.includes("run /login");
  }

  return (
    msg.includes("not logged in") ||
    msg.includes("401 unauthorized") ||
    msg.includes("missing bearer or basic authentication")
  );
}

async function getClaudeAuthStatus(): Promise<{
  provider: AIProvider;
  loggedIn: boolean;
  detail: string;
}> {
  const claude = await resolveCliPath("claudecode");
  const { stdout, stderr, exitCode } = await runCommand([claude, "auth", "status"]);
  const detail = (stdout || stderr).trim();
  if (exitCode !== 0) {
    return { provider: "claudecode", loggedIn: false, detail };
  }
  try {
    const parsed = JSON.parse(stdout) as { loggedIn?: boolean; email?: string };
    const suffix = parsed.email ? ` (${parsed.email})` : "";
    return {
      provider: "claudecode",
      loggedIn: parsed.loggedIn === true,
      detail: parsed.loggedIn === true ? `Logged in${suffix}` : "Not logged in",
    };
  } catch {
    return {
      provider: "claudecode",
      loggedIn: !detail.toLowerCase().includes("not logged in"),
      detail,
    };
  }
}

export async function getProviderAuthStatus(
  provider: AIProvider = env.AI_PROVIDER,
): Promise<{ provider: AIProvider; loggedIn: boolean; detail: string }> {
  if (provider === "antigravity") {
    const { exitCode, stdout, stderr } = await runCommand([
      await resolveCliPath(provider),
      "models",
    ]);
    if (exitCode && !isProviderAuthFailure(provider, `${stdout}${stderr}`))
      throw new Error("Antigravity model discovery failed");
    return {
      provider,
      loggedIn: exitCode === 0,
      detail: exitCode === 0 ? "Logged in" : "Not logged in",
    };
  }
  if (provider === "claudecode") return getClaudeAuthStatus();

  const codex = await resolveCliPath("codex");
  const { stdout, stderr, exitCode } = await runCommand([codex, "login", "status"]);
  const detail = (stdout || stderr).trim();
  return {
    provider,
    loggedIn: exitCode === 0 && !detail.toLowerCase().includes("not logged in"),
    detail,
  };
}
