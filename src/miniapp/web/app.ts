import type { HubSnapshot } from "../types.ts";
import {
  readCachedSnapshot,
  removeCachedSnapshot,
  type StorageLike,
  writeCachedSnapshot,
} from "./cache.ts";
import { createCanvasController } from "./canvas.ts";
import { byId, formatClock } from "./dom.ts";
import { createStatusController } from "./status.ts";
import {
  getCurrentTheme,
  getTelegramInitData,
  hapticSelection,
  hapticSuccess,
  initTheme,
  lockNativeViewportZoom,
  openExternalLink,
} from "./theme.ts";
import { createTodosController } from "./todos.ts";

type TabId = "todos" | "canvas" | "status";
type ConnectionState = "live" | "connecting" | "error";

interface TabEntry {
  id: TabId;
  button: HTMLButtonElement;
  panel: HTMLDivElement;
}

const LINE_SPLIT_RE = /\r?\n/;
const STREAM_STALE_MS = 45_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 10_000;

const CONNECTION_STATE_CLASS: Record<ConnectionState, string> = {
  live: "live-inline live",
  connecting: "live-inline connecting",
  error: "live-inline error",
};

lockNativeViewportZoom();

const livePill = byId<HTMLSpanElement>("live-pill");
const liveLabel = byId<HTMLSpanElement>("live-label");
const banner = byId<HTMLDivElement>("banner");
const footerMeta = byId<HTMLSpanElement>("footer-meta");

const tabTodos = byId<HTMLButtonElement>("tab-todos");
const tabCanvas = byId<HTMLButtonElement>("tab-canvas");
const tabStatus = byId<HTMLButtonElement>("tab-status");
const panelTodos = byId<HTMLDivElement>("panel-todos");
const panelCanvas = byId<HTMLDivElement>("panel-canvas");
const panelStatus = byId<HTMLDivElement>("panel-status");
const todosTabCount = byId<HTMLSpanElement>("todos-tab-count");
const canvasTabDot = byId<HTMLSpanElement>("canvas-tab-dot");
const statusTabCount = byId<HTMLSpanElement>("status-tab-count");

const tabs: TabEntry[] = [
  { id: "todos", button: tabTodos, panel: panelTodos },
  { id: "canvas", button: tabCanvas, panel: panelCanvas },
  { id: "status", button: tabStatus, panel: panelStatus },
];

let activeTab: TabId = "todos";
let hasRendered = false;
let hasLiveRender = false;
let lastSnapshot: HubSnapshot | null = null;

function getStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const todos = createTodosController({
  tabButton: tabTodos,
  tabCount: todosTabCount,
  isActive: () => activeTab === "todos",
  onDisclosureToggle: hapticSelection,
});

const canvas = createCanvasController({
  tabButton: tabCanvas,
  tabDot: canvasTabDot,
  isActive: () => activeTab === "canvas",
  getTheme: getCurrentTheme,
  getInitData: getTelegramInitData,
  onOpenExternalLink: openExternalLink,
});

const status = createStatusController({
  tabButton: tabStatus,
  tabCount: statusTabCount,
  isActive: () => activeTab === "status",
  onDisclosureToggle: hapticSelection,
  getInitData: getTelegramInitData,
  onVoiceRepliesConfirmed: (enabled) => {
    if (!lastSnapshot) return;
    lastSnapshot = {
      ...lastSnapshot,
      status: { ...lastSnapshot.status, voiceReplies: enabled },
    };
    writeCachedSnapshot(getStorage(), lastSnapshot);
  },
});

initTheme(() => canvas.syncTheme());

function selectTab(nextId: TabId, options: { focus?: boolean; haptic?: boolean } = {}): void {
  const changed = nextId !== activeTab;
  activeTab = nextId;
  document.body.classList.toggle("canvas-active", nextId === "canvas");

  for (const entry of tabs) {
    const selected = entry.id === nextId;
    entry.button.setAttribute("aria-selected", String(selected));
    entry.button.toggleAttribute("focusgroupstart", selected);
    entry.button.tabIndex = selected ? 0 : -1;
    if (selected) {
      entry.panel.hidden = false;
      entry.panel.tabIndex = 0;
    } else {
      entry.panel.setAttribute("hidden", "until-found");
      entry.panel.removeAttribute("tabindex");
    }
  }

  const activeEntry = tabs.find((entry) => entry.id === nextId);
  if (activeEntry) {
    const scrollOptions: ScrollIntoViewOptions & { container: "nearest" } = {
      block: "nearest",
      inline: "nearest",
      container: "nearest",
    };
    activeEntry.button.scrollIntoView(scrollOptions);
    if (options.focus) activeEntry.button.focus();
  }
  if (changed && options.haptic) hapticSelection();
  if (nextId === "canvas") canvas.onTabActivated();
}

function bindTabs(): void {
  const hasNativeFocusGroup = Object.hasOwn(HTMLElement.prototype, "focusGroup");

  for (const entry of tabs) {
    entry.button.addEventListener("click", () => selectTab(entry.id, { haptic: true }));
    entry.button.addEventListener("focus", () => selectTab(entry.id));
    if (!hasNativeFocusGroup) {
      entry.button.addEventListener("keydown", (event) => {
        const idx = tabs.findIndex((item) => item.id === entry.id);
        if (idx === -1) return;
        let targetIdx: number | null = null;
        if (event.key === "ArrowRight") targetIdx = (idx + 1) % tabs.length;
        else if (event.key === "ArrowLeft") targetIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") targetIdx = 0;
        else if (event.key === "End") targetIdx = tabs.length - 1;
        if (targetIdx === null) return;
        event.preventDefault();
        const target = tabs[targetIdx];
        if (target) selectTab(target.id, { focus: true, haptic: true });
      });
    }
    entry.panel.addEventListener("beforematch", () => selectTab(entry.id));
  }
}

bindTabs();

function setConnectionState(state: ConnectionState, text: string): void {
  livePill.className = CONNECTION_STATE_CLASS[state];
  liveLabel.textContent = text;
}

function showBanner(message: string | null): void {
  if (!message) {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  banner.hidden = false;
  banner.textContent = message;
}

function clearHubCaches(): void {
  removeCachedSnapshot(getStorage());
  canvas.clearCache();
}

function hideAllLoaders(): void {
  todos.hideLoader();
  canvas.hideLoader();
  status.hideLoader();
}

function renderSnapshot(snapshot: HubSnapshot, options: { fromCache?: boolean } = {}): void {
  const fromCache = options.fromCache === true;
  if (fromCache && hasRendered) return;
  showBanner(null);
  const isLiveUpdate = !fromCache && hasLiveRender;
  hasRendered = true;
  lastSnapshot = snapshot;
  if (!fromCache) {
    hasLiveRender = true;
    writeCachedSnapshot(getStorage(), snapshot);
  }
  Promise.all([
    status.render(snapshot, isLiveUpdate),
    todos.render(snapshot, isLiveUpdate),
    canvas.render(snapshot, isLiveUpdate, { fromCache }),
  ])
    .then(([statusChanged, todosChanged, canvasChanged]) => {
      if (isLiveUpdate && (todosChanged || statusChanged || canvasChanged)) hapticSuccess();
    })
    .catch(() => undefined);

  const parts: string[] = [];
  const syncedClock = formatClock(snapshot.generatedAt);
  if (syncedClock) parts.push(`Updated ${syncedClock}`);
  if (snapshot.todos.lastUpdated) parts.push(`To-Do ${snapshot.todos.lastUpdated}`);
  footerMeta.textContent = parts.join(" · ");
}

function hydrateFromCache(): void {
  if (!getTelegramInitData()) {
    clearHubCaches();
    return;
  }
  const cached = readCachedSnapshot(getStorage());
  if (cached) renderSnapshot(cached, { fromCache: true });
}

let streamAbort: AbortController | null = null;
let reconnectTimer: number | null = null;
let staleTimer: number | null = null;
let reconnectDelayMs = INITIAL_RECONNECT_MS;

function clearStaleTimer(): void {
  if (staleTimer !== null) {
    window.clearTimeout(staleTimer);
    staleTimer = null;
  }
}

function stopStream(): void {
  clearStaleTimer();
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (streamAbort) {
    streamAbort.abort();
    streamAbort = null;
  }
}

function startStream(): void {
  connectStream().catch(() => undefined);
}

function scheduleReconnect(): void {
  if (document.visibilityState === "hidden") return;
  if (reconnectTimer !== null) return;
  setConnectionState("connecting", "Reconnecting...");
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    startStream();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_MS);
}

function processSseBlock(rawBlock: string): void {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of rawBlock.split(LINE_SPLIT_RE)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) eventName = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (eventName === "hub" && dataLines.length > 0) {
    renderSnapshot(JSON.parse(dataLines.join("\n")) as HubSnapshot);
  }
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  armStaleWatchdog: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    armStaleWatchdog();
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      processSseBlock(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
    }
  }
}

async function connectStream(): Promise<void> {
  stopStream();
  const initData = getTelegramInitData();
  if (!initData) {
    clearHubCaches();
    setConnectionState("error", "Unauthorized");
    hideAllLoaders();
    showBanner("Open Rachel Hub directly from Rachel's Telegram chat.");
    return;
  }

  setConnectionState("connecting", "Connecting...");
  const controller = new AbortController();
  streamAbort = controller;

  const armStaleWatchdog = () => {
    clearStaleTimer();
    staleTimer = window.setTimeout(() => {
      if (streamAbort !== controller || controller.signal.aborted) return;
      streamAbort = null;
      controller.abort();
      scheduleReconnect();
    }, STREAM_STALE_MS);
  };

  try {
    armStaleWatchdog();
    const response = await fetch("/api/events", {
      method: "GET",
      headers: {
        "X-Telegram-Init-Data": initData,
        Accept: "text/event-stream",
      },
      cache: "no-store",
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      clearStaleTimer();
      clearHubCaches();
      setConnectionState("error", "Access denied");
      hideAllLoaders();
      showBanner("Telegram session is invalid or expired. Reopen Rachel Hub from chat.");
      return;
    }

    if (!(response.ok && response.body)) {
      throw new Error(`HTTP ${response.status}`);
    }

    reconnectDelayMs = INITIAL_RECONNECT_MS;
    setConnectionState("live", "Live");
    armStaleWatchdog();
    await consumeSseStream(response.body, armStaleWatchdog);

    clearStaleTimer();
    if (streamAbort === controller) streamAbort = null;
    if (!controller.signal.aborted) scheduleReconnect();
  } catch (error) {
    clearStaleTimer();
    if (streamAbort === controller) streamAbort = null;
    if (controller.signal.aborted) return;
    if (error instanceof Error) setConnectionState("connecting", "Offline");
    scheduleReconnect();
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    reconnectDelayMs = INITIAL_RECONNECT_MS;
    startStream();
  } else {
    stopStream();
  }
});

window.addEventListener("pageshow", (event) => {
  if (event.persisted || streamAbort === null) {
    reconnectDelayMs = INITIAL_RECONNECT_MS;
    startStream();
  }
});

window.addEventListener("focus", () => {
  if (document.visibilityState === "visible" && streamAbort === null) {
    reconnectDelayMs = INITIAL_RECONNECT_MS;
    startStream();
  }
});

window.addEventListener("online", () => {
  reconnectDelayMs = INITIAL_RECONNECT_MS;
  startStream();
});

window.addEventListener("pagehide", stopStream);

hydrateFromCache();
startStream();
