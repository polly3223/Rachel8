import type {
  AntigravityQuotaBucketSummary,
  AntigravityQuotaGroupSummary,
  AntigravityQuotaStatus,
  ConnectorSummary,
  HubSnapshot,
  RunningItem,
  RunSummary,
  TaskSummary,
  VoiceStatus,
} from "../types.ts";
import {
  bindDisclosure,
  byId,
  el,
  formatClock,
  formatCompactLeft,
  formatDateTime,
  formatQuotaReset,
  syncCountLabel,
  triggerFlash,
} from "./dom.ts";
import { reconcileKeyedList } from "./reconcile.ts";

export interface StatusControllerOptions {
  tabButton: HTMLButtonElement;
  tabCount: HTMLSpanElement;
  isActive: () => boolean;
  onDisclosureToggle: () => void;
  getInitData: () => string;
}

export interface StatusController {
  render(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean>;
  hideLoader(): void;
}

type PillTone = "neutral" | "accent" | "ok" | "warn" | "err";
type QuotaTone = "ok" | "warn" | "err";

interface StatusBadge {
  label: string;
  tone: PillTone;
}

interface MetaCellSpec {
  key: string;
  label: string;
  value: string;
}

interface QuotaRowSpec {
  label: string;
  resetText: string;
  remainingPercent: number;
  ariaLabel: string;
}

const THIRD_PARTY_MODEL_RE = /claude|gpt/i;
const GEMINI_GROUP_RE = /gemini/i;

const PILL_TONE_CLASS: Record<PillTone, string> = {
  neutral: "pill",
  accent: "pill accent",
  ok: "pill ok",
  warn: "pill warn",
  err: "pill err",
};

const QUOTA_PCT_CLASS: Record<QuotaTone, string> = {
  ok: "quota-pct ok",
  warn: "quota-pct warn",
  err: "quota-pct err",
};

const QUOTA_BAR_CLASS: Record<QuotaTone, string> = {
  ok: "quota-bar ok",
  warn: "quota-bar warn",
  err: "quota-bar err",
};

function remainingQuotaTone(remainingPercent: number): QuotaTone {
  if (remainingPercent <= 10) return "err";
  if (remainingPercent <= 30) return "warn";
  return "ok";
}

function windowSortOrder(windowName: string): number {
  if (windowName === "5h") return 0;
  if (windowName === "weekly") return 1;
  return 2;
}

function formatWindowLabel(windowName: string, fallbackName: string): string {
  if (windowName === "5h") return "5-hour";
  if (windowName === "weekly") return "Weekly";
  return fallbackName;
}

function stateBadge(state: string): StatusBadge {
  switch (state) {
    case "running":
      return { label: "Running", tone: "accent" };
    case "queued":
      return { label: "Queued", tone: "warn" };
    case "steering":
    case "pending_message":
      return { label: "Updating", tone: "warn" };
    case "succeeded":
      return { label: "Done", tone: "ok" };
    case "failed":
      return { label: "Failed", tone: "err" };
    case "interrupted":
      return { label: "Interrupted", tone: "warn" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    default:
      return { label: state, tone: "neutral" };
  }
}

function connectorBadge(state: ConnectorSummary["state"]): StatusBadge {
  switch (state) {
    case "connected":
      return { label: "Connected", tone: "ok" };
    case "pending":
      return { label: "Pending", tone: "warn" };
    case "disabled":
      return { label: "Disabled", tone: "neutral" };
    case "setup":
      return { label: "Setup", tone: "neutral" };
  }
}

function createStatusRow(title: string, subtitle: string, badge: StatusBadge): HTMLLIElement {
  const li = el("li", "status-row");
  const main = el("div", "row-main");
  main.appendChild(el("div", "row-title", title));
  if (subtitle) main.appendChild(el("div", "row-sub", subtitle));

  const pill = el("span", PILL_TONE_CLASS[badge.tone], badge.label);
  li.append(main, pill);
  return li;
}

function formatRunTiming(item: RunningItem): string {
  if (item.startedAt) return `started ${formatClock(item.startedAt)}`;
  if (item.createdAt) return `created ${formatClock(item.createdAt)}`;
  return "";
}

function formatRunningSubtitle(item: RunningItem): string {
  const timing = formatRunTiming(item);
  const activityText = item.activity
    ? timing
      ? `${item.activity} (${timing})`
      : item.activity
    : timing;
  const parts: string[] = [];
  if (item.kind === "worker") {
    parts.push("Worker");
    if (item.turns !== null && item.maxTurns !== null) {
      parts.push(`turns ${item.turns}/${item.maxTurns}`);
    }
  } else if (item.kind === "task" && !item.label.startsWith("Task #")) {
    parts.push("Task");
  }
  if (activityText) parts.push(activityText);
  return parts.join(" · ");
}

function renderRunningItem(item: RunningItem): HTMLLIElement {
  const badge: StatusBadge =
    item.kind === "worker" && item.stopped && item.state !== "succeeded"
      ? { label: "Stopped", tone: "neutral" }
      : stateBadge(item.state);
  return createStatusRow(item.label, formatRunningSubtitle(item), badge);
}

function buildSucceededRecentKeys(recentRuns: RunSummary[]): Set<string> {
  const keys = new Set<string>();
  for (const run of recentRuns) {
    if (run.state !== "succeeded") continue;
    keys.add(`run:${run.id}`);
    if (run.workerId !== null) keys.add(`worker:${run.workerId}`);
  }
  return keys;
}

async function persistVoiceReplies(initData: string, enabled: boolean): Promise<boolean> {
  if (!initData) {
    throw new Error("Open Rachel Hub from Telegram to change settings.");
  }
  const response = await fetch("/api/voice-replies", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": initData,
    },
    body: JSON.stringify({ enabled }),
    cache: "no-store",
  });
  if (!response.ok) {
    let message = `Could not save setting (HTTP ${response.status}).`;
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === "string" && payload.error.trim()) {
        message = payload.error.trim();
      }
    } catch {
      /* Fallback to HTTP status message. */
    }
    throw new Error(message);
  }
  try {
    const payload = (await response.json()) as { voiceReplies?: unknown };
    return typeof payload.voiceReplies === "boolean" ? payload.voiceReplies : enabled;
  } catch {
    return enabled;
  }
}

function renderTaskItem(task: TaskSummary): HTMLLIElement {
  const schedule = task.cron ? `${task.cron} (${task.timezone})` : "One-off";
  const next = formatDateTime(task.nextRun, task.timezone);
  return createStatusRow(task.name, `Next: ${next} · ${schedule}`, {
    label: task.type,
    tone: "accent",
  });
}

function renderConnectorItem(connector: ConnectorSummary): HTMLLIElement {
  return createStatusRow(connector.name, connector.detail, connectorBadge(connector.state));
}

function renderRecentRunItem(run: RunSummary): HTMLLIElement {
  const badge = stateBadge(run.state);
  const kindLabel = run.workerId
    ? `Worker #${run.workerId}`
    : run.kind === "telegram"
      ? "Chat"
      : "Task";
  return el(
    "li",
    undefined,
    `#${run.id} (${kindLabel}) · ${badge.label} · ${formatClock(run.createdAt)}`,
  );
}

function createMetaCell(cell: MetaCellSpec): HTMLDivElement {
  const box = el("div", "meta-cell");
  box.dataset["cellKey"] = cell.key;
  const val = el("span", "meta-value", cell.value);
  val.title = cell.value;
  box.append(el("span", "meta-label", cell.label), val);
  return box;
}

function indexMetaCells(grid: HTMLDivElement): Map<string, HTMLDivElement> {
  const existingCells = new Map<string, HTMLDivElement>();
  for (const child of [...grid.children]) {
    if (child instanceof HTMLDivElement && child.dataset["cellKey"]) {
      existingCells.set(child.dataset["cellKey"], child);
    }
  }
  return existingCells;
}

function updateMetaCell(
  box: HTMLDivElement,
  prevVal: string | undefined,
  nextVal: string,
  isLiveUpdate: boolean,
): boolean {
  if (prevVal === nextVal) return false;
  const val = box.querySelector<HTMLSpanElement>(".meta-value");
  if (val) {
    val.textContent = nextVal;
    val.title = nextVal;
  }
  if (!(isLiveUpdate && prevVal !== undefined)) return false;
  triggerFlash(box);
  return true;
}

function syncMetaGrid(
  grid: HTMLDivElement,
  cells: MetaCellSpec[],
  lastValues: Map<string, string>,
  isLiveUpdate: boolean,
): boolean {
  let changed = false;
  const existingCells = indexMetaCells(grid);
  for (const cell of cells) {
    const prevVal = lastValues.get(cell.key);
    const box = existingCells.get(cell.key);
    if (!box) grid.appendChild(createMetaCell(cell));
    else if (updateMetaCell(box, prevVal, cell.value, isLiveUpdate)) changed = true;
    lastValues.set(cell.key, cell.value);
  }
  return changed;
}

function createQuotaRow(spec: QuotaRowSpec): HTMLDivElement {
  const row = el("div", "quota-row");
  const meta = el("div", "quota-row-meta");
  const left = el("div", "quota-row-left");
  left.appendChild(el("span", "quota-label", spec.label));
  if (spec.resetText) left.appendChild(el("span", "quota-reset", spec.resetText));

  const clamped = Math.min(100, Math.max(0, spec.remainingPercent));
  const pctRounded = Math.round(clamped);
  const tone = remainingQuotaTone(clamped);
  const pctEl = el("span", QUOTA_PCT_CLASS[tone], `${pctRounded}%`);
  meta.append(left, pctEl);

  const progress = el("progress", QUOTA_BAR_CLASS[tone]);
  progress.max = 100;
  progress.value = clamped;
  progress.setAttribute("aria-label", spec.ariaLabel);
  progress.setAttribute(
    "aria-valuetext",
    spec.resetText ? `${pctRounded}% remaining (${spec.resetText})` : `${pctRounded}% remaining`,
  );

  row.append(meta, progress);
  return row;
}

function createAntigravityBucketRow(
  groupName: string,
  bucket: AntigravityQuotaBucketSummary,
): HTMLDivElement {
  const winLabel = formatWindowLabel(bucket.window, bucket.name);
  return createQuotaRow({
    label: winLabel,
    resetText: formatQuotaReset(bucket.resetAt),
    remainingPercent: bucket.remainingPercent,
    ariaLabel: `${groupName} ${winLabel}`,
  });
}

function selectActiveQuotaGroup(
  groups: AntigravityQuotaGroupSummary[],
  model: string,
): AntigravityQuotaGroupSummary | null {
  if (groups.length === 0) return null;
  const matcher = THIRD_PARTY_MODEL_RE.test(model) ? THIRD_PARTY_MODEL_RE : GEMINI_GROUP_RE;
  return groups.find((group) => matcher.test(group.name)) ?? groups[0] ?? null;
}

export function createStatusController(options: StatusControllerOptions): StatusController {
  const statusLoading = byId<HTMLDivElement>("status-loading");
  const statusContent = byId<HTMLDivElement>("status-content");
  const engineCard = byId<HTMLElement>("engine-card");
  const engineGrid = byId<HTMLDivElement>("engine-grid");
  const engineQuota = byId<HTMLDivElement>("engine-quota");
  const engineQuotaList = byId<HTMLDivElement>("engine-quota-list");
  const engineQuotaEmpty = byId<HTMLParagraphElement>("engine-quota-empty");
  const voiceCard = byId<HTMLElement>("voice-card");
  const voiceGrid = byId<HTMLDivElement>("voice-grid");
  const voiceQuotaList = byId<HTMLDivElement>("voice-quota-list");
  const voiceQuotaEmpty = byId<HTMLParagraphElement>("voice-quota-empty");
  const voiceRepliesRow = byId<HTMLDivElement>("voice-replies-row");
  const voiceRepliesSwitch = byId<HTMLButtonElement>("voice-replies-switch");
  const voiceRepliesError = byId<HTMLParagraphElement>("voice-replies-error");
  const runningCount = byId<HTMLSpanElement>("running-count");
  const runningList = byId<HTMLUListElement>("running-list");
  const tasksCount = byId<HTMLSpanElement>("tasks-count");
  const tasksList = byId<HTMLUListElement>("tasks-list");
  const connectorsCount = byId<HTMLSpanElement>("connectors-count");
  const connectorsList = byId<HTMLUListElement>("connectors-list");
  const recentAccordion = byId<HTMLElement>("recent-accordion");
  const recentToggle = byId<HTMLButtonElement>("recent-toggle");
  const recentBody = byId<HTMLDivElement>("recent-body");
  const recentSummary = byId<HTMLSpanElement>("recent-summary");
  const recentList = byId<HTMLUListElement>("recent-list");

  bindDisclosure(recentToggle, recentBody, options.onDisclosureToggle);

  const lastEngineValues = new Map<string, string>();
  const lastVoiceCells = new Map<string, string>();
  let lastAntigravityKey = "";
  let lastVoiceKey = "";
  let lastRunningJson = "";
  let lastTasksJson = "";
  let lastConnectorsJson = "";
  let lastRecentJson = "";
  let serverVoiceReplies = false;
  let hasServerVoiceReplies = false;
  let voiceRepliesSaving = false;

  function setVoiceRepliesError(message: string | null): void {
    if (!message) {
      voiceRepliesError.hidden = true;
      voiceRepliesError.textContent = "";
      voiceRepliesSwitch.setAttribute("aria-describedby", "voice-replies-hint");
      return;
    }
    voiceRepliesError.hidden = false;
    voiceRepliesError.textContent = message;
    voiceRepliesSwitch.setAttribute("aria-describedby", "voice-replies-hint voice-replies-error");
  }

  function applyVoiceRepliesChecked(enabled: boolean): void {
    voiceRepliesSwitch.setAttribute("aria-checked", String(enabled));
  }

  voiceRepliesSwitch.addEventListener("click", () => {
    if (voiceRepliesSaving) return;
    const nextEnabled = voiceRepliesSwitch.getAttribute("aria-checked") !== "true";
    voiceRepliesSaving = true;
    setVoiceRepliesError(null);
    applyVoiceRepliesChecked(nextEnabled);
    voiceRepliesSwitch.setAttribute("aria-disabled", "true");
    voiceRepliesSwitch.setAttribute("aria-busy", "true");
    options.onDisclosureToggle();

    persistVoiceReplies(options.getInitData(), nextEnabled)
      .then((confirmed) => {
        serverVoiceReplies = confirmed;
        hasServerVoiceReplies = true;
        applyVoiceRepliesChecked(confirmed);
      })
      .catch((error: unknown) => {
        applyVoiceRepliesChecked(serverVoiceReplies);
        const message =
          error instanceof Error && error.message
            ? error.message
            : "Could not update voice replies. Try again.";
        setVoiceRepliesError(message);
      })
      .finally(() => {
        voiceRepliesSaving = false;
        voiceRepliesSwitch.removeAttribute("aria-disabled");
        voiceRepliesSwitch.removeAttribute("aria-busy");
      });
  });

  function syncVoiceRepliesToggle(voiceReplies: boolean, isLiveUpdate: boolean): boolean {
    const changed = hasServerVoiceReplies && serverVoiceReplies !== voiceReplies;
    serverVoiceReplies = voiceReplies;
    hasServerVoiceReplies = true;
    if (voiceRepliesSaving) return false;
    const currentUi = voiceRepliesSwitch.getAttribute("aria-checked") === "true";
    applyVoiceRepliesChecked(voiceReplies);
    if (changed) setVoiceRepliesError(null);
    if (isLiveUpdate && changed && currentUi !== voiceReplies) {
      triggerFlash(voiceRepliesRow);
      return true;
    }
    return false;
  }

  function renderEngineQuotaSection(
    model: string,
    quota: AntigravityQuotaStatus | null,
    isLiveUpdate: boolean,
  ): boolean {
    engineQuota.hidden = false;
    const activeGroup = selectActiveQuotaGroup(quota?.groups ?? [], model);
    const key = JSON.stringify(activeGroup);
    if (key === lastAntigravityKey) return false;
    const hadPrev = lastAntigravityKey !== "";
    lastAntigravityKey = key;

    if (!activeGroup || activeGroup.buckets.length === 0) {
      engineQuotaList.hidden = true;
      engineQuotaList.replaceChildren();
      engineQuotaEmpty.hidden = false;
      engineQuotaEmpty.textContent = "Antigravity quota is temporarily unavailable";
    } else {
      const ordered = [...activeGroup.buckets].sort(
        (a, b) => windowSortOrder(a.window) - windowSortOrder(b.window),
      );
      engineQuotaEmpty.hidden = true;
      engineQuotaList.hidden = false;
      engineQuotaList.replaceChildren(
        ...ordered.map((bucket) => createAntigravityBucketRow(activeGroup.name, bucket)),
      );
    }

    if (isLiveUpdate && hadPrev) {
      triggerFlash(engineCard);
      return true;
    }
    return false;
  }

  function renderVoiceSection(voice: VoiceStatus, isLiveUpdate: boolean): boolean {
    const voiceKey = JSON.stringify({
      provider: voice.provider,
      model: voice.model,
      quota: voice.quota,
    });
    if (voiceKey === lastVoiceKey) return false;
    const hadPrev = lastVoiceKey !== "";
    lastVoiceKey = voiceKey;

    const cells: MetaCellSpec[] = [
      { key: "provider", label: "Provider", value: voice.provider },
      { key: "model", label: "Model", value: voice.model },
    ];
    const cellsChanged = syncMetaGrid(voiceGrid, cells, lastVoiceCells, isLiveUpdate);

    const { quota } = voice;
    if (quota) {
      const remainingPercent = quota.limit > 0 ? (quota.remaining / quota.limit) * 100 : 0;
      voiceQuotaEmpty.hidden = true;
      voiceQuotaList.hidden = false;
      voiceQuotaList.replaceChildren(
        createQuotaRow({
          label: formatCompactLeft(quota.remaining, quota.limit),
          resetText: formatQuotaReset(quota.nextResetAt),
          remainingPercent,
          ariaLabel: `Voice ${voice.provider} remaining credits`,
        }),
      );
    } else {
      voiceQuotaList.hidden = true;
      voiceQuotaList.replaceChildren();
      voiceQuotaEmpty.hidden = false;
      voiceQuotaEmpty.textContent = "ElevenLabs quota is temporarily unavailable";
    }

    if (isLiveUpdate && hadPrev) {
      triggerFlash(voiceCard);
      return true;
    }
    return cellsChanged;
  }

  function enqueueStatusListJobs(
    status: HubSnapshot["status"],
    connectedCount: number,
    isLiveUpdate: boolean,
  ): Promise<boolean>[] {
    const succeededRecentKeys = buildSucceededRecentKeys(status.recentRuns);
    const jobs: Promise<boolean>[] = [];

    const runningJson = JSON.stringify(status.running);
    if (runningJson !== lastRunningJson) {
      lastRunningJson = runningJson;
      syncCountLabel(runningCount, String(status.running.length), isLiveUpdate);
      jobs.push(
        reconcileKeyedList({
          list: runningList,
          items: status.running.map((item) => ({
            key: item.id,
            hash: `${item.label}|${item.state}|${item.activity}|${item.turns ?? ""}/${item.maxTurns ?? ""}|${item.startedAt ?? ""}|${item.stopped}`,
            data: item,
          })),
          emptyText: "Nothing running right now",
          isLiveUpdate,
          createRow: renderRunningItem,
          exitClass: (key) => (succeededRecentKeys.has(key) ? "live-exit-done" : "live-exit"),
        }).then((res) => res.changed),
      );
    }

    const tasksJson = JSON.stringify(status.tasks);
    if (tasksJson !== lastTasksJson) {
      lastTasksJson = tasksJson;
      syncCountLabel(tasksCount, String(status.tasks.length), isLiveUpdate);
      jobs.push(
        reconcileKeyedList({
          list: tasksList,
          items: status.tasks.map((task) => ({
            key: String(task.id),
            hash: `${task.name}|${task.type}|${task.cron ?? ""}|${task.timezone}|${task.nextRun}`,
            data: task,
          })),
          emptyText: "No active schedules",
          isLiveUpdate,
          createRow: renderTaskItem,
        }).then((res) => res.changed),
      );
    }

    const connectorsJson = JSON.stringify(status.connectors);
    if (connectorsJson !== lastConnectorsJson) {
      lastConnectorsJson = connectorsJson;
      syncCountLabel(
        connectorsCount,
        `${connectedCount}/${status.connectors.length}`,
        isLiveUpdate,
      );
      jobs.push(
        reconcileKeyedList({
          list: connectorsList,
          items: status.connectors.map((connector) => ({
            key: connector.name,
            hash: `${connector.type}|${connector.state}|${connector.detail}`,
            data: connector,
          })),
          emptyText: "No connectors configured",
          isLiveUpdate,
          createRow: renderConnectorItem,
        }).then((res) => res.changed),
      );
    }

    return jobs;
  }

  function enqueueRecentRunsJob(
    recentRuns: RunSummary[],
    isLiveUpdate: boolean,
  ): Promise<boolean> | null {
    const recentJson = JSON.stringify(recentRuns);
    if (recentJson === lastRecentJson) return null;
    lastRecentJson = recentJson;
    if (recentRuns.length === 0) {
      recentAccordion.hidden = true;
      recentList.replaceChildren();
      return null;
    }
    recentAccordion.hidden = false;
    recentSummary.textContent = `Recent Runs (${recentRuns.length})`;
    return reconcileKeyedList({
      list: recentList,
      items: recentRuns.map((run) => ({
        key: String(run.id),
        hash: `${run.state}|${run.activity}|${run.createdAt}`,
        data: run,
      })),
      isLiveUpdate,
      createRow: renderRecentRunItem,
    }).then((res) => {
      if (isLiveUpdate && res.added > 0) triggerFlash(recentToggle);
      return res.changed;
    });
  }

  async function render(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean> {
    const { status } = snapshot;
    statusLoading.hidden = true;
    statusContent.hidden = false;

    const runningTotal = status.running.length;
    options.tabCount.hidden = runningTotal === 0;
    if (runningTotal > 0) options.tabCount.textContent = String(runningTotal);

    let anyChanged = false;
    const connectedCount = status.connectors.filter((item) => item.state === "connected").length;
    const modelLabel = status.effort ? `${status.model} ${status.effort}` : status.model;
    const cells: MetaCellSpec[] = [
      { key: "provider", label: "Provider", value: status.provider },
      { key: "model", label: "Model", value: modelLabel },
    ];
    if (syncMetaGrid(engineGrid, cells, lastEngineValues, isLiveUpdate)) anyChanged = true;
    if (renderEngineQuotaSection(status.model, status.antigravityQuota, isLiveUpdate)) {
      anyChanged = true;
    }
    if (renderVoiceSection(status.voice, isLiveUpdate)) anyChanged = true;
    if (syncVoiceRepliesToggle(status.voiceReplies, isLiveUpdate)) anyChanged = true;

    const jobs = enqueueStatusListJobs(status, connectedCount, isLiveUpdate);
    const recentJob = enqueueRecentRunsJob(status.recentRuns, isLiveUpdate);
    if (recentJob !== null) jobs.push(recentJob);

    const sectionChanges = await Promise.all(jobs);
    if (sectionChanges.some(Boolean)) anyChanged = true;

    if (isLiveUpdate && anyChanged && !options.isActive()) {
      triggerFlash(options.tabCount.hidden ? options.tabButton : options.tabCount);
    }

    return anyChanged;
  }

  return {
    render,
    hideLoader: () => {
      statusLoading.hidden = true;
    },
  };
}
