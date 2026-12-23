import { createHash } from "node:crypto";
import {
  chmodSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";

export const contentEtag = (content: string) =>
  createHash("sha256").update(content).digest("hex").slice(0, 32);

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export function readTextIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Replace a file atomically. Reads and writes are synchronous on purpose: a caller's
 * read-modify-write cannot interleave with another request in this process.
 */
export function replaceFile(path: string, content: string): void {
  let target = path;
  let mode = 0o600;
  try {
    target = realpathSync(path);
    mode = statSync(target).mode & 0o777;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, content, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, target);
}
