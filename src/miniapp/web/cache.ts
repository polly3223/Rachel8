import type { CanvasSummary, HubSnapshot } from "../types.ts";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CachedCanvasEntry {
  canvas: CanvasSummary;
  html: string;
}

export const SNAPSHOT_CACHE_KEY = "rachel-hub:snapshot-v1";
export const CANVAS_CACHE_KEY = "rachel-hub:canvas-v1";

const VALID_RUNNING_KINDS = new Set(["chat", "task", "worker"]);
const VALID_RUN_KINDS = new Set(["task", "telegram"]);
const VALID_CONNECTOR_TYPES = new Set(["http", "fluso", "preset"]);
const VALID_CONNECTOR_STATES = new Set(["connected", "pending", "setup", "disabled"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function isValidCanvasSummary(value: unknown): value is CanvasSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value["title"] === "string" &&
    typeof value["subtitle"] === "string" &&
    isFiniteNumber(value["updatedAt"]) &&
    isFiniteNumber(value["sizeBytes"]) &&
    typeof value["revision"] === "string" &&
    value["revision"].length > 0
  );
}

function isValidTodoData(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value["lastUpdated"] !== "string" || !isFiniteNumber(value["openCount"])) return false;
  if (!(Array.isArray(value["sections"]) && isStringArray(value["recentDone"]))) return false;
  return value["sections"].every(
    (section) =>
      isRecord(section) && typeof section["title"] === "string" && isStringArray(section["items"]),
  );
}

function isValidQuotaBucket(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value["id"] === "string" &&
    typeof value["name"] === "string" &&
    typeof value["window"] === "string" &&
    isFiniteNumber(value["remainingPercent"]) &&
    isNullableFiniteNumber(value["resetAt"])
  );
}

function isValidAntigravityQuota(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (!(Array.isArray(value["groups"]) && isNullableFiniteNumber(value["fetchedAt"]))) return false;
  return value["groups"].every(
    (group) =>
      isRecord(group) &&
      typeof group["name"] === "string" &&
      Array.isArray(group["buckets"]) &&
      group["buckets"].every(isValidQuotaBucket),
  );
}

function isValidVoiceQuota(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  return (
    typeof value["tier"] === "string" &&
    typeof value["status"] === "string" &&
    isFiniteNumber(value["used"]) &&
    isFiniteNumber(value["limit"]) &&
    isFiniteNumber(value["remaining"]) &&
    isFiniteNumber(value["percentUsed"]) &&
    isNullableFiniteNumber(value["nextResetAt"]) &&
    typeof value["canExtend"] === "boolean"
  );
}

function isValidVoiceStatus(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value["provider"] === "elevenlabs" &&
    typeof value["model"] === "string" &&
    isValidVoiceQuota(value["quota"]) &&
    isNullableFiniteNumber(value["fetchedAt"])
  );
}

function isValidRunningItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value["id"] === "string" &&
    typeof value["kind"] === "string" &&
    VALID_RUNNING_KINDS.has(value["kind"]) &&
    isFiniteNumber(value["runId"]) &&
    typeof value["label"] === "string" &&
    typeof value["state"] === "string" &&
    typeof value["activity"] === "string" &&
    isFiniteNumber(value["createdAt"]) &&
    isNullableFiniteNumber(value["startedAt"]) &&
    isNullableFiniteNumber(value["workerId"]) &&
    isNullableFiniteNumber(value["turns"]) &&
    isNullableFiniteNumber(value["maxTurns"]) &&
    typeof value["stopped"] === "boolean"
  );
}

function isValidRunSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value["id"]) &&
    typeof value["kind"] === "string" &&
    VALID_RUN_KINDS.has(value["kind"]) &&
    typeof value["key"] === "string" &&
    typeof value["state"] === "string" &&
    typeof value["activity"] === "string" &&
    isFiniteNumber(value["createdAt"]) &&
    isNullableFiniteNumber(value["startedAt"]) &&
    isNullableFiniteNumber(value["workerId"])
  );
}

function isValidTaskSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value["id"]) &&
    typeof value["name"] === "string" &&
    typeof value["type"] === "string" &&
    (value["cron"] === null || typeof value["cron"] === "string") &&
    typeof value["timezone"] === "string" &&
    isFiniteNumber(value["nextRun"])
  );
}

function isValidConnectorSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value["name"] === "string" &&
    typeof value["type"] === "string" &&
    VALID_CONNECTOR_TYPES.has(value["type"]) &&
    typeof value["state"] === "string" &&
    VALID_CONNECTOR_STATES.has(value["state"]) &&
    typeof value["detail"] === "string"
  );
}

function isValidHubStatus(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value["provider"] === "antigravity" &&
    typeof value["model"] === "string" &&
    typeof value["effort"] === "string" &&
    typeof value["voiceReplies"] === "boolean" &&
    isValidAntigravityQuota(value["antigravityQuota"]) &&
    isValidVoiceStatus(value["voice"]) &&
    Array.isArray(value["running"]) &&
    value["running"].every(isValidRunningItem) &&
    Array.isArray(value["recentRuns"]) &&
    value["recentRuns"].every(isValidRunSummary) &&
    Array.isArray(value["tasks"]) &&
    value["tasks"].every(isValidTaskSummary) &&
    Array.isArray(value["connectors"]) &&
    value["connectors"].every(isValidConnectorSummary)
  );
}

export function isValidHubSnapshot(value: unknown): value is HubSnapshot {
  if (!isRecord(value)) return false;
  const canvas = value["canvas"];
  return (
    isValidTodoData(value["todos"]) &&
    isValidHubStatus(value["status"]) &&
    (canvas === null || isValidCanvasSummary(canvas)) &&
    isFiniteNumber(value["generatedAt"])
  );
}

export function isValidCachedCanvasEntry(value: unknown): value is CachedCanvasEntry {
  if (!isRecord(value)) return false;
  return isValidCanvasSummary(value["canvas"]) && typeof value["html"] === "string";
}

function safeRemove(storage: StorageLike | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    /* Ignore restricted WebView storage contexts. */
  }
}

export function readCachedSnapshot(storage: StorageLike | null): HubSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SNAPSHOT_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (isValidHubSnapshot(parsed)) return parsed;
    safeRemove(storage, SNAPSHOT_CACHE_KEY);
    return null;
  } catch {
    safeRemove(storage, SNAPSHOT_CACHE_KEY);
    return null;
  }
}

export function writeCachedSnapshot(storage: StorageLike | null, snapshot: HubSnapshot): void {
  if (!storage) return;
  try {
    storage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    /* Ignore quota or restricted WebView storage errors. */
  }
}

export function removeCachedSnapshot(storage: StorageLike | null): void {
  safeRemove(storage, SNAPSHOT_CACHE_KEY);
}

export function readCachedCanvas(storage: StorageLike | null): CachedCanvasEntry | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CANVAS_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (isValidCachedCanvasEntry(parsed)) return parsed;
    safeRemove(storage, CANVAS_CACHE_KEY);
    return null;
  } catch {
    safeRemove(storage, CANVAS_CACHE_KEY);
    return null;
  }
}

export function writeCachedCanvas(
  storage: StorageLike | null,
  canvas: CanvasSummary,
  html: string,
): void {
  if (!storage) return;
  try {
    storage.setItem(CANVAS_CACHE_KEY, JSON.stringify({ canvas, html }));
  } catch {
    // Evict any prior canvas entry so a failed write never leaves stale HTML behind.
    safeRemove(storage, CANVAS_CACHE_KEY);
  }
}

export function removeCachedCanvas(storage: StorageLike | null): void {
  safeRemove(storage, CANVAS_CACHE_KEY);
}
