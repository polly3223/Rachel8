import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { env } from "../config/env.ts";
import { sendArtifact } from "./delivery.ts";

export const DEFAULT_ELEVENLABS_VOICE_ID = "cgSgspJ2msm6clMCkdW9";
export const DEFAULT_ELEVENLABS_MODEL_ID = "eleven_v4_turbo";
export const DEFAULT_ELEVENLABS_SPEED = 1.12;
export const ELEVENLABS_OUTPUT_FORMAT = "opus_48000_64";
export const ELEVENLABS_CHUNK_CHARS = 2_400;
export const ELEVENLABS_TIMEOUT_MS = 180_000;
export const ELEVENLABS_QUOTA_TTL_MS = 60_000;
export const ELEVENLABS_QUOTA_TIMEOUT_MS = 5_000;
const STALE_FALLBACK_TTL_MS = 30_000;
export const MAX_SPEAK_CHARS = 15_000;

const ITALIAN_HINT = /\b(il|la|le|gli|del|della|per|che|con|non|sono|nel|sul|alla|dei|degli)\b/i;
const INLINE_CODE_RE = /`([^`]+)`/g;
const BOLD_ASTERISK_RE = /\*\*([^*]+)\*\*/g;
const BOLD_UNDERSCORE_RE = /__([^_]+)__/g;
const TOK_PER_SEC_RE = /\btok\/(?:sec|s)\b/gi;
const CALL_PARENS_RE = /\b([A-Za-z_]\w*)\(\)/g;
const TICKET_ID_RE = /\b([A-Z]{2,5})-(\d{2,5})\b/g;
const WHITESPACE_SPLIT_RE = /(\s+)/;
const HYPHENATED_WORD_RE = /(?<=[A-Za-z]{2,})-(?=[A-Za-z]{2,})/g;
const MULTI_SPACE_RE = /[ \t]{2,}/g;

export function normalizeSpeechText(rawText: string): string {
  const tokUnit = ITALIAN_HINT.test(rawText) ? "token al secondo" : "tokens per second";
  return rawText
    .replace(INLINE_CODE_RE, "$1")
    .replace(BOLD_ASTERISK_RE, "$1")
    .replace(BOLD_UNDERSCORE_RE, "$1")
    .replace(TOK_PER_SEC_RE, tokUnit)
    .replace(CALL_PARENS_RE, "$1")
    .replace(TICKET_ID_RE, "$1 $2")
    .split(WHITESPACE_SPLIT_RE)
    .map((part) => (part.includes("://") ? part : part.replace(HYPHENATED_WORD_RE, " ")))
    .join("")
    .replace(MULTI_SPACE_RE, " ")
    .trim();
}

const vaultSchema = z.object({ api_key: z.string().min(1) });
const subscriptionSchema = z.object({
  tier: z.string().min(1).default("unknown"),
  status: z.string().min(1).default("unknown"),
  character_count: z.number().int().nonnegative(),
  character_limit: z.number().int().nonnegative(),
  next_character_count_reset_unix: z.number().int().positive().nullable().optional(),
  can_extend_character_limit: z.boolean().optional(),
});
const locatorSchema = z.object({
  pronunciation_dictionary_id: z.string().min(1),
  version_id: z.string().min(1),
});
const locatorFileSchema = z.union([locatorSchema, z.array(locatorSchema).max(3)]);

export type PronunciationDictionaryLocator = z.infer<typeof locatorSchema>;

export interface ElevenLabsQuota {
  tier: string;
  status: string;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  nextResetAt: number | null;
  canExtend: boolean;
  fetchedAt: number;
}

export function resolveElevenLabsModelId(
  explicit?: string,
  envModel = Bun.env["ELEVENLABS_MODEL_ID"],
): string {
  return explicit?.trim() || envModel?.trim() || DEFAULT_ELEVENLABS_MODEL_ID;
}

export async function loadPronunciationLocators(
  sharedDir = env.SHARED_FOLDER_PATH,
  envLocator = Bun.env["ELEVENLABS_PRONUNCIATION_DICTIONARY"],
): Promise<PronunciationDictionaryLocator[]> {
  const configured = envLocator?.trim();
  if (configured?.toLowerCase() === "none" || configured?.toLowerCase() === "off") return [];
  if (configured) {
    const [id, version] = configured.split(":").map((part) => part.trim());
    if (id && version) return [{ pronunciation_dictionary_id: id, version_id: version }];
  }
  const file = Bun.file(join(sharedDir, "voice", "pronunciation-locator.json"));
  if (!(await file.exists())) return [];
  const parsed = locatorFileSchema.safeParse(await file.json().catch(() => null));
  if (!parsed.success) return [];
  return Array.isArray(parsed.data) ? parsed.data : [parsed.data];
}

export async function loadElevenLabsKey(
  sharedDir = env.SHARED_FOLDER_PATH,
  envKey = Bun.env["ELEVENLABS_API_KEY"],
): Promise<string> {
  const configured = envKey?.trim();
  if (configured) return configured;
  const file = Bun.file(join(sharedDir, "vault", "elevenlabs.json"));
  if (await file.exists()) {
    const parsed = vaultSchema.safeParse(await file.json());
    if (parsed.success) return parsed.data.api_key.trim();
  }
  throw new Error(
    "ElevenLabs API key not configured (set ELEVENLABS_API_KEY or vault/elevenlabs.json)",
  );
}

export interface FetchQuotaOptions {
  apiKey?: string;
  sharedDir?: string;
  envKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export async function fetchElevenLabsQuota(
  options: FetchQuotaOptions = {},
): Promise<ElevenLabsQuota> {
  const apiKey =
    options.apiKey?.trim() || (await loadElevenLabsKey(options.sharedDir, options.envKey));
  const fetcher = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const response = await fetcher("https://api.elevenlabs.io/v1/user/subscription", {
    method: "GET",
    headers: { "xi-api-key": apiKey, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? ELEVENLABS_QUOTA_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 160);
    throw new Error(
      `ElevenLabs subscription check failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  const parsed = subscriptionSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Invalid ElevenLabs subscription response payload");
  }
  const used = parsed.data.character_count;
  const limit = parsed.data.character_limit;
  const remaining = Math.max(0, limit - used);
  const percentUsed = limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 0;
  const resetUnix = parsed.data.next_character_count_reset_unix;
  return {
    tier: parsed.data.tier,
    status: parsed.data.status,
    used,
    limit,
    remaining,
    percentUsed,
    nextResetAt: resetUnix ? resetUnix * 1000 : null,
    canExtend: Boolean(parsed.data.can_extend_character_limit),
    fetchedAt: now(),
  };
}

interface QuotaCacheEntry {
  value: ElevenLabsQuota | null;
  expiresAt: number;
  inflight: Promise<ElevenLabsQuota | null> | null;
  listeners: Set<() => void>;
}

const quotaCache = new Map<string, QuotaCacheEntry>();

function notifyQuotaListeners(listeners: Iterable<() => void>): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* Isolate listener failures from cache settlement. */
    }
  }
}

export function invalidateElevenLabsQuotaCache(sharedDir?: string): void {
  if (sharedDir) quotaCache.delete(sharedDir);
  else quotaCache.clear();
}

export interface CachedQuotaOptions extends FetchQuotaOptions {
  ttlMs?: number;
  staleWhileRevalidate?: boolean;
  onRefresh?: () => void;
}

async function resolveOptionalElevenLabsKey(
  options: CachedQuotaOptions,
  sharedDir: string,
): Promise<string | null> {
  try {
    return options.apiKey?.trim() || (await loadElevenLabsKey(sharedDir, options.envKey));
  } catch {
    return null;
  }
}

type QuotaFetchOutcome =
  { kind: "no_key" } | { kind: "ok"; quota: ElevenLabsQuota } | { kind: "error" };

async function runCachedElevenLabsFetch(
  options: CachedQuotaOptions,
  sharedDir: string,
  now: () => number,
): Promise<QuotaFetchOutcome> {
  const apiKey = await resolveOptionalElevenLabsKey(options, sharedDir);
  if (!apiKey) return { kind: "no_key" };
  try {
    const quota = await fetchElevenLabsQuota({ ...options, apiKey, sharedDir, now });
    return { kind: "ok", quota };
  } catch {
    return { kind: "error" };
  }
}

function finalizeElevenLabsQuota(
  sharedDir: string,
  entry: QuotaCacheEntry,
  outcome: QuotaFetchOutcome,
  now: () => number,
  ttlMs: number,
): ElevenLabsQuota | null {
  if (quotaCache.get(sharedDir) !== entry) {
    return outcome.kind === "ok" ? outcome.quota : null;
  }
  const pendingListeners = [...entry.listeners];
  entry.listeners.clear();
  if (outcome.kind === "no_key") {
    quotaCache.delete(sharedDir);
    if (entry.value !== null) notifyQuotaListeners(pendingListeners);
    return null;
  }
  const nextValue = outcome.kind === "ok" ? outcome.quota : entry.value;
  const nextExpiresAt =
    outcome.kind === "ok" ? now() + ttlMs : now() + Math.min(ttlMs, STALE_FALLBACK_TTL_MS);
  // Write updated entry BEFORE invoking listeners so listener -> getCachedElevenLabsQuota
  // hits the fresh expiresAt and never triggers a refresh loop even on repeated failures.
  quotaCache.set(sharedDir, {
    value: nextValue,
    expiresAt: nextExpiresAt,
    inflight: null,
    listeners: new Set(),
  });
  notifyQuotaListeners(pendingListeners);
  return nextValue;
}

function resolveExistingElevenLabsQuota(
  cached: QuotaCacheEntry | undefined,
  current: number,
  options: CachedQuotaOptions,
): Promise<ElevenLabsQuota | null> | null {
  if (!cached) return null;
  if (current < cached.expiresAt) return Promise.resolve(cached.value);
  if (cached.inflight === null) return null;
  if (options.onRefresh) cached.listeners.add(options.onRefresh);
  return options.staleWhileRevalidate ? Promise.resolve(cached.value) : cached.inflight;
}

function createPendingElevenLabsEntry(
  cached: QuotaCacheEntry | undefined,
  onRefresh?: () => void,
): QuotaCacheEntry {
  const listeners = new Set<() => void>();
  if (onRefresh) listeners.add(onRefresh);
  return {
    value: cached?.value ?? null,
    expiresAt: cached?.expiresAt ?? 0,
    inflight: null,
    listeners,
  };
}

export function getCachedElevenLabsQuota(
  options: CachedQuotaOptions = {},
): Promise<ElevenLabsQuota | null> {
  const sharedDir = options.sharedDir ?? env.SHARED_FOLDER_PATH;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? ELEVENLABS_QUOTA_TTL_MS;
  const cached = quotaCache.get(sharedDir);

  const existing = resolveExistingElevenLabsQuota(cached, now(), options);
  if (existing) return existing;

  const entry = createPendingElevenLabsEntry(cached, options.onRefresh);
  const inflight = runCachedElevenLabsFetch(options, sharedDir, now).then(
    (outcome) => finalizeElevenLabsQuota(sharedDir, entry, outcome, now, ttlMs),
    () => finalizeElevenLabsQuota(sharedDir, entry, { kind: "error" }, now, ttlMs),
  );
  entry.inflight = inflight;
  quotaCache.set(sharedDir, entry);
  return options.staleWhileRevalidate ? Promise.resolve(entry.value) : inflight;
}

export function resolveSpeed(
  explicit?: number,
  envSpeed = Bun.env["ELEVENLABS_VOICE_SPEED"],
): number {
  const value = explicit ?? (envSpeed?.trim() ? Number(envSpeed) : DEFAULT_ELEVENLABS_SPEED);
  if (!Number.isFinite(value) || value < 0.7 || value > 1.2) {
    throw new Error(`Invalid ElevenLabs voice speed (${value}); expected 0.7..1.2`);
  }
  return value;
}

export async function resolveAmbientPath(
  sharedDir = env.SHARED_FOLDER_PATH,
  envPath = Bun.env["ELEVENLABS_AMBIENT_PATH"],
): Promise<string | null> {
  const configured = envPath?.trim();
  if (configured?.toLowerCase() === "none" || configured?.toLowerCase() === "off") return null;
  const candidate = configured || join(sharedDir, "voice", "ambient-office.mp3");
  return (await Bun.file(candidate).exists()) ? candidate : null;
}

export function splitSpeechChunks(text: string, maxChars = ELEVENLABS_CHUNK_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxChars) {
    const slice = rest.slice(0, maxChars);
    const minBreak = Math.floor(maxChars * 0.45);
    const para = slice.lastIndexOf("\n\n");
    const sentence = Math.max(
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
      slice.lastIndexOf("\n"),
    );
    const space = slice.lastIndexOf(" ");
    let cut = maxChars;
    if (para >= minBreak) cut = para + 2;
    else if (sentence >= minBreak) cut = sentence + 1;
    else if (space >= minBreak) cut = space + 1;
    const head = rest.slice(0, cut).trim();
    if (head) chunks.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export async function renderVoiceTrack(
  chunkPaths: string[],
  ambientPath: string | null,
  outputPath: string,
): Promise<boolean> {
  if (chunkPaths.length === 0) return false;
  const args = ["ffmpeg", "-y", "-v", "error"];
  for (const path of chunkPaths) args.push("-i", path);
  const filters: string[] = [];
  let voiceLabel = "0:a";
  if (chunkPaths.length > 1) {
    const inputs = chunkPaths.map((_, i) => `[${i}:a]`).join("");
    filters.push(`${inputs}concat=n=${chunkPaths.length}:v=0:a=1[raw]`);
    voiceLabel = "raw";
  }
  let mapLabel = `[${voiceLabel}]`;
  if (ambientPath) {
    const offset = (Math.random() * 10).toFixed(2);
    const ambIdx = chunkPaths.length;
    args.push("-stream_loop", "-1", "-ss", offset, "-i", ambientPath);
    filters.push(
      `[${ambIdx}:a]highpass=f=90,lowpass=f=4500,volume=+18.0dB,afade=t=in:d=0.15[amb]`,
      `[${voiceLabel}]adelay=180|180,apad=pad_dur=0.25[v]`,
      "[v][amb]amix=inputs=2:duration=first:normalize=0[out]",
    );
    mapLabel = "[out]";
  }
  if (filters.length > 0) args.push("-filter_complex", filters.join(";"));
  args.push(
    "-map",
    filters.length > 0 ? mapLabel : "0:a",
    "-c:a",
    "libopus",
    "-b:a",
    "64k",
    "-ar",
    "48000",
    "-ac",
    "1",
    outputPath,
  );
  const proc = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
  return (await proc.exited) === 0 && (await Bun.file(outputPath).exists());
}

export function mixAmbientAudio(
  rawVoicePath: string,
  ambientPath: string,
  outputPath: string,
): Promise<boolean> {
  return renderVoiceTrack([rawVoicePath], ambientPath, outputPath);
}

export interface SynthesizeOptions {
  voiceId?: string;
  modelId?: string;
  speed?: number;
  pronunciationLocators?: PronunciationDictionaryLocator[];
  previousRequestIds?: string[];
  chunkChars?: number;
  timeoutMs?: number;
  apiKey?: string;
  sharedDir?: string;
  fetchImpl?: typeof fetch;
}

export interface SynthesizedSpeech {
  audio: Uint8Array;
  requestId: string | null;
  voiceId: string;
  modelId: string;
  speed: number;
  characters: number;
  creditsUsed: number | null;
}

export interface SynthesizedSpeechChunks {
  chunks: Uint8Array[];
  voiceId: string;
  modelId: string;
  speed: number;
  characters: number;
  creditsUsed: number | null;
}

function validateSpeechText(rawText: string): string {
  const text = normalizeSpeechText(rawText);
  if (!text) throw new Error("Speech text cannot be empty");
  if (text.length > MAX_SPEAK_CHARS) {
    throw new Error(`Speech text exceeds ${MAX_SPEAK_CHARS} characters (${text.length})`);
  }
  return text;
}

function buildSpeechPayload(
  text: string,
  modelId: string,
  speed: number,
  locators: PronunciationDictionaryLocator[],
  previousRequestIds?: string[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = { text, model_id: modelId, voice_settings: { speed } };
  if (locators.length > 0) payload["pronunciation_dictionary_locators"] = locators;
  const prevIds = (previousRequestIds ?? []).filter(Boolean).slice(-3);
  if (prevIds.length > 0 && modelId !== "eleven_v3") payload["previous_request_ids"] = prevIds;
  return payload;
}

async function resolveSpeechRequest(rawText: string, options: SynthesizeOptions) {
  const text = validateSpeechText(rawText);
  const apiKey = options.apiKey?.trim() || (await loadElevenLabsKey(options.sharedDir));
  const voiceId =
    options.voiceId?.trim() ||
    Bun.env["ELEVENLABS_VOICE_ID"]?.trim() ||
    DEFAULT_ELEVENLABS_VOICE_ID;
  const modelId = resolveElevenLabsModelId(options.modelId);
  const speed = resolveSpeed(options.speed);
  const locators =
    options.pronunciationLocators ?? (await loadPronunciationLocators(options.sharedDir));
  const payload = buildSpeechPayload(text, modelId, speed, locators, options.previousRequestIds);
  return { text, apiKey, voiceId, modelId, speed, payload };
}

export async function synthesizeSpeech(
  rawText: string,
  options: SynthesizeOptions = {},
): Promise<SynthesizedSpeech> {
  const { text, apiKey, voiceId, modelId, speed, payload } = await resolveSpeechRequest(
    rawText,
    options,
  );
  const fetcher = options.fetchImpl ?? fetch;

  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`;
  const response = await fetcher(url, {
    method: "POST",
    headers: {
      "xi-api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "audio/opus",
    },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? ELEVENLABS_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(
      `ElevenLabs TTS failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  const audio = new Uint8Array(await response.arrayBuffer());
  if (audio.byteLength < 16) throw new Error("ElevenLabs returned empty audio");
  const costHeader = response.headers.get("character-cost");
  const parsedCost = costHeader === null ? Number.NaN : Number(costHeader);
  const creditsUsed = Number.isFinite(parsedCost) ? parsedCost : null;
  const requestId = response.headers.get("request-id")?.trim() || null;
  return { audio, requestId, voiceId, modelId, speed, characters: text.length, creditsUsed };
}

export async function synthesizeSpeechChunks(
  rawText: string,
  options: SynthesizeOptions = {},
): Promise<SynthesizedSpeechChunks> {
  const text = validateSpeechText(rawText);
  const parts = splitSpeechChunks(text, options.chunkChars ?? ELEVENLABS_CHUNK_CHARS);
  const chunks: Uint8Array[] = [];
  const requestIds: string[] = [];
  let totalCredits = 0;
  let hasCredits = false;
  let meta: Pick<SynthesizedSpeech, "voiceId" | "modelId" | "speed"> | null = null;

  for (const part of parts) {
    const res = await synthesizeSpeech(part, {
      ...options,
      previousRequestIds: requestIds.slice(-3),
    });
    chunks.push(res.audio);
    if (res.requestId) requestIds.push(res.requestId);
    if (res.creditsUsed !== null) {
      totalCredits += res.creditsUsed;
      hasCredits = true;
    }
    meta ??= { voiceId: res.voiceId, modelId: res.modelId, speed: res.speed };
  }

  if (!meta) throw new Error("No speech chunks were synthesized");
  return {
    chunks,
    voiceId: meta.voiceId,
    modelId: meta.modelId,
    speed: meta.speed,
    characters: text.length,
    creditsUsed: hasCredits ? totalCredits : null,
  };
}

async function materializeVoiceFile(
  chunks: Uint8Array[],
  dir: string,
  id: string,
  finalPath: string,
  ambientPath: string | null,
): Promise<{ deliveredPath: string; ambientMixed: boolean }> {
  const singleChunk = chunks.length === 1 ? chunks[0] : undefined;
  if (singleChunk && !ambientPath) {
    await Bun.write(finalPath, singleChunk);
    return { deliveredPath: finalPath, ambientMixed: false };
  }

  const tempPaths: string[] = [];
  let deliveredPath = finalPath;
  let ambientMixed = false;
  try {
    for (const [index, chunk] of chunks.entries()) {
      const chunkPath = join(dir, `voice-${id}-chunk-${index}.ogg`);
      await Bun.write(chunkPath, chunk);
      tempPaths.push(chunkPath);
    }
    if (ambientPath) {
      ambientMixed = await renderVoiceTrack(tempPaths, ambientPath, finalPath).catch(() => false);
    }
    if (!ambientMixed) {
      if (tempPaths.length === 1) {
        deliveredPath = tempPaths.pop() ?? finalPath;
      } else {
        const joined = await renderVoiceTrack(tempPaths, null, finalPath).catch(() => false);
        if (!joined) throw new Error("Failed to concatenate synthesized voice chunks with ffmpeg");
      }
    }
    return { deliveredPath, ambientMixed };
  } finally {
    await Promise.all(tempPaths.map((p) => unlink(p).catch(() => undefined)));
  }
}

export async function speakToOwner(
  text: string,
  options: { caption?: string; voiceId?: string; modelId?: string; speed?: number } = {},
) {
  const result = await synthesizeSpeechChunks(text, {
    voiceId: options.voiceId,
    modelId: options.modelId,
    speed: options.speed,
  });
  const dir = join(env.SHARED_FOLDER_PATH, "telegram-files");
  await mkdir(dir, { recursive: true });
  const id = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const finalPath = join(dir, `voice-${id}.ogg`);
  const ambientPath = await resolveAmbientPath();
  const { deliveredPath, ambientMixed } = await materializeVoiceFile(
    result.chunks,
    dir,
    id,
    finalPath,
    ambientPath,
  );

  const messageId = await sendArtifact(env.OWNER_TELEGRAM_USER_ID, deliveredPath, options.caption);
  invalidateElevenLabsQuotaCache(env.SHARED_FOLDER_PATH);
  return {
    messageId,
    path: deliveredPath,
    voiceId: result.voiceId,
    modelId: result.modelId,
    speed: result.speed,
    ambientMixed,
    chunks: result.chunks.length,
    characters: result.characters,
    creditsUsed: result.creditsUsed,
  };
}
