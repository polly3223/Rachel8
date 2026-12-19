import { z } from "zod";

import { resolveCliPath } from "./cli-path.ts";

export const ANTIGRAVITY_QUOTA_TTL_MS = 60_000;
export const ANTIGRAVITY_QUOTA_TIMEOUT_MS = 10_000;
const STALE_FALLBACK_TTL_MS = 30_000;

export interface AntigravityQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingPercent: number;
  resetAt: number | null;
}

export interface AntigravityQuotaGroup {
  name: string;
  buckets: AntigravityQuotaBucket[];
}

export interface AntigravityQuotaSnapshot {
  groups: AntigravityQuotaGroup[];
  fetchedAt: number;
}

export interface UsageCliResult {
  exitCode: number;
  stdout: string;
}

export type UsageCliRunner = (command: string[], timeoutMs: number) => Promise<UsageCliResult>;

export interface FetchAntigravityQuotaOptions {
  cliPath?: string;
  timeoutMs?: number;
  runner?: UsageCliRunner;
  now?: () => number;
}

export interface CachedAntigravityQuotaOptions extends FetchAntigravityQuotaOptions {
  ttlMs?: number;
  cacheKey?: string;
}

const bucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  window: z.string().min(1),
  remaining_fraction: z.number().finite(),
  reset_time: z.string().nullable().optional(),
});

const groupSchema = z.object({
  name: z.string().min(1),
  buckets: z.array(bucketSchema),
});

const usageResponseSchema = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(groupSchema),
    }),
  }),
});

function toRemainingPercent(fraction: number): number {
  const clamped = Math.min(1, Math.max(0, fraction));
  return Math.round(clamped * 1000) / 10;
}

function parseResetTime(raw: string | null | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const epochMs = Date.parse(trimmed);
  return Number.isFinite(epochMs) ? epochMs : null;
}

async function runUsageCli(command: string[], timeoutMs: number): Promise<UsageCliResult> {
  const proc = Bun.spawn(command, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* Process already exited. */
    }
  }, timeoutMs);

  try {
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return timedOut ? { exitCode: -1, stdout: "" } : { exitCode, stdout };
  } finally {
    clearTimeout(timer);
  }
}

export function parseAntigravityUsageJson(
  stdout: string,
  fetchedAt: number,
): AntigravityQuotaSnapshot | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = usageResponseSchema.safeParse(raw);
  if (!parsed.success) return null;

  const groups: AntigravityQuotaGroup[] = parsed.data.command.data.groups.map((group) => ({
    name: group.name,
    buckets: group.buckets.map((bucket) => ({
      id: bucket.id,
      name: bucket.name,
      window: bucket.window,
      remainingPercent: toRemainingPercent(bucket.remaining_fraction),
      resetAt: parseResetTime(bucket.reset_time),
    })),
  }));

  return { groups, fetchedAt };
}

export async function fetchAntigravityQuota(
  options: FetchAntigravityQuotaOptions = {},
): Promise<AntigravityQuotaSnapshot | null> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? ANTIGRAVITY_QUOTA_TIMEOUT_MS;
  const runner = options.runner ?? runUsageCli;

  let cliPath: string;
  try {
    cliPath = options.cliPath?.trim() || (await resolveCliPath("antigravity"));
  } catch {
    return null;
  }

  let result: UsageCliResult;
  try {
    result = await runner([cliPath, "usage", "--json"], timeoutMs);
  } catch {
    return null;
  }

  if (result.exitCode !== 0) return null;
  return parseAntigravityUsageJson(result.stdout, now());
}

interface QuotaCacheEntry {
  value: AntigravityQuotaSnapshot | null;
  expiresAt: number;
  inflight: Promise<AntigravityQuotaSnapshot | null> | null;
}

const quotaCache = new Map<string, QuotaCacheEntry>();

export function invalidateAntigravityQuotaCache(cacheKey?: string): void {
  if (cacheKey) quotaCache.delete(cacheKey);
  else quotaCache.clear();
}

export function getCachedAntigravityQuota(
  options: CachedAntigravityQuotaOptions = {},
): Promise<AntigravityQuotaSnapshot | null> {
  const key = options.cacheKey ?? options.cliPath?.trim() ?? "default";
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? ANTIGRAVITY_QUOTA_TTL_MS;
  const current = now();
  const cached = quotaCache.get(key);

  if (cached && current < cached.expiresAt) return Promise.resolve(cached.value);
  if (cached && cached.inflight !== null) return cached.inflight;

  const inflight = fetchAntigravityQuota(options)
    .then((quota) => {
      if (quota) {
        quotaCache.set(key, { value: quota, expiresAt: now() + ttlMs, inflight: null });
        return quota;
      }
      const stale = quotaCache.get(key)?.value ?? null;
      quotaCache.set(key, {
        value: stale,
        expiresAt: now() + Math.min(ttlMs, STALE_FALLBACK_TTL_MS),
        inflight: null,
      });
      return stale;
    })
    .catch(() => {
      const stale = quotaCache.get(key)?.value ?? null;
      quotaCache.set(key, {
        value: stale,
        expiresAt: now() + Math.min(ttlMs, STALE_FALLBACK_TTL_MS),
        inflight: null,
      });
      return stale;
    });

  quotaCache.set(key, {
    value: cached?.value ?? null,
    expiresAt: cached?.expiresAt ?? 0,
    inflight,
  });
  return inflight;
}
