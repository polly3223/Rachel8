import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "xhigh";

type AntigravitySettings = {
  reasoningEffort?: ReasoningEffort;
};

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
    const effort = (value as AntigravitySettings).reasoningEffort;
    return effort && REASONING_EFFORTS.includes(effort) ? { reasoningEffort: effort } : {};
  } catch {
    return {};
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
  const path = settingsPath(sharedFolderPath);
  const temporaryPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const settings = await readSettings(sharedFolderPath);
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(temporaryPath, JSON.stringify({ ...settings, reasoningEffort: effort }, null, 2));
  await rename(temporaryPath, path);
}
