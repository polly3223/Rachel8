import { errorMessage } from "../lib/errors.ts";
import { resolveCliPath } from "./cli-path.ts";

const ANTIGRAVITY_AUTH_FAILURE_RE =
  /authentication required|not (logged|signed) in|unauthenticated|please (log|sign) in/;

export class ProviderAuthError extends Error {
  constructor(detail?: string) {
    super(
      `Antigravity is logged out. Run /login to reconnect.${detail ? ` ${detail}` : ""}`.trim(),
    );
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

export function isAntigravityAuthFailure(error: unknown): boolean {
  if (error instanceof ProviderAuthError) {
    return true;
  }

  return ANTIGRAVITY_AUTH_FAILURE_RE.test(errorMessage(error).toLowerCase());
}

export async function getAntigravityAuthStatus(): Promise<{
  loggedIn: boolean;
  detail: string;
}> {
  const { exitCode, stdout, stderr } = await runCommand([await resolveCliPath(), "models"]);
  if (exitCode && !isAntigravityAuthFailure(`${stdout}${stderr}`)) {
    throw new Error("Antigravity model discovery failed");
  }
  return {
    loggedIn: exitCode === 0,
    detail: exitCode === 0 ? "Logged in" : "Not logged in",
  };
}
