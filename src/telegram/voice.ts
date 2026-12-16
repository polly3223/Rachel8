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
export const MAX_SPEAK_CHARS = 15_000;

const ITALIAN_HINT = /\b(il|la|le|gli|del|della|per|che|con|non|sono|nel|sul|alla|dei|degli)\b/i;

export function normalizeSpeechText(rawText: string): string {
  const tokUnit = ITALIAN_HINT.test(rawText) ? "token al secondo" : "tokens per second";
  return rawText
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\btok\/(?:sec|s)\b/gi, tokUnit)
    .replace(/\b([A-Za-z_]\w*)\(\)/g, "$1")
    .replace(/\b([A-Z]{2,5})-(\d{2,5})\b/g, "$1 $2")
    .split(/(\s+)/)
    .map((part) =>
      part.includes("://") ? part : part.replace(/(?<=[A-Za-z]{2,})-(?=[A-Za-z]{2,})/g, " "),
    )
    .join("")
    .replace(/[ \t]{2,}/g, " ")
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
}

const quotaCache = new Map<string, QuotaCacheEntry>();

export function invalidateElevenLabsQuotaCache(sharedDir?: string): void {
  if (sharedDir) quotaCache.delete(sharedDir);
  else quotaCache.clear();
}

export interface CachedQuotaOptions extends FetchQuotaOptions {
  ttlMs?: number;
}

export async function getCachedElevenLabsQuota(
  options: CachedQuotaOptions = {},
): Promise<ElevenLabsQuota | null> {
  const sharedDir = options.sharedDir ?? env.SHARED_FOLDER_PATH;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? ELEVENLABS_QUOTA_TTL_MS;
  const current = now();
  const cached = quotaCache.get(sharedDir);
  if (cached && current < cached.expiresAt) return cached.value;
  if (cached?.inflight) return cached.inflight;

  let apiKey: string;
  try {
    apiKey = options.apiKey?.trim() || (await loadElevenLabsKey(sharedDir, options.envKey));
  } catch {
    return null;
  }

  const inflight = fetchElevenLabsQuota({ ...options, apiKey, sharedDir, now })
    .then((quota) => {
      quotaCache.set(sharedDir, { value: quota, expiresAt: now() + ttlMs, inflight: null });
      return quota;
    })
    .catch(() => {
      const stale = quotaCache.get(sharedDir)?.value ?? null;
      quotaCache.set(sharedDir, {
        value: stale,
        expiresAt: now() + Math.min(ttlMs, 30_000),
        inflight: null,
      });
      return stale;
    });

  quotaCache.set(sharedDir, {
    value: cached?.value ?? null,
    expiresAt: cached?.expiresAt ?? 0,
    inflight,
  });
  return inflight;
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
      `[v][amb]amix=inputs=2:duration=first:normalize=0[out]`,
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

export async function mixAmbientAudio(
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

export async function synthesizeSpeech(
  rawText: string,
  options: SynthesizeOptions = {},
): Promise<SynthesizedSpeech> {
  const text = normalizeSpeechText(rawText);
  if (!text) throw new Error("Speech text cannot be empty");
  if (text.length > MAX_SPEAK_CHARS) {
    throw new Error(`Speech text exceeds ${MAX_SPEAK_CHARS} characters (${text.length})`);
  }
  const apiKey = options.apiKey?.trim() || (await loadElevenLabsKey(options.sharedDir));
  const voiceId =
    options.voiceId?.trim() || Bun.env["ELEVENLABS_VOICE_ID"]?.trim() || DEFAULT_ELEVENLABS_VOICE_ID;
  const modelId = resolveElevenLabsModelId(options.modelId);
  const speed = resolveSpeed(options.speed);
  const locators =
    options.pronunciationLocators ?? (await loadPronunciationLocators(options.sharedDir));
  const fetcher = options.fetchImpl ?? fetch;

  const payload: Record<string, unknown> = { text, model_id: modelId, voice_settings: { speed } };
  if (locators.length > 0) payload["pronunciation_dictionary_locators"] = locators;
  const prevIds = (options.previousRequestIds ?? []).filter(Boolean).slice(-3);
  if (prevIds.length > 0 && modelId !== "eleven_v3") payload["previous_request_ids"] = prevIds;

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
    throw new Error(`ElevenLabs TTS failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const audio = new Uint8Array(await response.arrayBuffer());
  if (audio.byteLength < 16) throw new Error("ElevenLabs returned empty audio");
  const costHeader = response.headers.get("character-cost");
  const parsedCost = costHeader !== null ? Number(costHeader) : Number.NaN;
  const creditsUsed = Number.isFinite(parsedCost) ? parsedCost : null;
  const requestId = response.headers.get("request-id")?.trim() || null;
  return { audio, requestId, voiceId, modelId, speed, characters: text.length, creditsUsed };
}

export async function synthesizeSpeechChunks(
  rawText: string,
  options: SynthesizeOptions = {},
): Promise<SynthesizedSpeechChunks> {
  const text = normalizeSpeechText(rawText);
  if (!text) throw new Error("Speech text cannot be empty");
  if (text.length > MAX_SPEAK_CHARS) {
    throw new Error(`Speech text exceeds ${MAX_SPEAK_CHARS} characters (${text.length})`);
  }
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

  return {
    chunks,
    voiceId: meta!.voiceId,
    modelId: meta!.modelId,
    speed: meta!.speed,
    characters: text.length,
    creditsUsed: hasCredits ? totalCredits : null,
  };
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
  const tempPaths: string[] = [];
  let deliveredPath = finalPath;
  let ambientMixed = false;

  try {
    if (result.chunks.length === 1 && !ambientPath) {
      await Bun.write(finalPath, result.chunks[0]!);
    } else {
      for (let i = 0; i < result.chunks.length; i++) {
        const chunkPath = join(dir, `voice-${id}-chunk-${i}.ogg`);
        await Bun.write(chunkPath, result.chunks[i]!);
        tempPaths.push(chunkPath);
      }
      if (ambientPath) {
        ambientMixed = await renderVoiceTrack(tempPaths, ambientPath, finalPath).catch(() => false);
      }
      if (!ambientMixed) {
        if (tempPaths.length === 1) {
          deliveredPath = tempPaths.pop()!;
        } else {
          const joined = await renderVoiceTrack(tempPaths, null, finalPath).catch(() => false);
          if (!joined) throw new Error("Failed to concatenate synthesized voice chunks with ffmpeg");
        }
      }
    }
  } finally {
    await Promise.all(tempPaths.map((p) => unlink(p).catch(() => {})));
  }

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
