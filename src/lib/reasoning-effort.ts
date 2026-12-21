import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "xhigh";

type AntigravitySettings = {
  reasoningEffort?: ReasoningEffort;
  voiceReplies?: boolean;
};

const writeQueues = new Map<string, Promise<void>>();

export function parseReasoningEffort(value: string): ReasoningEffort | null {
  const normalized = value.trim().toLowerCase().replaceAll("-", "");
  if (normalized === "xhigh" || normalized === "extra high" || normalized === "extrahigh")
    return "xhigh";
  return REASONING_EFFORTS.find((effort) => effort === normalized) ?? null;
}

function settingsPath(sharedFolderPath: string): string {
  return join(sharedFolderPath, "rachel-memory", "antigravity-settings.json");
}

async function readSettings(sharedFolderPath: string): Promise<AntigravitySettings> {
  const file = Bun.file(settingsPath(sharedFolderPath));
  if (!(await file.exists())) return {};

  try {
    const value: unknown = await file.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const raw = value as { reasoningEffort?: unknown; voiceReplies?: unknown };
    const settings: AntigravitySettings = {};
    if (typeof raw.reasoningEffort === "string") {
      const matched = REASONING_EFFORTS.find((effort) => effort === raw.reasoningEffort);
      if (matched) settings.reasoningEffort = matched;
    }
    if (typeof raw.voiceReplies === "boolean") {
      settings.voiceReplies = raw.voiceReplies;
    }
    return settings;
  } catch {
    return {};
  }
}

async function writeSettings(
  sharedFolderPath: string,
  patch: Partial<AntigravitySettings>,
): Promise<void> {
  const path = settingsPath(sharedFolderPath);
  const previous = writeQueues.get(path) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const temporaryPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
      const settings = await readSettings(sharedFolderPath);
      await mkdir(dirname(path), { recursive: true });
      await Bun.write(temporaryPath, JSON.stringify({ ...settings, ...patch }, null, 2));
      await rename(temporaryPath, path);
    });
  writeQueues.set(path, next);
  try {
    await next;
  } finally {
    if (writeQueues.get(path) === next) writeQueues.delete(path);
  }
}

export async function getReasoningEffort(
  sharedFolderPath: string,
  fallback?: string,
): Promise<ReasoningEffort> {
  const settings = await readSettings(sharedFolderPath);
  if (settings.reasoningEffort) return settings.reasoningEffort;
  return (fallback ? parseReasoningEffort(fallback) : null) ?? DEFAULT_REASONING_EFFORT;
}

export async function setReasoningEffort(
  sharedFolderPath: string,
  effort: ReasoningEffort,
): Promise<void> {
  await writeSettings(sharedFolderPath, { reasoningEffort: effort });
}

export async function getVoiceReplies(sharedFolderPath: string): Promise<boolean> {
  const settings = await readSettings(sharedFolderPath);
  return settings.voiceReplies ?? false;
}

export async function setVoiceReplies(sharedFolderPath: string, enabled: boolean): Promise<void> {
  await writeSettings(sharedFolderPath, { voiceReplies: enabled });
}
