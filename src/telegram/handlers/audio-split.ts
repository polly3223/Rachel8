import { readdir, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { logger } from "../../lib/logger.ts";

export const AUDIO_SPLIT_SEGMENT_SECONDS = 600;
const DEFAULT_SPLIT_TIMEOUT_MS = 120_000;
const PART_INDEX_RE = /^(\d+)\.ogg$/;

export interface SplitAudioOptions {
  segmentSeconds?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  ffmpegPath?: string;
}

async function listPartFiles(dir: string, prefix: string): Promise<string[]> {
  const entries = await readdir(dir);
  const indexed: { index: number; path: string }[] = [];
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const match = PART_INDEX_RE.exec(name.slice(prefix.length));
    if (!match?.[1]) continue;
    indexed.push({ index: Number.parseInt(match[1], 10), path: join(dir, name) });
  }
  indexed.sort((a, b) => a.index - b.index);
  return indexed.map((entry) => entry.path);
}

async function removePartFiles(dir: string, prefix: string): Promise<void> {
  const parts = await listPartFiles(dir, prefix).catch(() => [] as string[]);
  await Promise.all(parts.map((part) => rm(part, { force: true }).catch(() => undefined)));
}

function buildSplitArgs(
  ffmpegPath: string,
  filePath: string,
  pattern: string,
  segmentSeconds: number,
): string[] {
  return [
    ffmpegPath,
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-y",
    "-i",
    filePath,
    "-vn",
    "-ac",
    "1",
    "-c:a",
    "libopus",
    "-b:a",
    "32k",
    "-f",
    "segment",
    "-segment_time",
    String(segmentSeconds),
    "-segment_start_number",
    "1",
    "-reset_timestamps",
    "1",
    pattern,
  ];
}

async function runFfmpeg(
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stderr: string; timedOut: boolean }> {
  signal?.throwIfAborted();
  const proc = Bun.spawn(args, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  let timedOut = false;
  const onAbort = () => {
    proc.kill();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    return { exitCode, stderr: stderr.trim(), timedOut };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function assertSplitResult(
  result: { exitCode: number; stderr: string; timedOut: boolean },
  dir: string,
  prefix: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    await removePartFiles(dir, prefix);
    signal.throwIfAborted();
  }
  if (result.timedOut) {
    await removePartFiles(dir, prefix);
    throw new Error(`ffmpeg audio split timed out after ${timeoutMs}ms`);
  }
  if (result.exitCode !== 0) {
    await removePartFiles(dir, prefix);
    throw new Error(
      `ffmpeg audio split failed (exit ${result.exitCode})${result.stderr ? `: ${result.stderr}` : ""}`,
    );
  }
}

export async function splitAudioFile(
  filePath: string,
  options: SplitAudioOptions = {},
): Promise<string[]> {
  const {
    segmentSeconds = AUDIO_SPLIT_SEGMENT_SECONDS,
    signal,
    timeoutMs = DEFAULT_SPLIT_TIMEOUT_MS,
    ffmpegPath = "ffmpeg",
  } = options;
  signal?.throwIfAborted();

  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) {
    throw new Error(`Invalid audio segment duration: ${segmentSeconds}`);
  }
  if (!(await Bun.file(filePath).exists())) {
    throw new Error(`Audio file not found: ${filePath}`);
  }

  const dir = dirname(filePath);
  const stem = basename(filePath, extname(filePath)) || "audio";
  const prefix = `${stem}-part-`;
  const pattern = `${join(dir, prefix).replaceAll("%", "%%")}%02d.ogg`;

  await removePartFiles(dir, prefix);
  const startedAt = Date.now();
  const args = buildSplitArgs(ffmpegPath, filePath, pattern, segmentSeconds);

  let result: { exitCode: number; stderr: string; timedOut: boolean };
  try {
    result = await runFfmpeg(args, timeoutMs, signal);
  } catch (error) {
    await removePartFiles(dir, prefix);
    throw error;
  }

  await assertSplitResult(result, dir, prefix, timeoutMs, signal);

  const parts = await listPartFiles(dir, prefix);
  if (parts.length === 0) {
    throw new Error("ffmpeg audio split produced no output parts");
  }

  logger.info("Split long audio attachment into Opus parts", {
    filePath,
    parts: parts.length,
    segmentSeconds,
    elapsedMs: Date.now() - startedAt,
  });
  return parts;
}
